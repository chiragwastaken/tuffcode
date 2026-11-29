import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { ResolveCommand } from '../adapters/resolveCommand.js';
import { scrubbedEnv } from '../git/runGit.js';
import { createLspClient, type LspClient, type LspLogger, type LspSpawn } from './client.js';
import { createEslintProvider, type EslintRunner } from './eslint.js';
import {
  MAX_DIAGNOSTICS_PER_FILE,
  createDiagnosticStore,
  normalizeDiagnostics,
  type LspDiagnostic,
} from './diagnostics.js';
import {
  definitionsFor,
  languageForPath,
  localBin,
  type DiagnosticServerDefinition,
} from './servers.js';

/**
 * Owns one language server per (worktree realpath, language). Servers start on the
 * first edit that needs them, retire after ten idle minutes, and are capped so a
 * many-project session cannot accumulate one TypeScript server per checkout. A crash
 * restarts with backoff; repeated crashes inside ten minutes disable that server and
 * the next request falls back to `tsc`.
 */
export const DEFAULT_IDLE_MS = 10 * 60_000;
export const DEFAULT_MAX_SERVERS = 3;
export const DEFAULT_WAIT_MS = 1_500;
export const MAX_RESTARTS = 5;
export const RESTART_WINDOW_MS = 10 * 60_000;
export const TSC_TIMEOUT_MS = 20_000;
export const TSC_CACHE_MS = 5_000;
/** A burst of publishes becomes one UI update. */
export const SUMMARY_COALESCE_MS = 250;

const EXIT_GRACE_MS = 500;
const CAP_RETRY_MS = 100;
const HEALTHY_RESET_MS = 10 * 60_000;
const INITIALIZE_TIMEOUT_MS = 15_000;
const TSC_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const TSC_DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;

const PublishDiagnosticsSchema = z.object({
  uri: z.string(),
  version: z.number().nullish(),
  diagnostics: z.array(z.unknown()),
});

export type LspCommandRunner = (
  file: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number },
) => Promise<{ stdout: string }>;

export interface DiagnosticsSummaryEntry {
  path: string;
  errors: number;
  warnings: number;
  sources: string[];
}

export interface DiagnosticsSummaryPayload {
  worktree: string;
  files: DiagnosticsSummaryEntry[];
}

export interface LspManagerOptions {
  resolveCommand: ResolveCommand;
  logger?: LspLogger;
  spawn?: LspSpawn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runCommand?: LspCommandRunner;
  /** Test seam for the ESLint provider's CLI run. */
  eslintRunCommand?: EslintRunner;
  idleMs?: number;
  maxServers?: number;
  waitMs?: number;
  requestTimeoutMs?: number;
  /** Grace between the `exit` notification and the kill. Tests set it to 0. */
  exitGraceMs?: number;
  now?: () => number;
  /** Coalesced per-file counts for the UI, at most once per SUMMARY_COALESCE_MS. */
  onSummary?: (summary: DiagnosticsSummaryPayload) => void;
}

export interface LspDiagnosticsInput {
  worktree: string;
  filePath: string;
  text: string;
  signal?: AbortSignal;
}

export interface LspManagerStats {
  servers: number;
  keys: string[];
}

export interface LspManager {
  /** Diagnostics for one edited file, or null when no server serves its language. */
  diagnosticsFor(input: LspDiagnosticsInput): Promise<LspDiagnostic[] | null>;
  dispose(): Promise<void>;
  stats(): LspManagerStats;
  /** Every file the servers have published diagnostics for. Read only. */
  cached(): { uri: string; diagnostics: readonly LspDiagnostic[] }[];
  /** The last coalesced per-file counts for one worktree. */
  summaryFor(worktree: string): { files: DiagnosticsSummaryEntry[] };
}

interface ResolvedServer {
  definition: DiagnosticServerDefinition;
  command: string;
}

