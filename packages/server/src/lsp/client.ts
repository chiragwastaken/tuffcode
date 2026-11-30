import { spawn } from 'node:child_process';
import { z } from 'zod';

/**
 * Content-Length framed JSON-RPC 2.0 over stdio for a language server.
 *
 * LSP frames every message as `Content-Length: <bytes>\r\n\r\n<body>`. A frame can be
 * split across writes and one write can carry several frames, so the parser buffers
 * bytes and dispatches only complete bodies. A peer that sends one JSON object per
 * line is accepted too: the fake server in the tests and the newline framed helpers
 * this client also fronts use that shape.
 *
 * The client owns exactly one child. A spawn failure, an unexpected exit or a
 * timeout fails every pending request; a language server that has lost its stdio
 * cannot be trusted for later calls.
 */
export const DEFAULT_LSP_REQUEST_TIMEOUT_MS = 15_000;
/** A server announcing a larger body is broken; the frame is dropped, not buffered. */
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const HEADER_END = Buffer.from('\r\n\r\n', 'ascii');
const CONTENT_LENGTH = /content-length:\s*(\d+)/i;
const CONTENT_LENGTH_PREFIX = /^\s*content-length:/i;
const STDERR_TAIL_LIMIT = 400;

const EnvelopeSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});

const ConfigurationParamsSchema = z.object({
  items: z.array(z.unknown()).optional(),
});

export interface LspLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface LspChild {
  readonly pid?: number;
  readonly stdin: {
    write(chunk: Buffer): boolean;
    on(event: 'error', listener: (error: Error) => void): unknown;
  } | null;
  readonly stdout: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  } | null;
  readonly stderr: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  } | null;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export interface LspSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide: true;
}

/** Test seam: production uses `spawn`; tests pass a fake child. */
export type LspSpawn = (
  command: string,
  args: readonly string[],
  options: LspSpawnOptions,
) => LspChild;

export interface LspClientOptions {
  command: string;
  args?: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawn?: LspSpawn;
  /** Defaults to the host platform; tests pin it to check the Windows tree kill. */
  platform?: NodeJS.Platform;
  requestTimeoutMs?: number;
  logger?: LspLogger;
  onNotification?: (method: string, params: unknown) => void;
  /** Answers the requests a server sends before it will work, such as configuration. */
  onServerRequest?: (method: string, params: unknown) => unknown;
  onExit?: (reason: string) => void;
}

export interface LspClient {
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: unknown): void;
  /** Kills the child tree and fails pending requests. Safe to call twice. */
  dispose(): void;
}

interface PendingRequest {
  method: string;
  timer: NodeJS.Timeout;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: LspSpawnOptions,
): LspChild {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // A write that races the child exit surfaces as EPIPE on stdin; without a
  // listener that becomes an uncaught exception that takes the server down.
  child.stdin?.on('error', () => undefined);
  return child;
}

/**
 * Kills the whole child tree on Windows, where `kill()` leaves grandchildren such as
 * a wrapper script's real server running; every other platform gets a plain kill.
 * Neither path may throw: shutdown runs from exit handlers and from `close()`.
 */
function killTree(child: LspChild, platform: NodeJS.Platform): void {
  const pid = child.pid;
  if (platform === 'win32' && typeof pid === 'number') {
    try {
      const taskkill = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      taskkill.on('error', () => undefined);
      taskkill.unref();
      return;
    } catch {
      // taskkill missing or unrunnable: fall through to the direct kill.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // A child that already exited throws here; shutdown must never surface it.
  }
}

function frame(message: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'),
    body,
  ]);
}

/** Answers the requests a language server sends before it will work. */
export function defaultServerRequest(method: string, params: unknown): unknown {
  if (method === 'workspace/configuration') {
    const parsed = ConfigurationParamsSchema.safeParse(params);
    const items = parsed.success ? (parsed.data.items ?? []) : [];
    return items.map(() => null);
  }
  return null;
}

