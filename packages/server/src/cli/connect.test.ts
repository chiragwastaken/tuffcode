import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PairCreateResultSchema } from '@tuffcode/contracts';
import { remoteCredentialsPath, type RemoteCredentialStore } from '@tuffcode/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from '../server.js';
import { createTempEnv, type TempEnv } from '../test-support.js';
import { ConnectError, connectToPeer } from './connect.js';
import { runCli } from './main.js';

const ISO = '2026-11-29T10:00:00.000Z';

interface MemoryStore extends RemoteCredentialStore {
  readonly values: Map<string, string>;
}

function memoryStore(): MemoryStore {
  const values = new Map<string, string>();
  return {
    values,
    get: (origin) => values.get(origin),
    set: (origin, token) => {
      values.set(origin, token);
    },
  };
}

interface Io {
  out: string;
  err: string;
  stdout(text: string): void;
  stderr(text: string): void;
}

function captureIo(): Io {
  return {
    out: '',
    err: '',
    stdout(text) {
      this.out += text;
    },
    stderr(text) {
      this.err += text;
    },
  };
}

/** A real peer with one `/bootstrap` field replaced, to model a server with device ids. */
function fetchWithBootstrapDeviceId(deviceId: string): typeof fetch {
  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).pathname !== '/bootstrap') return fetch(input, init);
    return new Response(
      JSON.stringify({
        deviceId,
        platform: 'linux',
        version: '9.9.9',
        deviceName: 'peer-name',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}

let env: TempEnv | undefined;
let running: RunningServer | undefined;
const extraServers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  for (const server of extraServers.splice(0)) {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }
  await running?.close();
  running = undefined;
  env?.dispose();
  env = undefined;
});

async function boot(): Promise<{ server: RunningServer; host: string }> {
  env = createTempEnv();
  const server = await startServer({
    version: '9.9.9',
    dbFile: join(env.root, 'cli.db'),
    writeServerJson: false,
    remoteOverrides: {
      enabled: true,
      bindHost: '127.0.0.1',
      port: 0,
      publicUrl: 'http://192.168.1.20:4310',
      allowedOrigins: [],
      allowInsecureLan: true,
    },
  });
  running = server;
  if (server.remotePort === undefined) throw new Error('the remote listener did not open');
  const projectPath = join(env.root, 'project');
  mkdirSync(projectPath, { recursive: true });
  server.repos.providers.upsert({ id: 'prv_cli', kind: 'claude', label: 'CLI', config: {} });
  server.repos.projects.add({
    id: 'prj_cli',
    name: 'cli',
    path: projectPath,
    defaultBranch: 'main',
    createdAt: ISO,
  });
  server.repos.threads.create({
    id: 'thr_cli',
    projectId: 'prj_cli',
    parentThreadId: null,
    title: 'Remote thread',
    providerId: 'prv_cli',
    modelId: 'model-x',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'idle',
    worktreePath: projectPath,
    branch: null,
    baseBranch: null,
    createdAt: ISO,
    updatedAt: ISO,
  });
  return { server, host: `http://127.0.0.1:${server.remotePort}` };
}

async function mint(server: RunningServer): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${server.port}/pair/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${server.token}` },
  });
  expect(response.status).toBe(201);
  return PairCreateResultSchema.parse(await response.json()).code;
}

async function fakePeer(status: number, body: unknown): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  extraServers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no fake peer port');
  return `http://127.0.0.1:${address.port}`;
}

