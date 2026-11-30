import { hostname } from 'node:os';
import {
  PairClaimResultSchema,
  REMOTE_SESSION_COOKIE,
  ThreadSchema,
  type Thread,
} from '@tuffcode/contracts';
import { newId, type RemoteCredentialStore } from '@tuffcode/shared';
import { WebSocket, type RawData } from 'ws';

/** Why a connect attempt stopped. Each kind maps to one CLI exit code. */
export type ConnectFailure =
  | 'unreachable'
  | 'refused'
  | 'bad-code'
  | 'transport'
  | 'origin'
  | 'protocol';

export class ConnectError extends Error {
  readonly kind: ConnectFailure;

  constructor(kind: ConnectFailure, message: string) {
    super(message);
    this.name = 'ConnectError';
    this.kind = kind;
  }
}

export interface ConnectResult {
  /** Normalized peer origin, for example `http://192.168.1.20:4310`. */
  readonly host: string;
  /**
   * Stable id of the peer machine, from its `/bootstrap`. Omitted when the peer is
   * older than the device id field, because a session id would change on every pair.
   */
  readonly deviceId?: string;
  /** This device as the peer recorded it. */
  readonly deviceName: string;
  /** The peer's `process.platform`, from its `/bootstrap`. */
  readonly platform: string | null;
  readonly version: string | null;
  /** The peer's remote listener port, from its `/bootstrap`. */
  readonly port: number | null;
  readonly expiresAt: string | null;
  /** Present when the peer does not report a device id, so the omission is explained. */
  readonly note?: string;
  readonly threads: readonly Thread[];
}

/** The peer does not carry the device id field yet, so callers must not invent one. */
const OLDER_PEER_NOTE =
  'the peer does not report a device id; it predates device id support, so deviceId is omitted';

export interface ConnectOptions {
  readonly host: string;
  /** One time pairing code. Without it the stored session for the host is reused. */
  readonly code?: string | undefined;
  readonly deviceName?: string | undefined;
  readonly credentials: RemoteCredentialStore;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /** Called when the credential cannot be persisted, so the CLI can warn without failing. */
  readonly onWarning?: ((message: string) => void) | undefined;
  /** Injected for tests; defaults to `os.hostname()`. */
  readonly defaultDeviceName?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error && cause.message.length > 0)
    return `${error.message}: ${cause.message}`;
  return error.message;
}

function deviceNameOf(options: ConnectOptions): string {
  const candidate = options.deviceName ?? options.defaultDeviceName ?? hostname();
  const name = candidate.trim().slice(0, 120);
  return name.length === 0 ? 'tuffcode-cli' : name;
}

