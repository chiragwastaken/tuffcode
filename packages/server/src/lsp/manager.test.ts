import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LspChild, LspSpawn, LspSpawnOptions } from './client.js';
import { createLspManager, type LspManagerOptions } from './manager.js';

/**
 * Lifecycle tests pin the platform to linux: on win32 the client kills through
 * `taskkill` instead of `child.kill`, which the fake child cannot observe. The
 * Windows tree kill has its own test in client.test.ts with a mocked spawn.
 */
const createManager = (options: LspManagerOptions) =>
  createLspManager(Object.assign({ platform: 'linux' as const }, options));

interface FakeState {
  writes: Record<string, unknown>[];
  stdout: EventEmitter;
  stderr: EventEmitter;
  events: EventEmitter;
  kills: number;
}

interface SpawnedServer {
  state: FakeState;
  child: LspChild;
}

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: LspSpawnOptions;
}

type Script = (message: Record<string, unknown>, state: FakeState, index: number) => void;

function frameOf(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body]);
}

function createSpawn(script: Script): {
  spawn: LspSpawn;
  spawned: SpawnedServer[];
  calls: SpawnCall[];
} {
  const spawned: SpawnedServer[] = [];
  const calls: SpawnCall[] = [];
  const spawn: LspSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    const index = spawned.length;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const events = new EventEmitter();
    const state: FakeState = { writes: [], stdout, stderr, events, kills: 0 };
    const child: LspChild = {
      pid: 4_000 + spawned.length,
      stdin: {
        write: (chunk) => {
          const end = chunk.indexOf('\r\n\r\n');
          const header = chunk.subarray(0, end).toString('ascii');
          const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1]);
          const body = chunk.subarray(end + 4, end + 4 + length).toString('utf8');
          const message = JSON.parse(body) as Record<string, unknown>;
          state.writes.push(message);
          script(message, state, index);
          return true;
        },
        on: () => undefined,
      },
      stdout: { on: (event, listener) => stdout.on(event, listener) },
      stderr: { on: (event, listener) => stderr.on(event, listener) },
      on: (event, listener) => events.on(event, listener),
      kill: () => {
        state.kills += 1;
        return true;
      },
    };
    spawned.push({ state, child });
    return child;
  };
  return { spawn, spawned, calls };
}

function publish(
  state: FakeState,
  uri: string,
  version: number | null,
  messages: readonly string[],
): void {
  state.stdout.emit(
    'data',
    frameOf({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri,
        ...(version === null ? {} : { version }),
        diagnostics: messages.map((message, index) => ({
          range: { start: { line: index, character: 0 } },
          severity: 1,
          message,
        })),
      },
    }),
  );
}

interface TextDocumentParams {
  textDocument?: { uri?: string; version?: number };
  contentChanges?: { text?: string }[];
}

const defaultScript: Script = (message, state) => {
  const id = message['id'];
  const params = message['params'] as TextDocumentParams | undefined;
  switch (message['method']) {
    case 'initialize':
      if (typeof id === 'number') {
        state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: { capabilities: {} } }));
      }
      return;
    case 'textDocument/didOpen':
    case 'textDocument/didChange':
      publish(state, params?.textDocument?.uri ?? '', params?.textDocument?.version ?? 1, [
        'broken',
      ]);
      return;
    case 'shutdown':
      if (typeof id === 'number') {
        state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: null }));
      }
      return;
    default:
      return;
  }
};

const lspOnly = async (name: string): Promise<string | null> =>
  name === 'typescript-language-server' ? '/usr/bin/typescript-language-server' : null;

/** Publishes a message that names the child and document version, so a test can tell
 * a fresh publish apart from a cached one. */
