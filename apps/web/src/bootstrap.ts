import type { BootstrapInfo, BootstrapResponse, TuffcodeBridge } from './types';

/** Path the browser uses to learn how to reach the server that served the page. */
export const BOOTSTRAP_PATH = '/bootstrap';

/**
 * A bootstrap 401 means this device's session is gone, not that the network failed.
 * The boot path and the socket probe both use this to tell the two apart.
 */
export class BootstrapUnauthorizedError extends Error {
  readonly status = 401;

  constructor() {
    super(`${BOOTSTRAP_PATH} answered with HTTP 401.`);
    this.name = 'BootstrapUnauthorizedError';
  }
}

export function isBootstrapUnauthorized(error: unknown): boolean {
  return error instanceof BootstrapUnauthorizedError;
}
/** Socket path the server names in its bootstrap response, and the default. */
export const WS_PATH = '/ws';

export interface BootstrapLocation {
  protocol: string;
  host: string;
}

export interface ResolvedBootstrap {
  bootstrap: BootstrapInfo;
  /** Absolute WebSocket URL the RPC client connects to. */
  wsUrl: string;
}

export interface BootstrapSources {
  /** Electron preload bridge; read from `window` when omitted. */
  bridge?: Partial<TuffcodeBridge>;
  fetchImpl?: typeof fetch;
  location?: BootstrapLocation;
}

/**
 * `/bootstrap` answered, but not with success. A served page without a session cookie
 * gets 401, which is how the web app learns it is a remote peer that still has to pair.
 */
export class BootstrapHttpError extends Error {
  readonly status: number;
  /** The server's `error` code when the body had one, so boot can name the cause. */
  readonly code: string | undefined;

  constructor(status: number, code?: string) {
    super(
      `${BOOTSTRAP_PATH} answered with HTTP ${status}${code === undefined ? '' : ` (${code})`}.`,
    );
    this.name = 'BootstrapHttpError';
    this.status = status;
    this.code = code;
  }
}

/** The desktop server listens on loopback with an OS assigned port. */
export function electronWsUrl(port: number): string {
  return `ws://127.0.0.1:${port}${WS_PATH}`;
}

/** A served page reaches the origin it was loaded from, over ws or wss. */
export function browserWsUrl(location: BootstrapLocation, wsPath: string = WS_PATH): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${normalizeWsPath(wsPath)}`;
}

function normalizeWsPath(wsPath: string): string {
  const trimmed = wsPath.trim();
  if (trimmed.length === 0) return WS_PATH;
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function readText(source: Record<string, unknown>, key: string, allowEmpty = false): string {
  const value = source[key];
  if (typeof value !== 'string') {
    throw new Error(`${BOOTSTRAP_PATH} did not report a ${key} string.`);
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new Error(`${BOOTSTRAP_PATH} reported an empty ${key}.`);
  }
  return value;
}

function errorCodeOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const code = (body as Record<string, unknown>).error;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

/** Validates the served origin's answer before anything trusts it. */
export function parseBootstrapResponse(raw: unknown): BootstrapResponse {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`${BOOTSTRAP_PATH} did not return a JSON object.`);
  }
  // Every property read below is checked, so the assertion only names the container.
  const source = raw as Record<string, unknown>;
  const port = source.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${BOOTSTRAP_PATH} did not report a usable port.`);
  }
  const token = source.token;
  if (token !== undefined && typeof token !== 'string') {
    throw new Error(`${BOOTSTRAP_PATH} reported a token that is not a string.`);
  }
  const home = typeof source.home === 'string' ? source.home : undefined;
  const remote = source.remote === true;
  const deviceName = typeof source.deviceName === 'string' ? source.deviceName : undefined;
  const deviceId = typeof source.deviceId === 'string' ? source.deviceId : undefined;
  return {
    port,
    version: readText(source, 'version'),
    platform: readText(source, 'platform'),
    ...(home === undefined ? {} : { home }),
    wsPath: typeof source.wsPath === 'string' ? source.wsPath : WS_PATH,
    ...(typeof token === 'string' && token.length > 0 ? { token } : {}),
    ...(remote ? { remote } : {}),
    ...(deviceName === undefined ? {} : { deviceName }),
    ...(deviceId === undefined ? {} : { deviceId }),
  };
}

