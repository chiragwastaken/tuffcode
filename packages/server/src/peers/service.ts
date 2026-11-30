import { hostname } from 'node:os';
import type { IncomingMessage } from 'node:http';
import {
  PairClaimResultSchema,
  REMOTE_SESSION_COOKIE,
  ServerEventSchema,
  ServerResponseSchema,
  ThreadSchema,
  type PeerView,
  type ServerEvent,
  type Thread,
} from '@tuffcode/contracts';
import { newId, type Logger } from '@tuffcode/shared';
import { WebSocket, type RawData } from 'ws';
import { z } from 'zod';
import type { PeerRecord, Repos } from '../db/repos/index.js';
import { RpcError } from '../errors.js';
import type { EventBus } from '../events.js';
import type { Secrets } from '../secrets/bridge.js';

const CLAIM_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const PEER_SECRET_PREFIX = 'peer.session.';

/**
 * Event types a peer may drive here. This is an allowlist on purpose: a denylist
 * fails open, and a new event type upstream would be proxied before anyone noticed
 * it drives local state. A type is added only when a peer-scoped surface renders it.
 *
 * Included: a thread view's rows and transcript, turn lifecycle, its context meter,
 * todo list and subagent activity. Everything else stays local, including every
 * catalog, settings, warnings, terminals, approvals and provider login.
 */
const PROXIED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'thread.updated',
  'thread.event',
  'context.updated',
  'todo.updated',
  'subagent.started',
  'subagent.event',
  'subagent.finished',
  'subagent.telemetry',
  'subagent.message',
  'subagent.question',
  'subagent.answered',
]);

/** The slice of the peer's `app.health` this server uses to confirm identity. */
const PeerHealthSchema = z.object({
  deviceId: z.string().optional(),
  platform: z.string().optional(),
});

interface PeerSecrets {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

interface PeerTarget {
  id: string;
  label: string;
  baseUrl: string;
  deviceId: string;
  secretRef: string;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface PeerConnection {
  target: PeerTarget;
  socket?: WebSocket;
  status: 'connecting' | 'connected' | 'disconnected';
  /** True once the peer answered `app.health` with the expected device id. */
  verified: boolean;
  connecting: boolean;
  autoReconnect: boolean;
  backoffMs: number;
  timer?: NodeJS.Timeout;
  observedPlatform?: string;
  pending: Map<string, PendingRequest>;
}

export interface PeersService {
  add(input: { url: string; code: string; label?: string }): Promise<PeerView>;
  list(): PeerView[];
  remove(id: string): Promise<void>;
  threads(id: string): Promise<Thread[]>;
  /** Opens every persisted link and retries with backoff until disposed. */
  start(): void;
  dispose(): void;
}

export interface PeersDeps {
  repos: Repos;
  bus: EventBus;
  secrets: Secrets;
  logger?: Logger;
  /** Name this machine reports to the peer when it claims a code. */
  deviceName?: string;
}

/**
 * The OS secret store when Electron provides one, and an in-memory map otherwise.
 * The memory fallback never touches disk, so a server started without safeStorage can
 * pair for the life of the process and reports the link disconnected after a restart
 * instead of falling back to a plaintext credential.
 */
function createPeerSecrets(bridge: Secrets): PeerSecrets {
  const memory = new Map<string, string>();
  return {
    get: async (key) => {
      if (bridge.available) {
        try {
          const value = await bridge.get(key);
          if (value !== null && value.length > 0) return value;
        } catch {
          // Fall through to the in-process value.
        }
      }
      const value = memory.get(key);
      return value === undefined || value.length === 0 ? null : value;
    },
    set: async (key, value) => {
      if (bridge.available) {
        try {
          // The bridge has no delete; an empty value reads back as missing and
          // replaces the stored credential on remove.
          await bridge.set(key, value);
          return;
        } catch {
          // Fall through to the in-process value.
        }
      }
      memory.set(key, value);
    },
  };
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function normalizeBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new RpcError('bad-request', 'peer URL is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RpcError('bad-request', 'peer URL must be http or https');
  }
  if (parsed.pathname !== '/' || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new RpcError('bad-request', 'peer URL must be an origin, without a path or query');
  }
  return parsed.origin;
}

function socketUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  parsed.pathname = '/ws';
  return parsed.toString();
}

function sessionTokenOf(header: string | null): string | undefined {
  if (header === null) return undefined;
  const match = new RegExp(`${REMOTE_SESSION_COOKIE}=([0-9a-f]{64})`).exec(header);
  return match?.[1];
}

async function peerErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null) return undefined;
    const record = body as Record<string, unknown>;
    const message = record['message'];
    if (typeof message === 'string' && message.length > 0) return message.slice(0, 300);
    const error = record['error'];
    return typeof error === 'string' ? `the peer answered ${error}` : undefined;
  } catch {
    return undefined;
  }
}