interface Waiter {
  /** The publish must be for this document; one file's publish never settles another. */
  uri: string;
  minVersion: number | null;
  settle(): void;
}

/** The cap rejected the request; that is not a start failure and must not disable it. */
class LspLimitError extends Error {
  constructor() {
    super('lsp server limit reached');
    this.name = 'LspLimitError';
  }
}

interface ManagedServer {
  key: string;
  root: string;
  language: string;
  resolved: ResolvedServer;
  client: LspClient | null;
  starting: Promise<LspClient> | null;
  idleTimer: NodeJS.Timeout | null;
  waiters: Set<Waiter>;
  versions: Map<string, number>;
  opened: Set<string>;
  busy: number;
  lastUsed: number;
  restarts: number;
  firstCrashAt: number | null;
  lastCrashAt: number;
  failed: boolean;
  disposing: boolean;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortError(): Error {
  const error = new Error('lsp diagnostics aborted');
  error.name = 'AbortError';
  return error;
}

function delay(ms: number): Promise<void> {
  const { promise, resolve: settle } = Promise.withResolvers<void>();
  const timer = setTimeout(settle, ms);
  timer.unref?.();
  return promise;
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    throw abortError();
  }
  // The losing side of the race still settles; without this catch an abort would
  // leave an unhandled rejection behind.
  void promise.catch(() => undefined);
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => {
    reject(abortError());
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function defaultRunCommand(
  file: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number },
): Promise<{ stdout: string }> {
  const { promise, resolve: settle, reject } = Promise.withResolvers<{ stdout: string }>();
  execFile(
    file,
    [...args],
    {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: TSC_MAX_BUFFER_BYTES,
      windowsHide: true,
      env: scrubbedEnv(),
    },
    (error, stdout) => {
      // tsc exits non-zero whenever it reports a diagnostic, so only a missing
      // binary is a failure; the output is the result either way.
      if (error !== null && error.code === 'ENOENT') {
        reject(error);
        return;
      }
      settle({ stdout: typeof stdout === 'string' ? stdout : String(stdout) });
    },
  );
  return promise;
}

export function createLspManager(options: LspManagerOptions): LspManager {
  const resolveCommand = options.resolveCommand;
  const logger = options.logger;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? scrubbedEnv();
  const runCommand = options.runCommand ?? defaultRunCommand;
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const maxServers = Math.max(1, options.maxServers ?? DEFAULT_MAX_SERVERS);
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const requestTimeoutMs = options.requestTimeoutMs;
  const exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS;
  const now = options.now ?? Date.now;

  const servers = new Map<string, ManagedServer>();
  const store = createDiagnosticStore();
  const resolutions = new Map<string, ResolvedServer | null>();
  const fallbacks = new Map<string, ResolvedServer | null>();
  const roots = new Map<string, string>();
  const tscCache = new Map<string, { at: number; stdout: string }>();
  const eslint = createEslintProvider({
    resolveCommand,
    platform,
    logger,
    ...(options.eslintRunCommand === undefined
      ? {}
      : { runCommand: options.eslintRunCommand }),
  });
  let disposed = false;
  const summaries = new Map<
    string,
    Map<string, { errors: number; warnings: number; sources: Set<string> }>
  >();
  const lastSummaries = new Map<string, DiagnosticsSummaryEntry[]>();
  let summaryTimer: NodeJS.Timeout | null = null;

  function flushSummaries(): void {
    summaryTimer = null;
    for (const [worktree, files] of summaries) {
      const entries: DiagnosticsSummaryEntry[] = [...files.entries()]
        .map(([path, value]) => ({
          path,
          errors: value.errors,
          warnings: value.warnings,
          sources: [...value.sources].sort(),
        }))
        // A fixed file leaves the Problems list and the badge instead of showing 0/0.
        .filter((entry) => entry.errors + entry.warnings > 0)
        .sort((left, right) => right.errors - left.errors || left.path.localeCompare(right.path));
      lastSummaries.set(worktree, entries);
      options.onSummary?.({ worktree, files: entries });
    }
  }

  /** Replaces the counts for one file; the publish is the whole truth for that file. */
  function recordSummaryPath(
    root: string,
    filePath: string,
    diagnostics: readonly LspDiagnostic[],
    sources: readonly string[],
  ): void {
    let path: string;
    try {
      path = relative(root, filePath).split('\\').join('/');
    } catch {
      return;
    }
    if (path.length === 0 || path.startsWith('..')) return;
    let files = summaries.get(root);
    if (files === undefined) {
      files = new Map();
      summaries.set(root, files);
    }
    const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 1).length;
    const entry = files.get(path) ?? { errors: 0, warnings: 0, sources: new Set<string>() };
    entry.errors = errors;
    // Only severity 2 is a warning; info and hint must not inflate the count.
    entry.warnings = diagnostics.filter((diagnostic) => diagnostic.severity === 2).length;
    for (const source of sources) entry.sources.add(source);
    files.set(path, entry);
    if (summaryTimer === null) {
      // The Activity panel must not re-render per diagnostic: one flush per burst.
      summaryTimer = setTimeout(flushSummaries, SUMMARY_COALESCE_MS);
      summaryTimer.unref?.();
    }
  }