async function fetchBootstrap(fetchImpl: typeof fetch): Promise<BootstrapResponse> {
  const response = await fetchImpl(BOOTSTRAP_PATH, {
    credentials: 'include',
    headers: { accept: 'application/json' },
  });
  if (response.status === 401) throw new BootstrapUnauthorizedError();
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw new BootstrapHttpError(response.status, errorCodeOf(body));
  }
  return parseBootstrapResponse(await response.json());
}

/**
 * True while /bootstrap still accepts this device's cookie. A network failure is not an
 * answer, so it reports true and lets the socket client retry with backoff. The timeout
 * keeps a blackholed network from stalling the reconnect schedule.
 */
export async function probeSession(
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = 3_000,
): Promise<boolean> {
  try {
    const response = await fetchImpl(BOOTSTRAP_PATH, {
      credentials: 'include',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.status !== 401;
  } catch {
    return true;
  }
}

/**
 * The preload installs the bridge before the renderer script runs, so a served page
 * is the only case where the property is missing. Reflect keeps the absence honest
 * even though the global is declared for every page.
 */
export function readBridge(): Partial<TuffcodeBridge> | undefined {
  if (typeof window === 'undefined') return undefined;
  const candidate: unknown = Reflect.get(window, 'tuffcode');
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  return candidate as Partial<TuffcodeBridge>;
}

/**
 * Electron answers over IPC and keeps the loopback socket URL it always used. A
 * browser asks the server that served the page, then dials that same origin so a
 * reverse proxy or a LAN address works without configuration.
 */
export async function resolveBootstrap(
  sources: BootstrapSources = {},
): Promise<ResolvedBootstrap> {
  const bridge = sources.bridge ?? readBridge();
  if (bridge?.browser !== true && typeof bridge?.getBootstrap === 'function') {
    const bootstrap = await bridge.getBootstrap();
    return { bootstrap, wsUrl: electronWsUrl(bootstrap.port) };
  }

  const fetchImpl = sources.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error(`No bridge and no fetch, so ${BOOTSTRAP_PATH} is unreachable.`);
  }
  const payload = await fetchBootstrap(fetchImpl);

  const location =
    sources.location ?? (typeof window === 'undefined' ? undefined : window.location);
  if (location === undefined) {
    throw new Error('No window location, so the socket URL cannot be built.');
  }

  const bootstrap: BootstrapInfo = {
    port: payload.port,
    version: payload.version,
    platform: payload.platform,
    ...(payload.home === undefined ? {} : { home: payload.home }),
    ...(payload.token === undefined ? {} : { token: payload.token }),
    ...(payload.remote === true ? { remote: true } : {}),
    ...(payload.deviceName === undefined ? {} : { deviceName: payload.deviceName }),
    ...(payload.deviceId === undefined ? {} : { deviceId: payload.deviceId }),
  };
  return { bootstrap, wsUrl: browserWsUrl(location, payload.wsPath) };
}

/**
 * A served page has no Electron preload. The shim keeps the renderer's bridge calls
 * safe: features that need native APIs stay absent so their UI hides itself, and a
 * folder picker reports a cancel because a browser cannot reach the server's disk.
 */
export function createBrowserBridge(
  bootstrap: BootstrapInfo,
  reportUnavailable: (message: string) => void = () => undefined,
): TuffcodeBridge {
  return {
    browser: true,
    getBootstrap: () => Promise.resolve(bootstrap),
    pickFolder: () => {
      reportUnavailable('Adding a folder needs the desktop app.');
      return Promise.resolve(null);
    },
    onMenuAction: () => () => undefined,
    setTheme: () => undefined,
  };
}