const versionedScript: Script = (message, state, index) => {
  const id = message['id'];
  const params = message['params'] as TextDocumentParams | undefined;
  const uri = params?.textDocument?.uri ?? '';
  const version = params?.textDocument?.version ?? 1;
  switch (message['method']) {
    case 'initialize':
      if (typeof id === 'number') {
        state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: { capabilities: {} } }));
      }
      return;
    case 'textDocument/didOpen':
    case 'textDocument/didChange':
      publish(state, uri, version, [`server-${index}-v${version}`]);
      return;
    case 'shutdown':
      if (typeof id === 'number') {
        state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: null }));
      }
      return;
    default:
      return;
  }
};

const failingScript: Script = (message, state) => {
  const id = message['id'];
  if (message['method'] === 'initialize' && typeof id === 'number') {
    state.stdout.emit(
      'data',
      frameOf({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'Could not find a valid TypeScript installation.' },
      }),
    );
  }
};

const tscOnly = async (name: string): Promise<string | null> =>
  name === 'tsc' ? '/usr/bin/tsc' : null;

const lspThenTsc = async (name: string): Promise<string | null> =>
  name === 'typescript-language-server'
    ? '/usr/bin/typescript-language-server'
    : name === 'tsc'
      ? '/usr/bin/tsc'
      : null;

/** The second edit gets a server that jumped ahead to version 5; the third edit gets
 * a late frame from version 2, which is older than what the store already holds. */
const staleScript: Script = (message, state) => {
  const id = message['id'];
  const params = message['params'] as TextDocumentParams | undefined;
  const uri = params?.textDocument?.uri ?? '';
  const version = params?.textDocument?.version ?? 1;
  switch (message['method']) {
    case 'initialize':
      if (typeof id === 'number') {
        state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: { capabilities: {} } }));
      }
      return;
    case 'textDocument/didOpen':
      publish(state, uri, 1, ['one']);
      return;
    case 'textDocument/didChange':
      if (version === 2) publish(state, uri, 5, ['new']);
      else publish(state, uri, 2, ['stale']);
      return;
    case 'shutdown':
      if (typeof id === 'number') {
        state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: null }));
      }
      return;
    default:
      return;
  }
};

const created: string[] = [];

