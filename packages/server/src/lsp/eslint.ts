import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ResolveCommand } from '../adapters/resolveCommand.js';
import { scrubbedEnv } from '../git/runGit.js';
import type { LspDiagnostic } from './diagnostics.js';
import { languageForPath, localBin } from './servers.js';

/**
 * ESLint as a sibling diagnostics provider. There is no reliable ESLint language
 * server binary on PATH, so this runs the workspace CLI over stdin with the file path
 * relative to the worktree, which is what lets a nested `eslint.config.mjs` resolve.
 *
 * Discovery is the workspace `node_modules/.bin/eslint` first and PATH second; a
 * missing binary is a quiet absence, cached per worktree, never a warning per edit.
 * Nothing is ever installed. A content hash keys the cache so an unchanged file is
 * linted once, and the whole run is capped by the same 1500 ms budget as the LSP path.
 */
export const ESLINT_TIMEOUT_MS = 1_500;
const CACHE_LIMIT = 64;
const DIRECTORY_CACHE_LIMIT = 64;

export type EslintRunner = (input: {
  command: string;
  args: readonly string[];
  cwd: string;
  text: string;
  timeoutMs: number;
}) => Promise<string>;

export interface EslintProviderOptions {
  resolveCommand: ResolveCommand;
  runCommand?: EslintRunner;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  logger?: { debug(message: string, fields?: Record<string, unknown>): void };
}

export interface EslintProvider {
  /** ESLint diagnostics for one file, or null when ESLint is absent or not applicable. */
  diagnosticsFor(input: {
    worktree: string;
    filePath: string;
    text: string;
  }): Promise<LspDiagnostic[] | null>;
}

const MESSAGE_SCHEMA = /"messages"/;
function defaultRunner(input: {
  command: string;
  args: readonly string[];
  cwd: string;
  text: string;
  timeoutMs: number;
}): Promise<string> {
  const { promise, resolve: settle, reject } = Promise.withResolvers<string>();
  const child = spawn(input.command, [...input.args], {
    cwd: input.cwd,
    env: scrubbedEnv(),
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // The child already exited.
    }
    reject(new Error(`eslint timed out after ${input.timeoutMs}ms`));
  }, input.timeoutMs);
  timer.unref?.();
  child.stdin.on('error', () => undefined);
  child.stdout.on('data', (chunk: Buffer | string) => {
    stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer | string) => {
    stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  });
  child.on('error', (error) => {
    clearTimeout(timer);
    reject(error);
  });
  // ESLint exits 1 whenever it reports a problem; stdout is the result either way.
  child.on('close', () => {
    clearTimeout(timer);
    void stderr;
    settle(stdout);
  });
  child.stdin.end(input.text);
  return promise;
}

function parseEslintOutput(stdout: string): LspDiagnostic[] {
  if (!MESSAGE_SCHEMA.test(stdout)) return [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(decoded)) return [];
  const diagnostics: LspDiagnostic[] = [];
  for (const entry of decoded) {
    if (typeof entry !== 'object' || entry === null || !('messages' in entry)) continue;
    const messages = entry.messages;
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      if (typeof message !== 'object' || message === null) continue;
      const text =
        'message' in message && typeof message.message === 'string'
          ? message.message.trim()
          : '';
      if (text.length === 0) continue;
      const severity = 'severity' in message && message.severity === 2 ? 1 : 2;
      const ruleId =
        'ruleId' in message && typeof message.ruleId === 'string' ? message.ruleId : undefined;
      const line =
        'line' in message && typeof message.line === 'number' ? Math.max(1, message.line) : 1;
      const column =
        'column' in message && typeof message.column === 'number'
          ? Math.max(1, message.column)
          : 1;
      diagnostics.push({
        severity,
        line,
        column,
        message: text,
        source: 'eslint',
        ...(ruleId === undefined ? {} : { code: ruleId }),
      });
    }
  }
  return diagnostics;
}

/** The relative path inside the first base that contains `filePath`, if any. */
function matchingRelative(bases: readonly string[], filePath: string): string | null {
  for (const base of bases) {
    const rel = relative(base, filePath);
    if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  }
  return null;
}

export function createEslintProvider(options: EslintProviderOptions): EslintProvider {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? ESLINT_TIMEOUT_MS;
  const runCommand = options.runCommand ?? defaultRunner;
  const commands = new Map<string, string | null>();
  const roots = new Map<string, string>();
  const directories = new Map<string, string>();
  const cache = new Map<string, LspDiagnostic[]>();

  /**
   * A worktree arrives spelled the way its owner named it, which can be a symlink
   * (macOS `/var`, a linked checkout) or a Windows 8.3 short path, while the file path
   * arrives either resolved or still linked. `relative()` across two spellings walks
   * out of the tree, so both sides are resolved: the worktree once per worktree, and
   * the file's directory only when its given spelling does not match. The four
   * combinations are covered and a file genuinely outside the worktree still fails.
   */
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

  async function realDirectory(filePath: string): Promise<string> {
    const directory = dirname(filePath);
    const cached = directories.get(directory);
    if (cached !== undefined) return cached;
    let resolved: string;
    try {
      resolved = await realpath(directory);
    } catch {
      // A file that does not exist yet keeps the spelling it was given.
      resolved = directory;
    }
    if (directories.size >= DIRECTORY_CACHE_LIMIT) {
      const oldest = directories.keys().next().value;
      if (oldest !== undefined) directories.delete(oldest);
    }
    directories.set(directory, resolved);
    return resolved;
  }

  async function relativeToRoot(root: string, filePath: string): Promise<string | null> {
    const real = await realRoot(root);
    const bases = real === root ? [root] : [root, real];
    const direct = matchingRelative(bases, filePath);
    if (direct !== null) return direct;
    // The file path may carry a spelling the worktree does not, so resolve the
    // directory it lives in and try again. This realpath runs only on the miss.
    const directory = await realDirectory(filePath);
    if (directory === dirname(filePath)) return null;
    return matchingRelative(bases, join(directory, basename(filePath)));
  }

  async function commandFor(root: string): Promise<string | null> {
    const cached = commands.get(root);
    if (cached !== undefined) return cached;
    const command =
      localBin(root, 'eslint', platform) ?? (await options.resolveCommand('eslint'));
    commands.set(root, command);
    if (command === null) {
      // Quiet absence: one debug line per worktree, never a warning per edit.
      options.logger?.debug('eslint: no workspace or PATH binary', { root });
    }
    return command;
  }

  return {
    async diagnosticsFor(input) {
      if (languageForPath(input.filePath) === null) return null;
      const root = resolve(input.worktree);
      const rel = await relativeToRoot(root, input.filePath);
      if (rel === null) return null;
      const command = await commandFor(root);
      if (command === null) return null;
      const key = `${root}\u0000${rel}\u0000${createHash('sha256').update(input.text).digest('hex')}`;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      const run = runCommand({
        command,
        args: [
          '--format',
          'json',
          '--stdin',
          '--stdin-filename',
          rel.split('\\').join('/'),
        ],
        cwd: root,
        text: input.text,
        timeoutMs,
      });
      const { promise: expired, resolve: expire } = Promise.withResolvers<{ slow: true }>();
      const timer = setTimeout(() => expire({ slow: true }), timeoutMs);
      timer.unref?.();
      let stdout: string;
      try {
        const outcome = await Promise.race([
          run.then((value) => ({ value })),
          expired,
        ]);
        if ('slow' in outcome) return null;
        stdout = outcome.value;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
      const diagnostics = parseEslintOutput(stdout);
      if (cache.size >= CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, diagnostics);
      return diagnostics;
    },
  };
}
