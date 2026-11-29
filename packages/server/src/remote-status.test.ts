import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { RemoteStatus } from '@tuffcode/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { isRemoteEventAllowed, isRemoteMethodAllowed } from './remote-policy.js';
import { dispatch } from './rpc.js';
import { startServer, type RunningServer } from './server.js';
import { createTempEnv, type TempEnv } from './test-support.js';

/** A listening socket whose port another bind can collide with. */
interface Blocker {
  port: number;
  close(): Promise<void>;
}

async function blockPort(): Promise<Blocker> {
  const server = createServer();
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', resolve);
  await promise;
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () => {
      const { promise: closed, resolve: done } = Promise.withResolvers<void>();
      server.close(() => done());
      return closed;
    },
  };
}

/** A port that was just free; good enough for a bind attempt in a test. */
async function freePort(): Promise<number> {
  const blocker = await blockPort();
  await blocker.close();
  return blocker.port;
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    // Yield one macrotask so the server's async reconfigure can finish; no wall-clock wait.
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
  throw new Error('condition did not become true in time');
}

describe('remote.status', () => {
  let env: TempEnv | undefined;
  let running: RunningServer | undefined;
  const blockers: Blocker[] = [];

  afterEach(async () => {
    for (const blocker of blockers.splice(0)) await blocker.close();
    await running?.close();
    running = undefined;
    env?.dispose();
    env = undefined;
  });

  async function boot(port: number): Promise<RunningServer> {
    env = createTempEnv();
    running = await startServer({
      version: '1.2.3',
      dbFile: join(env.root, 'remote-status.db'),
      writeServerJson: false,
      remoteOverrides: {
        enabled: true,
        bindHost: '127.0.0.1',
        port,
        publicUrl: '',
        allowedOrigins: [],
        allowInsecureLan: false,
      },
    });
    return running;
  }

  it('keeps a failed bind as state the RPC still reports on a cold read', async () => {
    const blocker = await blockPort();
    blockers.push(blocker);
    const server = await boot(blocker.port);

    expect(server.remoteStatus.listening).toBeNull();
    expect(server.remoteStatus.lastError).toMatchObject({
      code: 'remote-bind-failed',
      host: '127.0.0.1',
      port: blocker.port,
    });

    // The reload case: no event history, only this read.
    const response = await dispatch(server.handlers, {
      id: 'status',
      method: 'remote.status',
      params: {},
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    if (response.ok) expect(response.result).toEqual(server.remoteStatus);
  });

  it('clears the failure and records the address after a later successful bind', async () => {
    const blocker = await blockPort();
    blockers.push(blocker);
    const server = await boot(blocker.port);
    expect(server.remoteStatus.lastError).not.toBeNull();

    await blocker.close();
    blockers.splice(blockers.indexOf(blocker), 1);
    const port = await freePort();
    // The live clear path: an open renderer sees this event, not only a later read.
    const statuses: RemoteStatus[] = [];
    const unsubscribe = server.bus.subscribe((event) => {
      if (event.type === 'remote.status') statuses.push(event.payload);
    });
    const saved = await dispatch(server.handlers, {
      id: 'save',
      method: 'settings.set',
      params: { patch: { remote: { ...server.remote, port } } },
    });
    expect(saved.ok, JSON.stringify(saved)).toBe(true);

    await waitUntil(() => server.remoteStatus.listening !== null);
    unsubscribe();
    expect(server.remoteStatus).toEqual({
      listening: { host: '127.0.0.1', port },
      lastError: null,
    });
    expect(statuses.at(-1)).toEqual({ listening: { host: '127.0.0.1', port }, lastError: null });
  });

  it('replaces the failure when a reconfigure fails again', async () => {
    const first = await blockPort();
    blockers.push(first);
    const server = await boot(first.port);
    expect(server.remoteStatus.lastError?.port).toBe(first.port);

    const second = await blockPort();
    blockers.push(second);
    const saved = await dispatch(server.handlers, {
      id: 'save-again',
      method: 'settings.set',
      params: { patch: { remote: { ...server.remote, port: second.port } } },
    });
    expect(saved.ok, JSON.stringify(saved)).toBe(true);

    await waitUntil(() => server.remoteStatus.lastError?.port === second.port);
    expect(server.remoteStatus.listening).toBeNull();
    expect(server.remoteStatus.lastError?.message).toContain(`127.0.0.1:${second.port}`);
  });

  it('denies remote.status to a paired phone and keeps it off both allowlists', async () => {
    const server = await boot(await freePort());

    expect(isRemoteMethodAllowed('remote.status')).toBe(false);
    expect(isRemoteEventAllowed('remote.status')).toBe(false);
    const response = await dispatch(
      server.handlers,
      { id: 'phone', method: 'remote.status', params: {} },
      { principal: 'remote', defaultPermissionMode: 'ask' },
    );
    expect(response).toEqual({
      id: 'phone',
      ok: false,
      error: { code: 'permission-denied', message: 'a paired device cannot call remote.status' },
    });
  });
});