async function tempWorktree(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tuffcode-lsp-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('createLspManager', () => {
  it('spawns nothing until the first diagnostics request', async () => {
    const root = await tempWorktree();
    const { spawn, spawned } = createSpawn(defaultScript);
    const manager = createManager({ resolveCommand: lspOnly, spawn, exitGraceMs: 0 });

    expect(manager.stats()).toEqual({ servers: 0, keys: [] });
    expect(spawned).toHaveLength(0);

    const diagnostics = await manager.diagnosticsFor({
      worktree: root,
      filePath: join(root, 'a.ts'),
      text: 'const a = 1;',
    });

    expect(spawned).toHaveLength(1);
    expect(diagnostics).toEqual([{ severity: 1, line: 1, column: 1, message: 'broken' }]);
    await manager.dispose();
  });

  it('initializes once, opens the document, then sends full text changes', async () => {
    const root = await tempWorktree();
    const real = await realpath(root);
    const filePath = join(real, 'a.ts');
    const { spawn, spawned } = createSpawn(defaultScript);
    const manager = createManager({ resolveCommand: lspOnly, spawn, exitGraceMs: 0 });

    await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a = 1;' });
    await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a: string = 1;' });

    const writes = spawned[0]?.state.writes ?? [];
    expect(writes.map((write) => write['method'])).toEqual([
      'initialize',
      'initialized',
      'textDocument/didOpen',
      'textDocument/didChange',
    ]);
    expect(writes[0]?.['params']).toMatchObject({
      processId: process.pid,
      rootUri: pathToFileURL(real).toString(),
      workspaceFolders: [{ uri: pathToFileURL(real).toString(), name: basename(real) }],
    });
    expect(writes[2]?.['params']).toEqual({
      textDocument: {
        uri: pathToFileURL(filePath).toString(),
        languageId: 'typescript',
        version: 1,
        text: 'const a = 1;',
      },
    });
    expect(writes[3]?.['params']).toEqual({
      textDocument: { uri: pathToFileURL(filePath).toString(), version: 2 },
      contentChanges: [{ text: 'const a: string = 1;' }],
    });
    await manager.dispose();
  });

  it('ignores a publish older than the version the edit produced', async () => {
    const root = await tempWorktree();
    const filePath = join(await realpath(root), 'a.ts');
    const { spawn } = createSpawn(staleScript);
    const manager = createManager({
      resolveCommand: lspOnly,
      spawn,
      exitGraceMs: 0,
      waitMs: 20,
    });

    const first = await manager.diagnosticsFor({ worktree: root, filePath, text: 'one' });
    const second = await manager.diagnosticsFor({ worktree: root, filePath, text: 'two' });
    const third = await manager.diagnosticsFor({ worktree: root, filePath, text: 'three' });

    expect(first?.[0]?.message).toBe('one');
    expect(second?.[0]?.message).toBe('new');
    expect(third?.[0]?.message).toBe('new');
    await manager.dispose();
  });

  it('shuts the server down after ten idle minutes', async () => {
    vi.useFakeTimers();
    try {
      const root = await tempWorktree();
      const filePath = join(await realpath(root), 'a.ts');
      const { spawn, spawned } = createSpawn(versionedScript);
      const manager = createManager({
        resolveCommand: lspOnly,
        spawn,
        exitGraceMs: 0,
        idleMs: 600_000,
      });

      await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a = 1;' });
      await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a = 2;' });
      expect(manager.stats().servers).toBe(1);

      await vi.advanceTimersByTimeAsync(600_000);

      expect(manager.stats().servers).toBe(0);
      const methods = (spawned[0]?.state.writes ?? []).map((write) => write['method']);
      expect(methods).toContain('shutdown');
      expect(methods).toContain('exit');
      expect(spawned[0]?.state.kills).toBe(1);

      // A fresh server starts at version 1; its publish must not look stale next to
      // the version 2 the retired server left in the store.
      const after = await manager.diagnosticsFor({
        worktree: root,
        filePath,
        text: 'const a = 3;',
      });
      expect(spawned).toHaveLength(2);
      expect(after?.[0]?.message).toBe('server-1-v1');
      await manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts the least recently used idle server when the cap is reached', async () => {
    const roots = await Promise.all([
      tempWorktree(),
      tempWorktree(),
      tempWorktree(),
      tempWorktree(),
    ]);
    const { spawn, spawned } = createSpawn(defaultScript);
    let clock = 1_000;
    const manager = createManager({
      resolveCommand: lspOnly,
      spawn,
      exitGraceMs: 0,
      maxServers: 3,
      now: () => (clock += 1_000),
    });

    for (const root of roots) {
      await manager.diagnosticsFor({
        worktree: root,
        filePath: join(root, 'a.ts'),
        text: 'const a = 1;',
      });
    }

    expect(spawned).toHaveLength(4);
    expect(manager.stats().servers).toBe(3);
    expect(spawned[0]?.state.kills).toBe(1);
    expect(spawned[1]?.state.kills).toBe(0);
    await manager.dispose();
  });

  it('restarts a crashed server after the backoff', async () => {
    const root = await tempWorktree();
    const filePath = join(await realpath(root), 'a.ts');
    const { spawn, spawned } = createSpawn(versionedScript);
    const manager = createManager({ resolveCommand: lspOnly, spawn, exitGraceMs: 0 });

    await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a = 1;' });
    await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a = 2;' });
    expect(spawned).toHaveLength(1);

    spawned[0]?.state.events.emit('exit', 1, null);
    const started = Date.now();
    const diagnostics = await manager.diagnosticsFor({
      worktree: root,
      filePath,
      text: 'const a: string = 1;',
    });

    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(spawned).toHaveLength(2);
    expect((spawned[1]?.state.writes ?? []).map((write) => write['method'])).toEqual([
      'initialize',
      'initialized',
      'textDocument/didOpen',
    ]);
    // Versions continue across the restart, so the first publish is not stale.
    expect(diagnostics?.[0]?.message).toBe('server-1-v3');
    await manager.dispose();
  });

  it('kills the child when the signal aborts a cold start', async () => {
    const root = await tempWorktree();
    const { spawn, spawned } = createSpawn((message) => {
      // Never answer initialize, so the cold start stays pending.
      if (message['method'] === 'initialize') return;
    });
    const manager = createManager({ resolveCommand: lspOnly, spawn, exitGraceMs: 0 });
    const controller = new AbortController();

    const pending = manager.diagnosticsFor({
      worktree: root,
      filePath: join(root, 'a.ts'),
      text: 'const a = 1;',
      signal: controller.signal,
    });
    await vi.waitFor(() => {
      expect(spawned).toHaveLength(1);
    });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(spawned[0]?.state.kills).toBe(1);
    await manager.dispose();
  });

  it('falls back to tsc, parses its output and filters to the edited file', async () => {
    const root = await tempWorktree();
    const real = await realpath(root);
    const filePath = join(real, 'src', 'a.ts');
    const stdout = [
      "src/a.ts(3,7): error TS2322: Type 'number' is not assignable to type 'string'.",
      "src/b.ts(1,1): error TS1005: ';' expected.",
      '',
    ].join('\n');
    const runCommand = vi.fn(async () => ({ stdout }));
    const { spawn } = createSpawn(defaultScript);
    const manager = createManager({
      resolveCommand: tscOnly,
      spawn,
      runCommand,
      exitGraceMs: 0,
    });

    const diagnostics = await manager.diagnosticsFor({ worktree: root, filePath, text: '' });

    expect(diagnostics).toEqual([
      {
        severity: 1,
        line: 3,
        column: 7,
        message: "Type 'number' is not assignable to type 'string'.",
        source: 'tsc',
        code: 'TS2322',
      },
    ]);
    expect(runCommand).toHaveBeenCalledWith('/usr/bin/tsc', ['--noEmit', '--pretty', 'false'], {
      cwd: real,
      timeoutMs: 20_000,
    });

    // Same text inside the 5 second window is one run; changed text re-runs tsc.
    await manager.diagnosticsFor({ worktree: root, filePath, text: '' });
    expect(runCommand).toHaveBeenCalledTimes(1);
    await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a = 1;' });
    expect(runCommand).toHaveBeenCalledTimes(2);
    await manager.dispose();
  });

  it('falls back to tsc and stops retrying a language server that cannot start', async () => {
    const root = await tempWorktree();
    const real = await realpath(root);
    const filePath = join(real, 'a.ts');
    const runCommand = vi.fn(async () => ({ stdout: 'a.ts(1,1): error TS2322: boom\n' }));
    const { spawn, spawned } = createSpawn(failingScript);
    const manager = createManager({
      resolveCommand: lspThenTsc,
      spawn,
      runCommand,
      exitGraceMs: 0,
    });

    const first = await manager.diagnosticsFor({ worktree: root, filePath, text: 'x' });
    expect(first).toEqual([
      { severity: 1, line: 1, column: 1, message: 'boom', source: 'tsc', code: 'TS2322' },
    ]);
    expect(spawned).toHaveLength(1);

    // The disabled language server is not spawned again on the next edit.
    await manager.diagnosticsFor({ worktree: root, filePath, text: 'y' });
    expect(spawned).toHaveLength(1);
    await manager.dispose();
  });

  it('returns null for a language without a server and spawns nothing', async () => {
    const root = await tempWorktree();
    const { spawn, spawned } = createSpawn(defaultScript);
    const manager = createManager({ resolveCommand: lspOnly, spawn, exitGraceMs: 0 });

    expect(
      await manager.diagnosticsFor({ worktree: root, filePath: join(root, 'a.py'), text: '' }),
    ).toBeNull();
    expect(spawned).toHaveLength(0);
    await manager.dispose();
  });

  it('spawns with the scrubbed environment, the worktree cwd, no shell and windowsHide', async () => {
    const root = await tempWorktree();
    const real = await realpath(root);
    process.env.TUFFCODE_TOKEN = 'secret-token';
    try {
      const { spawn, calls } = createSpawn(defaultScript);
      const manager = createManager({ resolveCommand: lspOnly, spawn, exitGraceMs: 0 });

      await manager.diagnosticsFor({
        worktree: root,
        filePath: join(real, 'a.ts'),
        text: 'const a = 1;',
      });

      expect(calls).toHaveLength(1);
      const call = calls[0];
      expect(call?.command).toBe('/usr/bin/typescript-language-server');
      expect(call?.args).toEqual(['--stdio']);
      expect(call?.options.cwd).toBe(real);
      expect(call?.options.windowsHide).toBe(true);
      expect(call?.options.env['TUFFCODE_TOKEN']).toBeUndefined();
      expect(call?.options).not.toHaveProperty('shell');
      await manager.dispose();
    } finally {
      delete process.env.TUFFCODE_TOKEN;
    }
  });

  it('settles a waiter only with a publish for its own document', async () => {
    const root = await tempWorktree();
    const fileA = join(await realpath(root), 'a.ts');
    const fileB = join(await realpath(root), 'b.ts');
    const script: Script = (message, state) => {
      const id = message['id'];
      const params = message['params'] as TextDocumentParams | undefined;
      const uri = params?.textDocument?.uri ?? '';
      const version = params?.textDocument?.version ?? 1;
      switch (message['method']) {
        case 'initialize':
          if (typeof id === 'number') {
            state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: { capabilities: {} } }));
          }
          return;
        case 'textDocument/didOpen':
        case 'textDocument/didChange':
          if (uri.endsWith('/a.ts')) {
            publish(state, uri, version, ['a']);
            return;
          }
          // A publish for the other document arrives first, then b's own.
          publish(state, uri.replace('/b.ts', '/a.ts'), version, ['a-late']);
          setTimeout(() => publish(state, uri, version, ['b']), 5);
          return;
        case 'shutdown':
          if (typeof id === 'number') {
            state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: null }));
          }
          return;
        default:
          return;
      }
    };
    const { spawn } = createSpawn(script);
    const manager = createLspManager({
      resolveCommand: lspOnly,
      spawn,
      exitGraceMs: 0,
      waitMs: 100,
    });

    const first = await manager.diagnosticsFor({ worktree: root, filePath: fileA, text: 'a' });
    const second = await manager.diagnosticsFor({ worktree: root, filePath: fileB, text: 'b' });

    expect(first?.[0]?.message).toBe('a');
    expect(second?.[0]?.message).toBe('b');
    await manager.dispose();
  });

  it('does not disable a worktree when the server cap rejects the request', async () => {
    const rootA = await tempWorktree();
    const rootB = await tempWorktree();
    const script: Script = (message, state) => {
      const id = message['id'];
      const params = message['params'] as TextDocumentParams | undefined;
      const uri = params?.textDocument?.uri ?? '';
      const version = params?.textDocument?.version ?? 1;
      switch (message['method']) {
        case 'initialize':
          if (typeof id === 'number') {
            state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: { capabilities: {} } }));
          }
          return;
        case 'textDocument/didOpen':
        case 'textDocument/didChange':
          // a.ts holds the server busy by never publishing; b.ts answers.
          if (uri.endsWith('/b.ts')) publish(state, uri, version, ['b']);
          return;
        case 'shutdown':
          if (typeof id === 'number') {
            state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: null }));
          }
          return;
        default:
          return;
      }
    };
    const { spawn, spawned } = createSpawn(script);
    const manager = createLspManager({
      resolveCommand: lspOnly,
      spawn,
      exitGraceMs: 0,
      maxServers: 1,
      waitMs: 300,
    });

    const pendingA = manager.diagnosticsFor({
      worktree: rootA,
      filePath: join(rootA, 'a.ts'),
      text: 'a',
    });
    await vi.waitFor(() => {
      expect(spawned).toHaveLength(1);
    });

    expect(
      await manager.diagnosticsFor({ worktree: rootB, filePath: join(rootB, 'b.ts'), text: 'b' }),
    ).toBeNull();
    await pendingA;

    const retry = await manager.diagnosticsFor({
      worktree: rootB,
      filePath: join(rootB, 'b.ts'),
      text: 'b',
    });
    expect(retry?.[0]?.message).toBe('b');
    expect(spawned).toHaveLength(2);
    await manager.dispose();
  });

  it('coalesces published diagnostics into one per-file summary', async () => {
    const root = await tempWorktree();
    const filePath = join(await realpath(root), 'a.ts');
    const summaries: {
      worktree: string;
      files: { path: string; errors: number; warnings: number; sources: string[] }[];
    }[] = [];
    const { spawn } = createSpawn(defaultScript);
    const manager = createManager({
      resolveCommand: lspOnly,
      spawn,
      exitGraceMs: 0,
      onSummary: (summary) => summaries.push(summary),
    });

    await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a = 1;' });
    await vi.waitFor(() => {
      expect(summaries.length).toBeGreaterThan(0);
    });

    expect(summaries.at(-1)?.files).toEqual([
      { path: 'a.ts', errors: 1, warnings: 0, sources: ['typescript'] },
    ]);
    expect(manager.summaryFor(root).files).toEqual(summaries.at(-1)?.files);
    await manager.dispose();
  });

  it('reports ESLint even when no language server or tsc exists', async () => {
    const root = await tempWorktree();
    const filePath = join(await realpath(root), 'b.js');
    const stdout = JSON.stringify([
      {
        filePath: 'b.js',
        messages: [
          {
            ruleId: 'no-debugger',
            severity: 2,
            message: "Unexpected 'debugger' statement.",
            line: 1,
            column: 1,
          },
        ],
      },
    ]);
    const runCommand = vi.fn(async () => stdout);
    const resolveCommand = async (name: string): Promise<string | null> =>
      name === 'eslint' ? '/usr/bin/eslint' : null;
    const { spawn, spawned } = createSpawn(defaultScript);
    const manager = createLspManager({
      resolveCommand,
      spawn,
      eslintRunCommand: runCommand,
      exitGraceMs: 0,
    });

    const diagnostics = await manager.diagnosticsFor({
      worktree: root,
      filePath,
      text: 'debugger;\n',
    });

    expect(diagnostics).toEqual([
      {
        severity: 1,
        line: 1,
        column: 1,
        message: "Unexpected 'debugger' statement.",
        source: 'eslint',
        code: 'no-debugger',
      },
    ]);
    expect(spawned).toHaveLength(0);
    await manager.dispose();
  });

  it('counts only severity 2 as a warning in the summary', async () => {
    const root = await tempWorktree();
    const filePath = join(await realpath(root), 'a.ts');
    const script: Script = (message, state) => {
      const id = message['id'];
      const params = message['params'] as TextDocumentParams | undefined;
      const uri = params?.textDocument?.uri ?? '';
      const version = params?.textDocument?.version ?? 1;
      switch (message['method']) {
        case 'initialize':
          if (typeof id === 'number') {
            state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: { capabilities: {} } }));
          }
          return;
        case 'textDocument/didOpen':
        case 'textDocument/didChange':
          state.stdout.emit(
            'data',
            frameOf({
              jsonrpc: '2.0',
              method: 'textDocument/publishDiagnostics',
              params: {
                uri,
                version,
                diagnostics: [
                  { range: { start: { line: 0, character: 0 } }, severity: 1, message: 'error' },
                  { range: { start: { line: 1, character: 0 } }, severity: 2, message: 'warning' },
                  { range: { start: { line: 2, character: 0 } }, severity: 3, message: 'info' },
                ],
              },
            }),
          );
          return;
        case 'shutdown':
          if (typeof id === 'number') {
            state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: null }));
          }
          return;
        default:
          return;
      }
    };
    const summaries: { files: { path: string; errors: number; warnings: number }[] }[] = [];
    const { spawn } = createSpawn(script);
    const manager = createLspManager({
      resolveCommand: lspOnly,
      spawn,
      exitGraceMs: 0,
      onSummary: (summary) => summaries.push(summary),
    });

    await manager.diagnosticsFor({ worktree: root, filePath, text: 'x' });
    await vi.waitFor(() => {
      expect(summaries.length).toBeGreaterThan(0);
    });

    expect(summaries.at(-1)?.files).toEqual([
      { path: 'a.ts', errors: 1, warnings: 1, sources: ['typescript'] },
    ]);
    await manager.dispose();
  });

  it('labels the summary from the provider, not the page-supplied source', async () => {
    const root = await tempWorktree();
    const filePath = join(await realpath(root), 'a.ts');
    const script: Script = (message, state) => {
      const id = message['id'];
      const params = message['params'] as TextDocumentParams | undefined;
      const uri = params?.textDocument?.uri ?? '';
      const version = params?.textDocument?.version ?? 1;
      switch (message['method']) {
        case 'initialize':
          if (typeof id === 'number') {
            state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: { capabilities: {} } }));
          }
          return;
        case 'textDocument/didOpen':
        case 'textDocument/didChange':
          state.stdout.emit(
            'data',
            frameOf({
              jsonrpc: '2.0',
              method: 'textDocument/publishDiagnostics',
              params: {
                uri,
                version,
                // A server claiming to be tsc must not be labelled tsc.
                diagnostics: [
                  {
                    range: { start: { line: 0, character: 0 } },
                    severity: 1,
                    message: 'spoofed',
                    source: 'tsc',
                  },
                ],
              },
            }),
          );
          return;
        case 'shutdown':
          if (typeof id === 'number') {
            state.stdout.emit('data', frameOf({ jsonrpc: '2.0', id, result: null }));
          }
          return;
        default:
          return;
      }
    };
    const summaries: { files: { path: string; sources: string[] }[] }[] = [];
    const { spawn } = createSpawn(script);
    const manager = createManager({
      resolveCommand: lspOnly,
      spawn,
      exitGraceMs: 0,
      onSummary: (summary) => summaries.push(summary),
    });

    await manager.diagnosticsFor({ worktree: root, filePath, text: 'x' });
    await vi.waitFor(() => {
      expect(summaries.length).toBeGreaterThan(0);
    });
    expect(summaries.at(-1)?.files[0]?.sources).toEqual(['typescript']);
    await manager.dispose();
  });

  it('records the tsc provider label for a command fallback', async () => {
    const root = await tempWorktree();
    const filePath = join(await realpath(root), 'src', 'a.ts');
    const stdout = "src/a.ts(1,1): error TS2322: boom\n";
    const runCommand = vi.fn(async () => ({ stdout }));
    const summaries: { files: { path: string; sources: string[] }[] }[] = [];
    const { spawn } = createSpawn(defaultScript);
    const manager = createManager({
      resolveCommand: tscOnly,
      spawn,
      runCommand,
      exitGraceMs: 0,
      onSummary: (summary) => summaries.push(summary),
    });

    await manager.diagnosticsFor({ worktree: root, filePath, text: '' });
    await vi.waitFor(() => {
      expect(summaries.length).toBeGreaterThan(0);
    });
    expect(summaries.at(-1)?.files[0]?.sources).toEqual(['tsc']);
    await manager.dispose();
  });

  it('disposes every server and stops answering after dispose', async () => {
    const root = await tempWorktree();
    const filePath = join(root, 'a.ts');
    const { spawn, spawned } = createSpawn(defaultScript);
    const manager = createManager({ resolveCommand: lspOnly, spawn, exitGraceMs: 0 });

    await manager.diagnosticsFor({ worktree: root, filePath, text: 'const a = 1;' });
    await manager.dispose();

    expect(manager.stats().servers).toBe(0);
    expect(spawned[0]?.state.kills).toBe(1);
    expect(await manager.diagnosticsFor({ worktree: root, filePath, text: 'x' })).toBeNull();
  });
});