function tokenFromCookies(cookies: readonly string[]): string | undefined {
  for (const cookie of cookies) {
    for (const part of cookie.split(';')) {
      const separator = part.indexOf('=');
      if (separator === -1) continue;
      if (part.slice(0, separator).trim() !== REMOTE_SESSION_COOKIE) continue;
      const value = part.slice(separator + 1).trim();
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function claimFailure(status: number, body: unknown, host: string): ConnectError {
  const code =
    typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
      ? body.error
      : undefined;
  const message =
    typeof body === 'object' &&
    body !== null &&
    'message' in body &&
    typeof body.message === 'string'
      ? body.message
      : undefined;
  if (status === 401 || code === 'invalid-code') {
    return new ConnectError(
      'bad-code',
      `the peer refused the pairing code: ${message ?? code ?? 'invalid-code'}`,
    );
  }
  if (code === 'insecure-transport') {
    return new ConnectError(
      'transport',
      message ??
        'the peer refuses a session cookie over plain HTTP on a network address. Use its HTTPS address, or turn on the plain HTTP option in its Remote access settings.',
    );
  }
  if (status === 403) {
    return new ConnectError(
      'origin',
      `the peer refused this client with 403 forbidden. Its Host or Origin policy does not allow ${host}.`,
    );
  }
  if (status === 429) {
    return new ConnectError(
      'refused',
      'the peer is rate limiting pairing attempts. Wait a minute.',
    );
  }
  const detail = [code, message].filter((part) => part !== undefined && part.length > 0).join(': ');
  return new ConnectError(
    'refused',
    `the peer answered ${status}${detail.length > 0 ? ` (${detail})` : ''}`,
  );
}

interface Bootstrap {
  platform: string | null;
  version: string | null;
  port: number | null;
  deviceName: string | null;
  deviceId: string | null;
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseBootstrap(body: unknown): Bootstrap {
  const empty: Bootstrap = {
    platform: null,
    version: null,
    port: null,
    deviceName: null,
    deviceId: null,
  };
  if (typeof body !== 'object' || body === null) return empty;
  return {
    platform: 'platform' in body ? textOf(body.platform) : null,
    version: 'version' in body ? textOf(body.version) : null,
    port:
      'port' in body && typeof body.port === 'number' && Number.isInteger(body.port)
        ? body.port
        : null,
    deviceName: 'deviceName' in body ? textOf(body.deviceName) : null,
    deviceId: 'deviceId' in body ? textOf(body.deviceId) : null,
  };
}

async function readBootstrap(
  host: string,
  token: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Bootstrap> {
  try {
    const response = await fetchImpl(`${host}/bootstrap`, {
      headers: { cookie: `${REMOTE_SESSION_COOKIE}=${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return parseBootstrap(undefined);
    return parseBootstrap(await readJson(response));
  } catch {
    // The socket call below reports a dead host with a better message.
    return parseBootstrap(undefined);
  }
}

async function claimCode(
  options: ConnectOptions,
  code: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ token: string; deviceName: string; expiresAt: string }> {
  const name = deviceNameOf(options);
  let response: Response;
  try {
    response = await fetchImpl(`${options.host}/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: name }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ConnectError('unreachable', `cannot reach ${options.host}: ${reasonOf(error)}`);
  }
  const body = await readJson(response);
  if (!response.ok) throw claimFailure(response.status, body, options.host);
  const token = tokenFromCookies(response.headers.getSetCookie());
  if (token === undefined) {
    throw new ConnectError(
      'protocol',
      'the peer accepted the code but returned no session cookie, so the connection cannot be authenticated',
    );
  }
  const parsed = PairClaimResultSchema.safeParse(body);
  if (!parsed.success) {
    throw new ConnectError(
      'protocol',
      'the peer returned a claim response this client does not understand',
    );
  }
  return {
    token,
    deviceName: parsed.data.session.deviceName,
    expiresAt: parsed.data.session.expiresAt,
  };
}

function openSocket(url: string, token: string, timeoutMs: number): Promise<WebSocket> {
  const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
  const socket = new WebSocket(url, { headers: { cookie: `${REMOTE_SESSION_COOKIE}=${token}` } });
  const timer = setTimeout(() => {
    socket.terminate();
    reject(
      new ConnectError(
        'unreachable',
        `the peer did not accept a socket at ${url} within ${timeoutMs}ms`,
      ),
    );
  }, timeoutMs);
  timer.unref();
  const settle = (): void => {
    clearTimeout(timer);
    socket.off('open', onOpen);
    socket.off('error', onError);
    socket.off('unexpected-response', onUnexpected);
  };
  function onOpen(): void {
    settle();
    resolve(socket);
  }
  function onError(error: Error): void {
    settle();
    reject(new ConnectError('unreachable', `cannot open ${url}: ${reasonOf(error)}`));
  }
  function onUnexpected(
    _request: unknown,
    response: { statusCode?: number; resume(): void },
  ): void {
    settle();
    const status = response.statusCode ?? 0;
    response.resume();
    socket.terminate();
    if (status === 403) {
      reject(
        new ConnectError(
          'origin',
          `the peer refused the socket upgrade with 403 forbidden. Its Host or Origin policy does not allow ${url}.`,
        ),
      );
      return;
    }
    if (status === 401) {
      reject(
        new ConnectError(
          'refused',
          'the peer refused the session (401). The stored credential may be expired or revoked; pair again with a new --code.',
        ),
      );
      return;
    }
    reject(
      new ConnectError('refused', `the peer refused the socket upgrade with status ${status}`),
    );
  }
  socket.once('open', onOpen);
  socket.once('error', onError);
  socket.once('unexpected-response', onUnexpected);
  return promise;
}

function requestThreads(socket: WebSocket, timeoutMs: number): Promise<unknown> {
  const id = newId('cli');
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const timer = setTimeout(() => {
    cleanup();
    reject(
      new ConnectError('unreachable', `the peer did not answer threads.list within ${timeoutMs}ms`),
    );
  }, timeoutMs);
  timer.unref();
  const cleanup = (): void => {
    clearTimeout(timer);
    socket.off('message', onMessage);
    socket.off('close', onClose);
  };
  function onClose(): void {
    cleanup();
    reject(new ConnectError('refused', 'the peer closed the socket before answering threads.list'));
  }
  function onMessage(data: RawData): void {
    let value: unknown;
    try {
      value = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    if (!('id' in value) || value.id !== id) return;
    cleanup();
    if ('ok' in value && value.ok === true) {
      resolve('result' in value ? value.result : undefined);
      return;
    }
    const error =
      'error' in value && typeof value.error === 'object' && value.error !== null
        ? value.error
        : undefined;
    const message =
      error !== undefined && 'message' in error && typeof error.message === 'string'
        ? error.message
        : 'threads.list failed';
    const code =
      error !== undefined && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'internal';
    reject(
      new ConnectError(
        code === 'permission-denied' ? 'refused' : 'protocol',
        `${code}: ${message}`,
      ),
    );
  }
  socket.on('message', onMessage);
  socket.on('close', onClose);
  socket.send(JSON.stringify({ id, method: 'threads.list', params: {} }));
  return promise;
}

/**
 * Claims a pairing code (or reuses the stored session), opens the peer's socket with
 * the session cookie, and asks for the thread list. The credential is stored only
 * after the peer issues it, and it never appears in a message this function throws.
 */
export async function connectToPeer(options: ConnectOptions): Promise<ConnectResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  let token: string;
  let deviceName = deviceNameOf(options);
  let expiresAt: string | null = null;

  if (options.code !== undefined) {
    const claimed = await claimCode(options, options.code, fetchImpl, timeoutMs);
    token = claimed.token;
    deviceName = claimed.deviceName;
    expiresAt = claimed.expiresAt;
    try {
      options.credentials.set(options.host, token);
    } catch (error) {
      options.onWarning?.(`the session credential could not be stored: ${reasonOf(error)}`);
    }
  } else {
    const stored = options.credentials.get(options.host);
    if (stored === undefined) {
      throw new ConnectError(
        'bad-code',
        `no stored session for ${options.host}. Run connect with --code from a pairing URL.`,
      );
    }
    token = stored;
  }

  const bootstrap = await readBootstrap(options.host, token, fetchImpl, timeoutMs);
  if (bootstrap.deviceName !== null) deviceName = bootstrap.deviceName;

  const socketUrl = `${options.host.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:')}/ws`;
  const socket = await openSocket(socketUrl, token, timeoutMs);
  try {
    const result = await requestThreads(socket, timeoutMs);
    const parsed = ThreadSchema.array().safeParse(result);
    if (!parsed.success) {
      throw new ConnectError(
        'protocol',
        'the peer returned a thread list this client does not understand',
      );
    }
    return {
      host: options.host,
      ...(bootstrap.deviceId === null ? {} : { deviceId: bootstrap.deviceId }),
      deviceName,
      platform: bootstrap.platform,
      version: bootstrap.version,
      port: bootstrap.port,
      expiresAt,
      ...(bootstrap.deviceId === null ? { note: OLDER_PEER_NOTE } : {}),
      threads: parsed.data,
    };
  } finally {
    socket.terminate();
  }
}