describe('tuffcode connect', () => {
  it('claims a code and lists the peer threads over the remote listener', async () => {
    const { server, host } = await boot();
    const listThreads = vi.spyOn(server.repos.threads, 'list');
    const store = memoryStore();
    const code = await mint(server);

    const result = await connectToPeer({
      host,
      code,
      deviceName: 'cli-test',
      credentials: store,
    });

    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(result.host).toBe(host);
    expect(result.deviceId).toBeUndefined();
    expect(result.note).toContain('predates device id support');
    expect(result.deviceName).toBe('cli-test');
    expect(result.expiresAt).not.toBeNull();
    expect(result.platform).toBe(process.platform);
    expect(result.version).toBe('9.9.9');
    expect(result.threads.map((thread) => thread.id)).toEqual(['thr_cli']);
    expect(store.values.get(host)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('passes the peer device id through from bootstrap', async () => {
    const { server, host } = await boot();
    const code = await mint(server);

    const result = await connectToPeer({
      host,
      code,
      deviceName: 'cli-test',
      credentials: memoryStore(),
      fetchImpl: fetchWithBootstrapDeviceId('dev_0123456789abcdef'),
    });

    expect(result.deviceId).toBe('dev_0123456789abcdef');
    expect(result.note).toBeUndefined();
    expect(result.deviceName).toBe('peer-name');
    expect(result.platform).toBe('linux');
    expect(result.threads.map((thread) => thread.id)).toEqual(['thr_cli']);
  });

  it('reuses the stored session without spending a second code', async () => {
    const { server, host } = await boot();
    const store = memoryStore();
    const code = await mint(server);
    await connectToPeer({ host, code, deviceName: 'cli-test', credentials: store });

    const reused = await connectToPeer({ host, credentials: store });

    expect(reused.threads.map((thread) => thread.id)).toEqual(['thr_cli']);
    expect(reused.deviceId).toBeUndefined();
    expect(reused.note).toContain('predates device id support');
    expect(reused.deviceName).toBe('cli-test');
  });

  it('rejects a wrong code with the peer message', async () => {
    const { host } = await boot();
    const failure = await connectToPeer({
      host,
      code: 'ZZZZZZZZ',
      credentials: memoryStore(),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ConnectError);
    expect(failure).toMatchObject({ kind: 'bad-code' });
    expect((failure as ConnectError).message).toContain('invalid-code');
  });

  it('names an unreachable host', async () => {
    const failure = await connectToPeer({
      host: 'http://127.0.0.1:1',
      code: 'ABCD2345',
      credentials: memoryStore(),
      timeoutMs: 2_000,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ConnectError);
    expect(failure).toMatchObject({ kind: 'unreachable' });
    expect((failure as ConnectError).message).toContain('cannot reach http://127.0.0.1:1');
  });

  it('passes through the peer transport refusal', async () => {
    const host = await fakePeer(400, {
      error: 'insecure-transport',
      message:
        'Pairing over plain HTTP on a network address would send the session cookie in the clear.',
    });
    const failure = await connectToPeer({
      host,
      code: 'ABCD2345',
      credentials: memoryStore(),
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: 'transport' });
    expect((failure as ConnectError).message).toContain('in the clear');
  });

  it('names a refused origin', async () => {
    const host = await fakePeer(403, { error: 'forbidden' });
    const failure = await connectToPeer({
      host,
      code: 'ABCD2345',
      credentials: memoryStore(),
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: 'origin' });
    expect((failure as ConnectError).message).toContain('403 forbidden');
  });
});

describe('tuffcode connect command', () => {
  it('prints one JSON document and exits zero', async () => {
    const { server, host } = await boot();
    const code = await mint(server);
    const io = captureIo();

    const exitCode = await runCli(
      ['connect', '--host', host, '--code', code, '--device-name', 'cli-test', '--json'],
      { io, credentials: memoryStore() },
    );

    expect(exitCode).toBe(0);
    expect(io.err).toBe('');
    const parsed = JSON.parse(io.out) as {
      host: string;
      deviceId?: string;
      deviceName: string;
      platform: string;
      port: number;
      expiresAt: string;
      note?: string;
      threads: { id: string }[];
    };
    expect(Object.keys(parsed).toSorted()).toEqual([
      'deviceName',
      'expiresAt',
      'host',
      'note',
      'platform',
      'port',
      'threads',
      'version',
    ]);
    expect(parsed.host).toBe(host);
    expect(parsed.deviceId).toBeUndefined();
    expect(parsed.note).toContain('predates device id support');
    expect(parsed.deviceName).toBe('cli-test');
    expect(parsed.platform).toBe(process.platform);
    expect(parsed.port).toBe(server.remotePort);
    expect(parsed.threads.map((thread) => thread.id)).toEqual(['thr_cli']);
  });

  it('exits 3 with the peer message on a wrong code', async () => {
    const { host } = await boot();
    const io = captureIo();
    const exitCode = await runCli(['connect', '--host', host, '--code', 'ZZZZZZZZ'], {
      io,
      credentials: memoryStore(),
    });
    expect(exitCode).toBe(3);
    expect(io.out).toBe('');
    expect(io.err).toContain('invalid-code');
  });

  it('warns with the plaintext credential path when no encrypted store is injected', async () => {
    env = createTempEnv();
    const previousUserProfile = process.env['USERPROFILE'];
    // The Windows fallback checks the profile ACL scope, and TEMP can be an 8.3 path
    // outside USERPROFILE. Pin the profile to the temp root so the check is stable.
    process.env['USERPROFILE'] = env.root;
    try {
      const io = captureIo();
      const exitCode = await runCli(
        ['connect', '--host', 'http://127.0.0.1:1', '--code', 'ABCD2345'],
        {
          io,
        },
      );
      expect(exitCode).toBe(2);
      expect(io.err).toContain('stored in plain text at');
      expect(io.err).toContain(remoteCredentialsPath());
    } finally {
      if (previousUserProfile === undefined) delete process.env['USERPROFILE'];
      else process.env['USERPROFILE'] = previousUserProfile;
    }
  });

  it('exits 1 on a usage error and prints the usage', async () => {
    const io = captureIo();
    const exitCode = await runCli(
      ['connect', '--host', 'http://127.0.0.1:4310', '--token', 'abc'],
      {
        io,
        credentials: memoryStore(),
      },
    );
    expect(exitCode).toBe(1);
    expect(io.err).toContain('never read from the command line');
    expect(io.err).toContain('tuffcode <command>');
  });
});