  function recordSummary(
    server: ManagedServer,
    uri: string,
    diagnostics: readonly LspDiagnostic[],
  ): void {
    let filePath: string;
    try {
      filePath = fileURLToPath(uri);
    } catch {
      return;
    }
    recordSummaryPath(server.root, filePath, diagnostics, [
      server.resolved.definition.id === 'typescript-language-server' ? 'typescript' : 'tsc',
    ]);
  }

  async function realRoot(worktree: string): Promise<string> {
    const cached = roots.get(worktree);
    if (cached !== undefined) return cached;
    let root: string;
    try {
      root = await realpath(worktree);
    } catch {
      root = resolve(worktree);
    }
    roots.set(worktree, root);
    return root;
  }

  async function resolveServer(root: string, language: string): Promise<ResolvedServer | null> {
    const key = `${root}\u0000${language}`;
    if (resolutions.has(key)) return resolutions.get(key) ?? null;
    let resolved: ResolvedServer | null = null;
    for (const definition of definitionsFor(language)) {
      const command =
        definition.kind === 'lsp'
          ? await resolveCommand(definition.command)
          : (localBin(root, definition.command, platform) ??
            (await resolveCommand(definition.command)));
      if (command !== null) {
        resolved = { definition, command };
        break;
      }
    }
    resolutions.set(key, resolved);
    if (resolved === null) {
      // Once per worktree and language: a missing server is not worth a log line per edit.
      logger?.warn('lsp: no diagnostics server available', { root, language });
    }
    return resolved;
  }

  /** The `tsc` style definition for a language, used when the language server dies. */
  async function resolveFallback(root: string, language: string): Promise<ResolvedServer | null> {
    const key = `${root}\u0000${language}`;
    if (fallbacks.has(key)) return fallbacks.get(key) ?? null;
    let resolved: ResolvedServer | null = null;
    for (const definition of definitionsFor(language)) {
      if (definition.kind !== 'command') continue;
      const command =
        localBin(root, definition.command, platform) ??
        (await resolveCommand(definition.command));
      if (command !== null) {
        resolved = { definition, command };
        break;
      }
    }
    fallbacks.set(key, resolved);
    return resolved;
  }

  function serverFor(root: string, language: string, resolved: ResolvedServer): ManagedServer {
    const key = `${root}\u0000${language}`;
    const existing = servers.get(key);
    if (existing !== undefined) return existing;
    const server: ManagedServer = {
      key,
      root,
      language,
      resolved,
      client: null,
      starting: null,
      idleTimer: null,
      waiters: new Set(),
      versions: new Map(),
      opened: new Set(),
      busy: 0,
      lastUsed: now(),
      restarts: 0,
      firstCrashAt: null,
      lastCrashAt: 0,
      failed: false,
      disposing: false,
    };
    servers.set(key, server);
    return server;
  }

