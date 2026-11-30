import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createLspClient, type LspChild, type LspClient, type LspClientOptions } from './client.js';

const spawnControl = vi.hoisted(() => ({
  calls: [] as { command: string; args: readonly string[]; options: Record<string, unknown> }[],
  taskkill: null as unknown,
}));

vi.mock('node:child_process', () => ({
  spawn: (command: string, args: readonly string[], options: Record<string, unknown>) => {
    spawnControl.calls.push({ command, args, options });
    if (command !== 'taskkill' || spawnControl.taskkill === null) {
      throw new Error(`unexpected spawn of ${command}`);
    }
    return spawnControl.taskkill;
  },
}));

interface FakeChild {
  chunks: Buffer[];
  writes: Record<string, unknown>[];
  stdout: EventEmitter;
  stderr: EventEmitter;
  events: EventEmitter;
  kills: number;
  signals: (NodeJS.Signals | undefined)[];
}

type OnWrite = (message: Record<string, unknown>, fake: FakeChild) => void;

function decodeChunk(chunk: Buffer): Record<string, unknown> {
  const end = chunk.indexOf('\r\n\r\n');
  if (end === -1) throw new Error('write was not content-length framed');
  const header = chunk.subarray(0, end).toString('ascii');
  const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1]);
  return JSON.parse(chunk.subarray(end + 4, end + 4 + length).toString('utf8')) as Record<
    string,
    unknown
  >;
}

function fakeChild(onWrite?: OnWrite): { fake: FakeChild; child: LspChild } {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const events = new EventEmitter();
  const fake: FakeChild = { chunks: [], writes: [], stdout, stderr, events, kills: 0, signals: [] };
  const child: LspChild = {
    pid: 4242,
    stdin: {
      write: (chunk) => {
        fake.chunks.push(chunk);
        const message = decodeChunk(chunk);
        fake.writes.push(message);
        onWrite?.(message, fake);
        return true;
      },
      on: () => undefined,
    },
    stdout: { on: (event, listener) => stdout.on(event, listener) },
    stderr: { on: (event, listener) => stderr.on(event, listener) },
    on: (event, listener) => events.on(event, listener),
    kill: (signal) => {
      fake.kills += 1;
      fake.signals.push(signal);
      return true;
    },
  };
  return { fake, child };
}

function frameOf(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body]);
}

interface Harness {
  fake: FakeChild;
  client: LspClient;
}

function harness(options: Partial<LspClientOptions> = {}, onWrite?: OnWrite): Harness {
  const { fake, child } = fakeChild(onWrite);
  const client = createLspClient({
    command: 'typescript-language-server',
    args: ['--stdio'],
    cwd: '/tmp',
    env: {},
    spawn: () => child,
    requestTimeoutMs: 5_000,
    ...options,
  });
  return { fake, client };
}

describe('createLspClient', () => {
  it('frames a request with Content-Length and resolves the matching response', async () => {
    const { fake, client } = harness();
    const pending = client.request('initialize', { rootUri: 'file:///tmp/project' });

    expect(fake.chunks).toHaveLength(1);
    expect(fake.chunks[0]?.toString('ascii')).toMatch(/^Content-Length: \d+\r\n\r\n\{/);
    expect(fake.writes[0]).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { rootUri: 'file:///tmp/project' },
    });

    fake.stdout.emit('data', frameOf({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } }));
    await expect(pending).resolves.toEqual({ capabilities: {} });
    client.dispose();
  });

  it('dispatches two frames in one chunk and a frame split across two chunks', () => {
    const seen: string[] = [];
    const { fake, client } = harness({ onNotification: (method) => seen.push(method) });

    fake.stdout.emit(
      'data',
      Buffer.concat([
        frameOf({ jsonrpc: '2.0', method: 'first' }),
        frameOf({ jsonrpc: '2.0', method: 'second' }),
      ]),
    );
    expect(seen).toEqual(['first', 'second']);

    const split = frameOf({ jsonrpc: '2.0', method: 'third' });
    fake.stdout.emit('data', split.subarray(0, 12));
    expect(seen).toEqual(['first', 'second']);
    fake.stdout.emit('data', split.subarray(12));
    expect(seen).toEqual(['first', 'second', 'third']);
    client.dispose();
  });

  it('accepts a newline delimited json object', () => {
    const seen: string[] = [];
    const { fake, client } = harness({ onNotification: (method) => seen.push(method) });
    fake.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'line' })}\n`));
    expect(seen).toEqual(['line']);
    client.dispose();
  });

  it('answers workspace/configuration with one null per item', () => {
    const { fake, client } = harness();
    fake.stdout.emit(
      'data',
      frameOf({
        jsonrpc: '2.0',
        id: 9,
        method: 'workspace/configuration',
        params: { items: [{ section: 'typescript' }, { section: 'editor' }] },
      }),
    );
    expect(fake.writes[0]).toEqual({ jsonrpc: '2.0', id: 9, result: [null, null] });
    client.dispose();
  });

  it('skips a malformed body and keeps parsing the next frame', () => {
    const seen: string[] = [];
    const { fake, client } = harness({ onNotification: (method) => seen.push(method) });
    const broken = Buffer.from('Content-Length: 5\r\n\r\n{oops', 'ascii');
    fake.stdout.emit('data', Buffer.concat([broken, frameOf({ jsonrpc: '2.0', method: 'after' })]));
    expect(seen).toEqual(['after']);
    client.dispose();
  });

  it('rejects pending requests and kills the child on dispose', async () => {
    const { fake, client } = harness();
    const pending = client.request('textDocument/hover', {});
    client.dispose();
    await expect(pending).rejects.toThrow('lsp client disposed');
    expect(fake.kills).toBe(1);
    expect(fake.signals).toEqual(['SIGKILL']);
  });

  it('fails pending requests when the server exits', async () => {
    const { fake, client } = harness();
    const pending = client.request('textDocument/hover', {});
    fake.events.emit('exit', 1, null);
    await expect(pending).rejects.toThrow('lsp server exited (1)');
  });

  it('kills the process tree with taskkill on Windows', () => {
    interface TaskkillFake {
      on(event: string, listener: (...args: never[]) => void): TaskkillFake;
      unref(): void;
    }
    const taskkill: TaskkillFake = { on: () => taskkill, unref: () => undefined };
    spawnControl.taskkill = taskkill;
    spawnControl.calls.length = 0;
    const { fake, client } = harness({ platform: 'win32' });
    client.dispose();
    expect(spawnControl.calls).toHaveLength(1);
    expect(spawnControl.calls[0]).toMatchObject({
      command: 'taskkill',
      args: ['/pid', '4242', '/T', '/F'],
      options: { windowsHide: true },
    });
    expect(fake.kills).toBe(0);
  });
});