interface ClaimedPeer {
  token: string;
  deviceId: string;
}

/** Claims a pairing code on the peer and keeps the session token in memory only. */
async function claimPeer(baseUrl: string, code: string, deviceName: string): Promise<ClaimedPeer> {
  let response: Response;
  try {
    response = await fetch(new URL('/pair/claim', baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName }),
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
    });
  } catch {
    throw new RpcError('provider-unavailable', `could not reach the peer at ${baseUrl}`);
  }
  if (!response.ok) {
    const detail = await peerErrorDetail(response);
    const failure =
      response.status === 401
        ? 'unauthorized'
        : response.status === 403
          ? 'permission-denied'
          : response.status === 400
            ? 'bad-request'
            : 'provider-unavailable';
    throw new RpcError(
      failure,
      detail ?? `the peer refused the pairing request (${response.status})`,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new RpcError('provider-unavailable', 'the peer returned an invalid pairing response');
  }
  const parsed = PairClaimResultSchema.safeParse(body);
  if (!parsed.success) {
    throw new RpcError('provider-unavailable', 'the peer returned an invalid pairing response');
  }
  const token = sessionTokenOf(response.headers.get('set-cookie'));
  const deviceId = parsed.data.deviceId;
  if (token === undefined) {
    throw new RpcError('provider-unavailable', 'the peer did not issue a session');
  }
  if (typeof deviceId !== 'string' || deviceId.length === 0) {
    throw new RpcError('provider-unavailable', 'the peer did not report a device id');
  }
  return { token, deviceId };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

function shouldRetry(error: unknown): boolean {
  return error instanceof RpcError && error.code === 'provider-unavailable';
}

function defaultDeviceName(): string {
  const name = hostname().trim();
  return name.length > 0 ? name.slice(0, 120) : 'Tuffcode';
}

function peerSecretRef(id: string): string {
  return `${PEER_SECRET_PREFIX}${id}`;
}

function targetOf(row: PeerRecord): PeerTarget {
  return {
    id: row.id,
    label: row.label,
    baseUrl: row.baseUrl,
    deviceId: row.deviceId,
    secretRef: row.secretRef,
  };
}

function waitOpen(socket: WebSocket): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onOpen = (): void => {
    cleanup();
    resolve();
  };
  const onError = (): void => {
    cleanup();
    reject(new RpcError('provider-unavailable', 'could not reach the peer'));
  };
  const onUnexpected = (_request: unknown, response: IncomingMessage): void => {
    cleanup();
    const status = response.statusCode ?? 0;
    response.resume();
    socket.terminate();
    reject(
      new RpcError(
        status === 401 || status === 403 ? 'unauthorized' : 'provider-unavailable',
        `the peer refused the connection (${status})`,
      ),
    );
  };
  const onClose = (): void => {
    cleanup();
    reject(new RpcError('provider-unavailable', 'the peer closed the connection'));
  };
  function cleanup(): void {
    socket.off('open', onOpen);
    socket.off('error', onError);
    socket.off('unexpected-response', onUnexpected);
    socket.off('close', onClose);
  }
  socket.once('open', onOpen);
  socket.once('error', onError);
  socket.once('unexpected-response', onUnexpected);
  socket.once('close', onClose);
  return promise;
}

/**
 * Outbound links to other Tuffcode servers. Each link holds one socket opened with the
 * session cookie claimed from the peer, so the peer sees this server as a paired
 * device and its default-deny allowlist applies to every request. A dropped link is
 * reported as `connected: false` and retried with backoff; it never blocks a local
 * RPC, because every peer call is isolated in its own promise.
 */