  function touch(server: ManagedServer): void {
    server.lastUsed = now();
    if (server.idleTimer !== null) {
      clearTimeout(server.idleTimer);
      server.idleTimer = null;
    }
    if (idleMs <= 0) return;
    const timer = setTimeout(() => {
      server.idleTimer = null;
      if (server.busy > 0) {
        touch(server);
        return;
      }
      void retire(server, exitGraceMs);
    }, idleMs);
    timer.unref?.();
    server.idleTimer = timer;
  }

  async function retire(server: ManagedServer, graceMs: number): Promise<void> {
    if (server.disposing) return;
    server.disposing = true;
    if (server.idleTimer !== null) {
      clearTimeout(server.idleTimer);
      server.idleTimer = null;
    }
    servers.delete(server.key);
    // A fresh server starts its documents at version 1, so the versions cached for
    // this one would make the first publish look stale.
    for (const uri of server.opened) store.clear(uri);
    const client = server.client;
    server.client = null;
    server.starting = null;
    if (client === null) return;
    // Ask politely first; a server that ignores shutdown is killed after the grace.
    try {
      await client.request('shutdown', null, 500);
    } catch {
      // The server may already be gone; the kill below is what matters.
    }
    client.notify('exit', null);
    if (graceMs > 0) await delay(graceMs);
    client.dispose();
  }

