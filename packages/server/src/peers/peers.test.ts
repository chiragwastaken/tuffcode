import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PairCreateResultSchema,
  ServerEventSchema,
  methods,
  type PeerView,
  type ServerEvent,
} from '@tuffcode/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../rpc.js';
import { isRemoteMethodAllowed } from '../remote-policy.js';
import { startServer, type RunningServer } from '../server.js';
import { createTempEnv, silentLogger, type TempEnv } from '../test-support.js';
import { getThread } from '../threads.js';

const ISO = '2026-11-30T10:00:00.000Z';
const REMOTE_CONTEXT = { principal: 'remote', defaultPermissionMode: 'full-auto' } as const;

interface Lab {
  env: TempEnv;
  local: RunningServer;
  peer: RunningServer;
}

interface Response {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

let lab: Lab | undefined;

function seedPeer(peer: RunningServer, root: string): void {
  peer.repos.projects.add({
    id: 'prj_peer',
    name: 'peer',
    path: root,
    defaultBranch: 'main',
    createdAt: ISO,
  });
  peer.repos.providers.upsert({ id: 'prv_peer', kind: 'claude', label: 'Peer', config: {} });
  peer.repos.threads.create({
    id: 'thr_peer',
    projectId: 'prj_peer',
    parentThreadId: null,
    title: 'Peer thread',
    providerId: 'prv_peer',
    modelId: 'model-x',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'idle',
    worktreePath: root,
    branch: null,
    baseBranch: null,
    createdAt: ISO,
    updatedAt: ISO,
  });
}

interface LabOptions {
  /** Give the local server its own remote listener, so a peer cannot be the first. */
  localRemote?: boolean;
  /** Interface the peer's remote listener binds, to model a wildcard peer. */
  peerBindHost?: string;
}

/** Two real servers in one process: the local one pairs with the peer's listener. */
async function startLab(options: LabOptions = {}): Promise<Lab> {
  const env = createTempEnv();
  const local = await startServer({
    version: 'test-local',
    dbFile: join(env.root, 'local.db'),
    writeServerJson: false,
    logger: silentLogger(),
    ...(options.localRemote === true
      ? { remoteOverrides: { enabled: true, bindHost: '127.0.0.1', port: 0 } }
      : {}),
  });
  const peer = await startServer({
    version: 'test-peer',
    dbFile: join(env.root, 'peer.db'),
    writeServerJson: false,
    logger: silentLogger(),
    remoteOverrides: {
      enabled: true,
      bindHost: options.peerBindHost ?? '127.0.0.1',
      port: 0,
      publicUrl: 'http://192.168.1.20:4310',
    },
  });
  seedPeer(peer, join(env.root, 'peer-project'));
  return { env, local, peer };
}

function remoteUrl(server: RunningServer): string {
  if (server.remotePort === undefined) throw new Error('the peer remote listener is not open');
  return `http://127.0.0.1:${server.remotePort}`;
}

async function createCode(peer: RunningServer): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${peer.port}/pair/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${peer.token}` },
  });
  expect(response.status).toBe(201);
  return PairCreateResultSchema.parse(await response.json()).code;
}

async function addPeer(
  local: RunningServer,
  peer: RunningServer,
  label = 'Peer machine',
): Promise<PeerView> {
  const code = await createCode(peer);
  const response = await dispatch(local.handlers, {
    id: 'add-peer',
    method: 'peers.add',
    params: { url: remoteUrl(peer), code, label },
  });
  if (!response.ok) throw new Error(`peers.add failed: ${JSON.stringify(response.error)}`);
  return methods['peers.add'].result.parse(response.result);
}

async function call(
  local: RunningServer,
  id: string,
  method: 'peers.list' | 'peers.remove' | 'peers.threads' | 'app.health',
  params: unknown,
): Promise<Response> {
  return (await dispatch(local.handlers, { id, method, params })) as Response;
}

function nextPeerEvent(
  server: RunningServer,
  peerId: string,
  type?: ServerEvent['type'],
): Promise<ServerEvent> {
  const { promise, resolve, reject } = Promise.withResolvers<ServerEvent>();
  let unsubscribe: (() => void) | undefined;
  const timer = setTimeout(() => {
    unsubscribe?.();
    reject(new Error('the proxied event did not arrive'));
  }, 3_000);
  unsubscribe = server.bus.subscribe((event) => {
    if (event.peerId !== peerId) return;
    if (type !== undefined && event.type !== type) return;
    clearTimeout(timer);
    unsubscribe?.();
    resolve(event);
  });
  return promise;
}

afterEach(async () => {
  await lab?.local.close();
  await lab?.peer.close();
  lab?.env.dispose();
  lab = undefined;
});

describe('peer transport', () => {
  it('pairs with a second local server and lists its threads', async () => {
    lab = await startLab();
    const added = await addPeer(lab.local, lab.peer);
    expect(added.connected).toBe(true);
    expect(added.url).toBe(remoteUrl(lab.peer));
    // The device id the peer reported over the socket is the one its claim named.
    expect(added.deviceId).toBe(lab.peer.repos.remoteSessions.ensureDeviceId());
    expect(added.platform).toBe(process.platform);

    const listed = await call(lab.local, 'list', 'peers.list', {});
    expect(listed.ok).toBe(true);
    const peers = methods['peers.list'].result.parse(listed.result);
    expect(peers).toEqual([added]);

    const relayed = await call(lab.local, 'threads', 'peers.threads', { id: added.id });
    expect(relayed.ok).toBe(true);
    const threads = methods['peers.threads'].result.parse(relayed.result);
    expect(threads.map((thread) => thread.id)).toEqual(['thr_peer']);
    expect(threads[0]?.title).toBe('Peer thread');

    // The row keeps a reference, never the credential the claim issued.
    const row = lab.local.repos.peers.get(added.id);
    expect(row?.secretRef).toMatch(/^peer\.session\.peer_/);
    const stored = lab.local.db.prepare('SELECT * FROM peers').all();
    expect(JSON.stringify(stored)).not.toMatch(/[0-9a-f]{64}/);
  });

  it('leaves no row when the pairing code is wrong', async () => {
    lab = await startLab();
    const real = await createCode(lab.peer);
    const wrong = real === 'AAAAAAAA' ? 'BBBBBBBB' : 'AAAAAAAA';
    const response = await dispatch(lab.local.handlers, {
      id: 'add-wrong',
      method: 'peers.add',
      params: { url: remoteUrl(lab.peer), code: wrong },
    });
    expect(response.ok).toBe(false);
    if (!response.ok) expect(response.error.code).toBe('unauthorized');
    expect(lab.local.repos.peers.list()).toHaveLength(0);
    const listed = await call(lab.local, 'list-after', 'peers.list', {});
    expect(listed.ok).toBe(true);
    expect(methods['peers.list'].result.parse(listed.result)).toEqual([]);
  });

  it('tags a proxied event with the peer id without changing its shape', async () => {
    lab = await startLab();
    const added = await addPeer(lab.local, lab.peer);
    const waiting = nextPeerEvent(lab.local, added.id);
    const thread = getThread(lab.peer.repos, 'thr_peer');
    lab.peer.bus.emit({ kind: 'event', type: 'thread.updated', payload: thread });

    const event = await waiting;
    expect(event.type).toBe('thread.updated');
    expect(event.peerId).toBe(added.id);
    // The tag is additive: the same frame parses without it, and the payload is the
    // peer's thread, not a wrapper.
    const { peerId, ...untagged } = event;
    expect(peerId).toBe(added.id);
    expect(ServerEventSchema.safeParse(untagged).success).toBe(true);
    expect(ServerEventSchema.parse(untagged)).toEqual(untagged);
    if (untagged.type === 'thread.updated') expect(untagged.payload.id).toBe('thr_peer');
  });

  it('does not let a peer settings.updated move the local listener to a wildcard bind', async () => {
    lab = await startLab({ localRemote: true, peerBindHost: '0.0.0.0' });
    const added = await addPeer(lab.local, lab.peer);
    // Port 0 is an OS-assigned bind, not a valid persisted setting. Record the real
    // port on the peer's effective settings so the frame it sends is a valid
    // settings.updated and its own subscriber still sees no change.
    if (lab.peer.remotePort === undefined) throw new Error('the peer listener is not open');
    lab.peer.remote.port = lab.peer.remotePort;
    const beforeRemote = { ...lab.local.remote };
    const beforePort = lab.local.remotePort;
    const seen: ServerEvent[] = [];
    const unsubscribe = lab.local.bus.subscribe((event) => {
      if (event.peerId === added.id) seen.push(event);
    });
    // The peer's own effective settings, so its subscriber sees no change while the
    // local server would otherwise adopt the wildcard bind.
    const payload = { ...lab.peer.repos.settings.get(), remote: { ...lab.peer.remote } };
    const barrier = nextPeerEvent(lab.local, added.id, 'todo.updated');
    lab.peer.bus.emit({ kind: 'event', type: 'settings.updated', payload });
    lab.peer.bus.emit({
      kind: 'event',
      type: 'todo.updated',
      payload: { threadId: 'thr_peer', phases: [] },
    });
    await barrier;
    unsubscribe();

    expect(seen.some((event) => event.type === 'settings.updated')).toBe(false);
    expect(lab.local.remote).toEqual(beforeRemote);
    expect(lab.local.remotePort).toBe(beforePort);
    expect(lab.local.httpServer.listening).toBe(true);
  });

  it('proxies only allowlisted event types, so an unknown one cannot leak', async () => {
    lab = await startLab();
    lab.local.repos.providers.upsert({
      id: 'prv_local',
      kind: 'claude',
      label: 'Local',
      config: {},
    });
    const added = await addPeer(lab.local, lab.peer);
    if (lab.peer.remotePort === undefined) throw new Error('the peer listener is not open');
    // A valid settings frame that matches the peer's own effective settings, so the
    // peer does not reconfigure while the frame still reaches the local link.
    lab.peer.remote.port = lab.peer.remotePort;
    const settings = {
      ...lab.peer.repos.settings.get(),
      remote: { ...lab.peer.remote },
    };
    const thread = getThread(lab.peer.repos, 'thr_peer');
    const seen: ServerEvent[] = [];
    const unsubscribe = lab.local.bus.subscribe((event) => {
      if (event.peerId === added.id) seen.push(event);
    });
    const barrier = nextPeerEvent(lab.local, added.id, 'thread.updated');
    lab.peer.bus.emit({ kind: 'event', type: 'settings.updated', payload: settings });
    lab.peer.bus.emit({ kind: 'event', type: 'server.warning', payload: { message: 'peer' } });
    lab.peer.bus.emit({ kind: 'event', type: 'providers.updated', payload: [] });
    // commands.updated is in neither the allowlist nor the old denylist, so it proves
    // the filter fails closed instead of relying on three remembered entries.
    lab.peer.bus.emit({ kind: 'event', type: 'commands.updated', payload: {} });
    lab.peer.bus.emit({ kind: 'event', type: 'thread.updated', payload: thread });
    await barrier;
    unsubscribe();

    const notProxied = [
      'settings.updated',
      'server.warning',
      'providers.updated',
      'commands.updated',
    ];
    expect(seen.some((event) => notProxied.includes(event.type))).toBe(false);
    expect(seen.some((event) => event.type === 'thread.updated')).toBe(true);
    expect(lab.local.repos.providers.list().map((provider) => provider.id)).toEqual(['prv_local']);
  });

  it('does not let a tagged settings.updated move the local listener to an address this host does not own', async () => {
    lab = await startLab({ localRemote: true });
    const added = await addPeer(lab.local, lab.peer);
    const beforeRemote = { ...lab.local.remote };
    const beforePort = lab.local.remotePort;
    const payload = {
      ...lab.local.repos.settings.get(),
      remote: { ...lab.local.remote, bindHost: '203.0.113.9', port: 45998 },
    };
    // The exact shape the proxy emits for a peer frame. The listener subscriber must
    // ignore it before reconfigureRemote can assign the unreachable address.
    lab.local.bus.emit({ kind: 'event', type: 'settings.updated', peerId: added.id, payload });
    expect(lab.local.remote).toEqual(beforeRemote);
    expect(lab.local.remotePort).toBe(beforePort);
  });

  it('does not record a peer server.warning in the local diagnostics log', async () => {
    lab = await startLab();
    const added = await addPeer(lab.local, lab.peer);
    const marker = 'peer warning must not reach local diagnostics';
    const barrier = nextPeerEvent(lab.local, added.id, 'todo.updated');
    lab.peer.bus.emit({ kind: 'event', type: 'server.warning', payload: { message: marker } });
    lab.peer.bus.emit({
      kind: 'event',
      type: 'todo.updated',
      payload: { threadId: 'thr_peer', phases: [] },
    });
    await barrier;

    const exported = await dispatch(lab.local.handlers, {
      id: 'diagnostics',
      method: 'diagnostics.export',
      params: {},
    });
    if (!exported.ok) throw new Error('diagnostics.export failed');
    const { path } = methods['diagnostics.export'].result.parse(exported.result);
    const snapshot = JSON.parse(readFileSync(path, 'utf8')) as { warnings: string[] };
    expect(snapshot.warnings).not.toContain(marker);
  });

  it('drops a frame that already carries a peerId instead of re-tagging it', async () => {
    lab = await startLab();
    const added = await addPeer(lab.local, lab.peer);
    const thread = getThread(lab.peer.repos, 'thr_peer');
    const seen: ServerEvent[] = [];
    const unsubscribe = lab.local.bus.subscribe((event) => {
      if (event.peerId !== undefined) seen.push(event);
    });
    const barrier = nextPeerEvent(lab.local, added.id, 'todo.updated');
    lab.peer.bus.emit({
      kind: 'event',
      type: 'thread.updated',
      peerId: 'peer_foreign',
      payload: thread,
    });
    lab.peer.bus.emit({
      kind: 'event',
      type: 'todo.updated',
      payload: { threadId: 'thr_peer', phases: [] },
    });
    await barrier;
    unsubscribe();

    expect(seen.some((event) => event.type === 'thread.updated')).toBe(false);
    // The barrier still arrived, so the link is healthy and the tagged frame was
    // dropped rather than never delivered.
    expect(seen.some((event) => event.type === 'todo.updated')).toBe(true);
  });

  it('reports a dropped peer disconnected without breaking a concurrent local RPC', async () => {
    lab = await startLab();
    const added = await addPeer(lab.local, lab.peer);
    await lab.peer.close();

    await vi.waitFor(
      async () => {
        const listed = await call(lab!.local, 'poll', 'peers.list', {});
        expect(listed.ok).toBe(true);
        const peers = methods['peers.list'].result.parse(listed.result);
        expect(peers[0]?.connected).toBe(false);
      },
      { timeout: 5_000 },
    );

    const [threads, health] = await Promise.all([
      call(lab.local, 'threads-dropped', 'peers.threads', { id: added.id }),
      call(lab.local, 'health-during-drop', 'app.health', {}),
    ]);
    expect(health.ok).toBe(true);
    expect(threads.ok).toBe(false);
    if (!threads.ok) expect(threads.error?.code).toBe('provider-unavailable');
    expect(lab.local.httpServer.listening).toBe(true);
  });

  it('refuses every peer method to a remote principal', async () => {
    lab = await startLab();
    const cases: Array<[string, unknown]> = [
      ['peers.add', { url: 'http://127.0.0.1:1', code: 'AAAAAAAA' }],
      ['peers.list', {}],
      ['peers.remove', { id: 'peer_x' }],
      ['peers.threads', { id: 'peer_x' }],
    ];
    for (const [method, params] of cases) {
      expect(isRemoteMethodAllowed(method)).toBe(false);
      const response = await dispatch(
        lab.local.handlers,
        { id: `remote-${method}`, method, params },
        REMOTE_CONTEXT,
      );
      expect(response.ok, method).toBe(false);
      if (!response.ok) expect(response.error.code, method).toBe('permission-denied');
    }
  });
});