export function createPeersService(deps: PeersDeps): PeersService {
  const { repos, bus, logger } = deps;
  const secrets = createPeerSecrets(deps.secrets);
  const deviceName = deps.deviceName ?? defaultDeviceName();
  const connections = new Map<string, PeerConnection>();
  let disposed = false;

  function viewOf(row: PeerRecord, connection: PeerConnection | undefined): PeerView {
    return {
      id: row.id,
      label: row.label,
      url: row.baseUrl,
      deviceId: row.deviceId,
      platform: row.platform,
      connected: connection?.status === 'connected',
    };
  }

  function rejectPending(connection: PeerConnection, error: Error): void {
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    connection.pending.clear();
  }

  function closeSocket(connection: PeerConnection): void {
    const socket = connection.socket;
    // Clearing first makes the socket's close handler a no-op, so a deliberate close
    // never schedules a reconnect and never re-reports a state the caller owns.
    connection.socket = undefined;
    connection.verified = false;
    rejectPending(
      connection,
      new RpcError('provider-unavailable', `peer ${connection.target.label} is disconnected`),
    );
    socket?.terminate();
  }

  function schedule(connection: PeerConnection): void {
    if (disposed || !connection.autoReconnect || connection.timer !== undefined) return;
    if (repos.peers.get(connection.target.id) === undefined) return;
    const delay = connection.backoffMs;
    connection.backoffMs = Math.min(connection.backoffMs * 2, RECONNECT_MAX_MS);
    const timer = setTimeout(() => {
      connection.timer = undefined;
      void connect(connection).catch((error: unknown) => {
        if (shouldRetry(error)) schedule(connection);
      });
    }, delay);
    timer.unref?.();
    connection.timer = timer;
  }

  function handleFrame(connection: PeerConnection, data: RawData): void {
    let value: unknown;
    try {
      value = JSON.parse(rawToString(data));
    } catch {
      return;
    }
    if (
      typeof value === 'object' &&
      value !== null &&
      (value as Record<string, unknown>)['kind'] === 'event'
    ) {
      if (!connection.verified) return;
      const parsed = ServerEventSchema.safeParse(value);
      if (!parsed.success) return;
      // A frame that already carries a peer id came from another link. Re-tagging it
      // would bounce it between two paired servers without bound, so drop it.
      if (parsed.data.peerId !== undefined) return;
      if (!PROXIED_EVENT_TYPES.has(parsed.data.type)) return;
      // A peer event is tagged additively; the local bus and every existing reader
      // see the same payload shape as a local event.
      const tagged: ServerEvent = { ...parsed.data, peerId: connection.target.id };
      bus.emit(tagged);
      return;
    }
    const response = ServerResponseSchema.safeParse(value);
    if (!response.success) return;
    const pending = connection.pending.get(response.data.id);
    if (pending === undefined) return;
    connection.pending.delete(response.data.id);
    clearTimeout(pending.timer);
    if (response.data.ok) pending.resolve(response.data.result);
    else pending.reject(new RpcError(response.data.error.code, response.data.error.message));
  }

  function attach(connection: PeerConnection, socket: WebSocket): void {
    socket.on('message', (data) => {
      handleFrame(connection, data);
    });
    socket.on('close', () => {
      if (connection.socket !== socket) return;
      connection.socket = undefined;
      connection.verified = false;
      connection.status = 'disconnected';
      rejectPending(
        connection,
        new RpcError('provider-unavailable', `peer ${connection.target.label} is disconnected`),
      );
      if (!connection.connecting) schedule(connection);
    });
    socket.on('error', () => {
      // A close event follows and owns the state change and the retry.
    });
  }

  function request(connection: PeerConnection, method: string, params: unknown): Promise<unknown> {
    const socket = connection.socket;
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new RpcError('provider-unavailable', `peer ${connection.target.label} is disconnected`),
      );
    }
    const id = newId('prq');
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      connection.pending.delete(id);
      reject(
        new RpcError('provider-unavailable', `peer ${connection.target.label} did not answer`),
      );
    }, REQUEST_TIMEOUT_MS);
    timer.unref();
    connection.pending.set(id, { resolve, reject, timer });
    try {
      socket.send(JSON.stringify({ id, method, params }));
    } catch {
      connection.pending.delete(id);
      clearTimeout(timer);
      reject(
        new RpcError('provider-unavailable', `peer ${connection.target.label} is disconnected`),
      );
    }
    return promise;
  }

  /**
   * Opens and verifies one link. The claim's device id is compared with the one the
   * peer reports over the socket, so a wrong address or a swapped server is refused
   * before anything is persisted.
   */
  async function connect(connection: PeerConnection, tokenOverride?: string): Promise<void> {
    if (disposed || connection.connecting || connection.socket !== undefined) return;
    connection.connecting = true;
    connection.status = 'connecting';
    try {
      const token = tokenOverride ?? (await secrets.get(connection.target.secretRef));
      if (token === null || token.length === 0) {
        connection.status = 'disconnected';
        return;
      }
      const socket = new WebSocket(socketUrl(connection.target.baseUrl), {
        headers: { cookie: `${REMOTE_SESSION_COOKIE}=${token}` },
      });
      connection.socket = socket;
      attach(connection, socket);
      await waitOpen(socket);
      const health = PeerHealthSchema.parse(await request(connection, 'app.health', {}));
      if (health.deviceId === undefined || health.deviceId !== connection.target.deviceId) {
        throw new RpcError(
          'conflict',
          `peer ${connection.target.label} did not confirm its device id`,
        );
      }
      connection.observedPlatform = health.platform;
      connection.verified = true;
      connection.status = 'connected';
      connection.backoffMs = RECONNECT_BASE_MS;
    } catch (error) {
      connection.status = 'disconnected';
      closeSocket(connection);
      throw error;
    } finally {
      connection.connecting = false;
    }
  }

  async function add(input: { url: string; code: string; label?: string }): Promise<PeerView> {
    const baseUrl = normalizeBaseUrl(input.url);
    const claimed = await claimPeer(baseUrl, input.code, deviceName);
    const existing = repos.peers.byDeviceId(claimed.deviceId) ?? repos.peers.byBaseUrl(baseUrl);
    const id = existing?.id ?? newId('peer');
    const label = input.label ?? existing?.label ?? new URL(baseUrl).hostname;
    const secretRef = existing?.secretRef ?? peerSecretRef(id);
    const provisional: PeerConnection = {
      target: {
        id,
        label,
        baseUrl,
        deviceId: claimed.deviceId,
        secretRef,
      },
      status: 'connecting',
      verified: false,
      connecting: false,
      autoReconnect: false,
      backoffMs: RECONNECT_BASE_MS,
      pending: new Map(),
    };
    await connect(provisional, claimed.token);
    if (provisional.status !== 'connected') {
      closeSocket(provisional);
      throw new RpcError('provider-unavailable', 'the peer connection did not open');
    }
    const platform = provisional.observedPlatform ?? existing?.platform ?? 'unknown';
    await secrets.set(secretRef, claimed.token);
    let row: PeerRecord;
    try {
      row =
        existing === undefined
          ? repos.peers.create({
              id,
              label,
              baseUrl,
              deviceId: claimed.deviceId,
              platform,
              secretRef,
              createdAt: new Date().toISOString(),
            })
          : repos.peers.update(existing.id, {
              label,
              baseUrl,
              deviceId: claimed.deviceId,
              platform,
              secretRef,
            });
    } catch (error) {
      closeSocket(provisional);
      await secrets.set(secretRef, '');
      if (isUniqueViolation(error)) {
        throw new RpcError('conflict', 'another peer already uses that address or device id');
      }
      throw error;
    }
    provisional.target = targetOf(row);
    provisional.autoReconnect = true;
    const previous = connections.get(id);
    if (previous !== undefined) {
      previous.autoReconnect = false;
      clearTimeout(previous.timer);
      closeSocket(previous);
    }
    connections.set(id, provisional);
    // The socket can close while the row is being written; report it and retry rather
    // than keeping a connection object that will never open again.
    if (provisional.status !== 'connected') schedule(provisional);
    logger?.info('paired with a peer', { peerId: id, platform });
    return viewOf(row, provisional);
  }

  function list(): PeerView[] {
    return repos.peers.list().map((row) => viewOf(row, connections.get(row.id)));
  }

  async function remove(id: string): Promise<void> {
    const row = repos.peers.get(id);
    if (row === undefined) throw new RpcError('not-found', 'peer not found');
    const connection = connections.get(id);
    if (connection !== undefined) {
      connection.autoReconnect = false;
      clearTimeout(connection.timer);
      closeSocket(connection);
      connections.delete(id);
    }
    repos.peers.remove(id);
    // Clear the stored credential; the bridge reads an empty value as missing.
    await secrets.set(row.secretRef, '');
  }

  async function threads(id: string): Promise<Thread[]> {
    const row = repos.peers.get(id);
    if (row === undefined) throw new RpcError('not-found', 'peer not found');
    const connection = connections.get(id);
    if (connection === undefined || connection.status !== 'connected') {
      throw new RpcError('provider-unavailable', `peer ${row.label} is disconnected`);
    }
    const parsed = ThreadSchema.array().safeParse(await request(connection, 'threads.list', {}));
    if (!parsed.success) {
      throw new RpcError('internal', 'the peer returned an invalid thread list');
    }
    return parsed.data;
  }

  function start(): void {
    if (disposed) return;
    for (const row of repos.peers.list()) {
      if (connections.has(row.id)) continue;
      const connection: PeerConnection = {
        target: targetOf(row),
        status: 'disconnected',
        verified: false,
        connecting: false,
        autoReconnect: true,
        backoffMs: RECONNECT_BASE_MS,
        pending: new Map(),
      };
      connections.set(row.id, connection);
      void connect(connection).catch((error: unknown) => {
        if (shouldRetry(error)) schedule(connection);
      });
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const connection of connections.values()) {
      connection.autoReconnect = false;
      clearTimeout(connection.timer);
      closeSocket(connection);
    }
    connections.clear();
  }

  return { add, list, remove, threads, start, dispose };
}