  async function enforceCap(keep: ManagedServer): Promise<void> {
    if (servers.size <= maxServers) return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // Re-check: another request may have evicted or removed an entry while we waited.
      if (servers.size <= maxServers) return;
      let victim: ManagedServer | undefined;
      for (const server of servers.values()) {
        if (server === keep || server.disposing || server.busy > 0 || server.starting !== null) {
          continue;
        }
        if (victim === undefined || server.lastUsed < victim.lastUsed) victim = server;
      }
      if (victim !== undefined) {
        await retire(victim, exitGraceMs);
        return;
      }
      if (attempt === 0) await delay(CAP_RETRY_MS);
    }
    throw new LspLimitError();
  }

  function handleCrash(server: ManagedServer, reason: string): void {
    if (disposed || server.disposing) return;
    server.client = null;
    server.starting = null;
    // The next edit re-opens its document on the fresh server. Document versions are
    // kept: restarting at version 1 would let the store reject the first publish as
    // stale because it still holds the version from before the crash.
    server.opened.clear();
    server.restarts += 1;
    const at = now();
    server.firstCrashAt ??= at;
    server.lastCrashAt = at;
    const windowStart = server.firstCrashAt ?? at;
    if (server.restarts >= MAX_RESTARTS && at - windowStart < RESTART_WINDOW_MS) {
      server.failed = true;
      logger?.error('lsp: giving up after repeated crashes', {
        root: server.root,
        language: server.language,
        restarts: server.restarts,
        reason,
      });
      return;
    }
    logger?.warn('lsp: server exited', {
      root: server.root,
      language: server.language,
      restarts: server.restarts,
      reason,
    });
  }

  function handleNotification(server: ManagedServer, method: string, params: unknown): void {
    if (method !== 'textDocument/publishDiagnostics') return;
    const parsed = PublishDiagnosticsSchema.safeParse(params);
    if (!parsed.success) return;
    const { uri, version } = parsed.data;
    const diagnostics = normalizeDiagnostics(parsed.data.diagnostics);
    if (!store.set(uri, version ?? null, diagnostics)) return;
    recordSummary(server, uri, diagnostics);
    // Deleting the current entry during iteration is safe for a Set.
    for (const waiter of server.waiters) {
      if (waiter.uri !== uri) continue;
      // A publish from before the edit cannot satisfy a waiter that asked for the
      // version the edit just produced.
      if (waiter.minVersion !== null && typeof version === 'number' && version < waiter.minVersion) {
        continue;
      }
      server.waiters.delete(waiter);
      waiter.settle();
    }
  }

  function beginStart(server: ManagedServer): Promise<LspClient> {
    const client = createLspClient({
      command: server.resolved.command,
      args: server.resolved.definition.args,
      cwd: server.root,
      env,
      spawn: options.spawn,
      platform,
      logger,
      requestTimeoutMs,
      onNotification: (method, params) => {
        handleNotification(server, method, params);
      },
      onExit: (reason) => {
        handleCrash(server, reason);
      },
    });
    server.client = client;
    const rootUri = pathToFileURL(server.root).toString();
    const promise = (async () => {
      try {
        await client.request(
          'initialize',
          {
            processId: process.pid,
            clientInfo: { name: 'tuffcode', version: '0.0.0' },
            rootUri,
            workspaceFolders: [{ uri: rootUri, name: basename(server.root) }],
            capabilities: {
              textDocument: {
                synchronization: { dynamicRegistration: false, didSave: false },
                publishDiagnostics: { relatedInformation: true, versionSupport: true },
              },
              workspace: { configuration: false, workspaceFolders: false },
            },
          },
          INITIALIZE_TIMEOUT_MS,
        );
        client.notify('initialized', {});
        return client;
      } catch (error) {
        if (server.client === client) server.client = null;
        client.dispose();
        throw error;
      }
    })();
    server.starting = promise;
    const clear = (): void => {
      if (server.starting === promise) server.starting = null;
    };
    void promise.then(clear, clear);
    return promise;
  }

  async function ensureClient(
    server: ManagedServer,
    signal: AbortSignal | undefined,
  ): Promise<LspClient> {
    if (server.failed) {
      if (now() - server.lastCrashAt < RESTART_WINDOW_MS) {
        throw new Error('lsp server disabled after repeated crashes');
      }
      // A quiet window has passed; the server gets another chance.
      server.failed = false;
      server.restarts = 0;
      server.firstCrashAt = null;
    }
    if (server.client !== null) {
      if (server.restarts > 0 && now() - server.lastCrashAt >= HEALTHY_RESET_MS) {
        server.restarts = 0;
        server.firstCrashAt = null;
      }
      return server.client;
    }
    if (server.starting !== null) {
      // Another call owns the cold start; wait for it instead of spawning a second child.
      return abortable(server.starting, signal);
    }
    if (isAborted(signal)) throw abortError();
    const backoff = server.restarts === 0 ? 0 : Math.min(250 * 2 ** (server.restarts - 1), 5_000);
    if (backoff > 0) await abortable(delay(backoff), signal);
    if (isAborted(signal)) throw abortError();
    const started = beginStart(server);
    try {
      return await abortable(started, signal);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError' && server.starting === started) {
        // This call owns the cold start. An abandoned server would keep a child
        // alive with no user, so its process tree is killed here. A warm server is
        // shared and is deliberately left running when only the wait is aborted.
        server.starting = null;
        // `server.client` is narrowed to null by the early return above; the start
        // still holds the child, so read it back through the widened type.
        const client = server.client as LspClient | null;
        server.client = null;
        client?.dispose();
      }
      throw error;
    }
  }

  async function waitForPublish(
    server: ManagedServer,
    uri: string,
    minVersion: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (isAborted(signal)) throw abortError();
    const { promise, resolve: settle, reject } = Promise.withResolvers<void>();
    const waiter: Waiter = { uri, minVersion, settle };
    server.waiters.add(waiter);
    const timer = setTimeout(() => {
      if (server.waiters.delete(waiter)) settle();
    }, waitMs);
    timer.unref?.();
    const onAbort = (): void => {
      if (server.waiters.delete(waiter)) {
        clearTimeout(timer);
        reject(abortError());
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await promise;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      server.waiters.delete(waiter);
    }
  }

  async function lspDiagnostics(
    server: ManagedServer,
    input: LspDiagnosticsInput,
  ): Promise<LspDiagnostic[]> {
    const client = await ensureClient(server, input.signal);
    const uri = pathToFileURL(input.filePath).toString();
    const version = (server.versions.get(uri) ?? 0) + 1;
    server.versions.set(uri, version);
    // Register the waiter before writing: a fast server can publish inside the same
    // tick as the notification.
    const publish = waitForPublish(server, uri, version, input.signal);
    if (server.opened.has(uri)) {
      client.notify('textDocument/didChange', {
        textDocument: { uri, version },
        contentChanges: [{ text: input.text }],
      });
    } else {
      server.opened.add(uri);
      client.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: server.language, version, text: input.text },
      });
    }
    // A timeout resolves the waiter, so the last known diagnostics come back. They
    // may predate this edit; that is still better than failing the whole call.
    await publish;
    return store.get(uri).slice(0, MAX_DIAGNOSTICS_PER_FILE);
  }

  async function commandDiagnostics(
    server: ResolvedServer,
    root: string,
    input: LspDiagnosticsInput,
  ): Promise<LspDiagnostic[]> {
    if (isAborted(input.signal)) throw abortError();
    const cacheKey = `${root}\u0000${createHash('sha256').update(input.text).digest('hex')}`;
    const cached = tscCache.get(cacheKey);
    let stdout: string;
    if (cached !== undefined && now() - cached.at < TSC_CACHE_MS) {
      // A burst of edits shares one whole-project run.
      stdout = cached.stdout;
    } else {
      const result = await runCommand(server.command, server.definition.args, {
        cwd: root,
        timeoutMs: TSC_TIMEOUT_MS,
      });
      stdout = result.stdout;
      tscCache.set(cacheKey, { at: now(), stdout });
    }
    if (isAborted(input.signal)) throw abortError();
    const wanted = new Set<string>([resolve(input.filePath)]);
    try {
      wanted.add(await realpath(input.filePath));
    } catch {
      // The file may have been deleted between the edit and the check.
    }
    const diagnostics: LspDiagnostic[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const match = TSC_DIAGNOSTIC.exec(line);
      if (match === null) continue;
      const file = match[1];
      const lineText = match[2];
      const columnText = match[3];
      const severity = match[4];
      const code = match[5];
      const message = match[6];
      if (
        file === undefined ||
        lineText === undefined ||
        columnText === undefined ||
        severity === undefined ||
        code === undefined ||
        message === undefined
      ) {
        continue;
      }
      if (!wanted.has(resolve(root, file))) continue;
      diagnostics.push({
        severity: severity === 'error' ? 1 : 2,
        line: Number(lineText),
        column: Number(columnText),
        message: message.trim(),
        source: 'tsc',
        code,
      });
    }
    return diagnostics.slice(0, MAX_DIAGNOSTICS_PER_FILE);
  }

  interface ProviderResult {
    diagnostics: LspDiagnostic[];
    /** The manager's own provider identity, never the page-supplied `source` field. */
    provider: string;
  }

  async function languageDiagnostics(input: LspDiagnosticsInput): Promise<ProviderResult | null> {
    if (disposed) return null;
    if (isAborted(input.signal)) throw abortError();
    const language = languageForPath(input.filePath);
    if (language === null) return null;
    const root = await realRoot(input.worktree);
    const resolved = await resolveServer(root, language);
    if (resolved === null) return null;
    if (resolved.definition.kind === 'command') {
      return {
        diagnostics: await commandDiagnostics(resolved, root, input),
        provider: resolved.definition.id,
      };
    }
    const server = serverFor(root, language, resolved);
    server.busy += 1;
    touch(server);
    try {
      await enforceCap(server);
      return { diagnostics: await lspDiagnostics(server, input), provider: 'typescript' };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        // An abandoned cold start has already been killed; do not keep a dead entry.
        if (server.client === null && server.starting === null) servers.delete(server.key);
        throw error;
      }
      if (error instanceof LspLimitError) {
        // The cap rejected this request; it is not a start failure, so the server is
        // not disabled. Only a never-started entry is removed: with maxServers=1 a
        // request for another root can hit the cap while this server is live.
        if (server.client === null && server.starting === null) servers.delete(server.key);
        const fallback = await resolveFallback(root, language);
        return fallback === null
          ? null
          : {
              diagnostics: await commandDiagnostics(fallback, root, input),
              provider: fallback.definition.id,
            };
      }
      const reason = error instanceof Error ? error.message : String(error);
      if (server.client === null && server.starting === null && !server.failed) {
        // The language server could not start at all. Retrying it on every edit would
        // spawn a doomed child each time, so it is disabled until the failure window
        // passes and the command fallback answers meanwhile.
        server.failed = true;
        server.firstCrashAt ??= now();
        server.lastCrashAt = now();
        logger?.warn('lsp: language server unavailable; using the command fallback', {
          root,
          language,
          reason,
        });
      }
      const fallback = await resolveFallback(root, language);
      if (fallback === null) return null;
      return {
        diagnostics: await commandDiagnostics(fallback, root, input),
        provider: fallback.definition.id,
      };
    } finally {
      server.busy -= 1;
      if (servers.has(server.key)) touch(server);
    }
  }

  /**
   * The language server or tsc result, then every other provider. The summary records
   * this merged value, so a provider added here later (ESLint) is counted instead of
   * the file showing as clean.
   */
  async function diagnosticsFor(input: LspDiagnosticsInput): Promise<LspDiagnostic[] | null> {
    const primary = await languageDiagnostics(input);
    // A plain JavaScript project has no TypeScript tooling but may still have ESLint;
    // the lint provider must run even when the language server has nothing to say.
    const lint = await eslint.diagnosticsFor(input);
    const root = await realRoot(input.worktree);
    if (primary === null) {
      if (lint === null) return null;
      const capped = lint.slice(0, MAX_DIAGNOSTICS_PER_FILE);
      recordSummaryPath(root, input.filePath, capped, ['eslint']);
      return capped;
    }
    // The label is the manager's provider identity, so a language server cannot spoof
    // it by publishing `source: 'tsc'`. A merged provider (ESLint) records its own
    // label over the same merged array.
    const merged =
      lint === null || lint.length === 0
        ? primary.diagnostics
        : [...primary.diagnostics, ...lint].slice(0, MAX_DIAGNOSTICS_PER_FILE);
    recordSummaryPath(root, input.filePath, merged, [
      primary.provider,
      ...(lint === null || lint.length === 0 ? [] : ['eslint']),
    ]);
    return merged;
  }

  function summaryFor(worktree: string): { files: DiagnosticsSummaryEntry[] } {
    const root = roots.get(worktree) ?? resolve(worktree);
    return { files: lastSummaries.get(root) ?? [] };
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    if (summaryTimer !== null) {
      clearTimeout(summaryTimer);
      summaryTimer = null;
    }
    const remaining = [...servers.values()];
    servers.clear();
    for (const server of remaining) {
      server.disposing = true;
      if (server.idleTimer !== null) {
        clearTimeout(server.idleTimer);
        server.idleTimer = null;
      }
      const client = server.client;
      server.client = null;
      server.starting = null;
      for (const waiter of server.waiters) waiter.settle();
      server.waiters.clear();
      client?.dispose();
    }
    store.clearAll();
    tscCache.clear();
    resolutions.clear();
    fallbacks.clear();
    roots.clear();
  }

  return {
    diagnosticsFor,
    dispose,
    stats: () => ({ servers: servers.size, keys: [...servers.keys()] }),
    cached: () => store.entries(),
    summaryFor,
  };
}