export function createLspClient(options: LspClientOptions): LspClient {
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_LSP_REQUEST_TIMEOUT_MS;
  const platform = options.platform ?? process.platform;
  const logger = options.logger;
  const onNotification = options.onNotification;
  const onServerRequest = options.onServerRequest ?? defaultServerRequest;
  const onExit = options.onExit;
  const spawnChild = options.spawn ?? defaultSpawn;

  const child = spawnChild(options.command, options.args ?? [], {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
  });

  const pending = new Map<number, PendingRequest>();
  let nextId = 1;
  let buffer: Buffer = Buffer.alloc(0);
  let disposed = false;
  let stderrTail = '';

  function stderrSuffix(): string {
    const trimmed = stderrTail.replace(/\s+/g, ' ').trim();
    if (trimmed.length === 0) return '';
    return ` (stderr: ${trimmed.slice(-STDERR_TAIL_LIMIT)})`;
  }

  function rejectPending(reason: string): void {
    const error = new Error(reason);
    for (const pendingRequest of pending.values()) {
      clearTimeout(pendingRequest.timer);
      pendingRequest.reject(error);
    }
    pending.clear();
  }

  /** An unexpected exit: every request fails and the owner decides whether to restart. */
  function fail(reason: string): void {
    if (disposed) return;
    disposed = true;
    const text = `${reason}${stderrSuffix()}`;
    rejectPending(text);
    onExit?.(text);
  }

  function write(message: Record<string, unknown>): void {
    const stdin = child.stdin;
    if (stdin === null) throw new Error('lsp server stdin is not available');
    stdin.write(frame(message));
  }

  function respond(id: number | string, result: unknown): void {
    try {
      write({ jsonrpc: '2.0', id, result });
    } catch {
      // The child died between reading the request and answering it; the exit
      // handler fails the client.
    }
  }

  function respondError(id: number | string, code: number, message: string): void {
    try {
      write({ jsonrpc: '2.0', id, error: { code, message } });
    } catch {
      // Same as respond.
    }
  }

  function dispatch(raw: unknown): void {
    const parsed = EnvelopeSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    const id = message.id;
    if (message.method !== undefined) {
      if (id !== undefined) {
        let result: unknown = null;
        try {
          result = onServerRequest(message.method, message.params);
        } catch {
          respondError(id, -32603, 'internal error');
          return;
        }
        respond(id, result);
        return;
      }
      try {
        onNotification?.(message.method, message.params);
      } catch (error) {
        logger?.warn('lsp notification handler failed', {
          method: message.method,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    const key = typeof id === 'number' ? id : typeof id === 'string' ? Number(id) : Number.NaN;
    const pendingRequest = pending.get(key);
    if (pendingRequest === undefined) return;
    pending.delete(key);
    clearTimeout(pendingRequest.timer);
    const error = message.error;
    if (error !== undefined) {
      const text = error.message ?? `lsp request ${pendingRequest.method} failed`;
      pendingRequest.reject(new Error(`${text}${stderrSuffix()}`));
      return;
    }
    pendingRequest.resolve(message.result);
  }

  function handleBody(text: string): void {
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      logger?.warn('lsp sent invalid json');
      return;
    }
    dispatch(decoded);
  }

  function drain(): void {
    for (;;) {
      if (buffer.byteLength === 0) return;
      const head = buffer.toString('latin1', 0, Math.min(buffer.byteLength, 32));
      if (CONTENT_LENGTH_PREFIX.test(head)) {
        const end = buffer.indexOf(HEADER_END);
        if (end === -1) {
          if (buffer.byteLength > MAX_MESSAGE_BYTES) {
            logger?.warn('lsp header too large; dropping buffered bytes');
            buffer = Buffer.alloc(0);
          }
          return;
        }
        const header = buffer.toString('latin1', 0, end);
        const match = CONTENT_LENGTH.exec(header);
        const start = end + HEADER_END.byteLength;
        if (match === null || match[1] === undefined) {
          buffer = buffer.subarray(start);
          continue;
        }
        const length = Number(match[1]);
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MESSAGE_BYTES) {
          logger?.warn('lsp announced an unusable frame length', { length });
          buffer = buffer.subarray(start);
          continue;
        }
        if (buffer.byteLength < start + length) return;
        const body = buffer.subarray(start, start + length).toString('utf8');
        buffer = buffer.subarray(start + length);
        handleBody(body);
        continue;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) {
        if (buffer.byteLength > MAX_MESSAGE_BYTES) {
          logger?.warn('lsp line too large; dropping buffered bytes');
          buffer = Buffer.alloc(0);
        }
        return;
      }
      const line = buffer.subarray(0, newline).toString('utf8').trim();
      buffer = buffer.subarray(newline + 1);
      if (line.length > 0) handleBody(line);
    }
  }

  child.stdout?.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
    drain();
  });
  child.stderr?.on('data', (chunk) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    stderrTail = `${stderrTail}${text}`.slice(-STDERR_TAIL_LIMIT);
  });
  child.on('exit', (code, signal) => {
    const detail =
      typeof code === 'number' ? String(code) : typeof signal === 'string' ? signal : 'unknown';
    fail(`lsp server exited (${detail})`);
  });
  child.on('error', (error) => {
    const text = error instanceof Error ? error.message : String(error);
    fail(`lsp server failed to start: ${text}`);
  });

  function request<T = unknown>(
    method: string,
    params?: unknown,
    requestTimeoutMs?: number,
  ): Promise<T> {
    if (disposed) return Promise.reject(new Error('lsp client is closed'));
    const id = nextId;
    nextId += 1;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const effectiveTimeout = requestTimeoutMs ?? timeoutMs;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`lsp request ${method} timed out after ${effectiveTimeout}ms`));
    }, effectiveTimeout);
    timer.unref?.();
    pending.set(id, {
      method,
      timer,
      resolve: (value) => {
        resolve(value as T);
      },
      reject,
    });
    try {
      write({ jsonrpc: '2.0', id, method, params: params ?? null });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error('lsp write failed'));
    }
    return promise;
  }

  function notify(method: string, params?: unknown): void {
    if (disposed) return;
    try {
      write({ jsonrpc: '2.0', method, params: params ?? null });
    } catch (error) {
      fail(error instanceof Error ? error.message : 'lsp write failed');
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    rejectPending('lsp client disposed');
    killTree(child, platform);
    buffer = Buffer.alloc(0);
  }

  return { request, notify, dispose };
}
