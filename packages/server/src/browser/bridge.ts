import { z } from 'zod';
import { newId } from '@tuffcode/shared';
import { unwrapPortMessage } from '../ipc.js';

/**
 * The server's side of the desktop browser bridge. The server runs as an Electron
 * `utilityProcess`, so the channel is the same `parentPort` the secret bridge uses;
 * the interface keeps it testable without Electron.
 */
export interface BrowserPort {
  postMessage(message: unknown): void;
  on(event: 'message' | 'close', listener: (message?: unknown) => void): void;
  off?(event: 'message' | 'close', listener: (message?: unknown) => void): void;
  start?(): void;
}

/** The page state main reports; no page content ever travels in it. */
export const BrowserStateSchema = z.object({
  url: z.string(),
  title: z.string(),
  loading: z.boolean(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
});
export type BrowserState = z.infer<typeof BrowserStateSchema>;

/** The calls this slice carries. Clicking and typing belong to the tool slice. */
export type BrowserCall =
  | { readonly method: 'navigate'; readonly url: string }
  | { readonly method: 'state' };

export type BrowserCallResult =
  | { readonly method: 'navigate'; readonly url: string; readonly title: string }
  | { readonly method: 'state'; readonly state: BrowserState };

export interface BrowserBridgeOptions {
  /** Per-call timeout. Navigation is slower than a secret read, so the default is larger. */
  timeoutMs?: number;
}

/** What the rest of the server sees. `available` is false without a parent port. */
export interface Browser {
  readonly available: boolean;
  call(call: BrowserCall): Promise<BrowserCallResult>;
  onState(listener: (state: BrowserState) => void): () => void;
  onTakeover(listener: (active: boolean) => void): () => void;
  dispose(): void;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const UNAVAILABLE = 'browser bridge unavailable';
const CLOSED = 'browser bridge closed';

const NavigateResultSchema = z.object({
  method: z.literal('navigate'),
  url: z.string(),
  title: z.string(),
});
const StateResultSchema = z.object({ method: z.literal('state'), state: BrowserStateSchema });

const BrowserReplySchema = z.object({
  id: z.string(),
  type: z.literal('browser.reply').optional(),
  ok: z.boolean(),
  value: z.unknown().optional(),
  error: z.string().optional(),
});

const BrowserNotificationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('browser.state'), state: BrowserStateSchema }),
  z.object({ type: z.literal('browser.takeover'), active: z.boolean() }),
]);

interface PendingCall {
  readonly method: BrowserCall['method'];
  readonly resolve: (value: BrowserCallResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

function parseResult(method: BrowserCall['method'], value: unknown): BrowserCallResult | null {
  const parsed = method === 'navigate' ? NavigateResultSchema.safeParse(value) : StateResultSchema.safeParse(value);
  return parsed.success ? (parsed.data as BrowserCallResult) : null;
}

/**
 * Request/reply client for the desktop browser view. Requests are
 * `{id, type: 'browser.call', call}`; main answers `{id, type: 'browser.reply', ok,
 * value?, error?}` and pushes `browser.state` / `browser.takeover` notifications.
 * Payloads carry only the call the caller made and the page state main reports; no
 * page content, no secrets, and nothing is logged here.
 */
export function createBrowserBridge(
  port: BrowserPort | undefined,
  options: BrowserBridgeOptions = {},
): Browser {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pending = new Map<string, PendingCall>();
  const stateListeners = new Set<(state: BrowserState) => void>();
  const takeoverListeners = new Set<(active: boolean) => void>();
  let disposed = false;
  let closed = false;

  function rejectAll(message: string): void {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
  }

  function onMessage(message: unknown): void {
    const payload = unwrapPortMessage(message);
    const notification = BrowserNotificationSchema.safeParse(payload);
    if (notification.success) {
      if (notification.data.type === 'browser.state') {
        for (const listener of stateListeners) listener(notification.data.state);
      } else {
        for (const listener of takeoverListeners) listener(notification.data.active);
      }
      return;
    }
    const parsed = BrowserReplySchema.safeParse(payload);
    if (!parsed.success) return;
    const reply = parsed.data;
    const entry = pending.get(reply.id);
    if (entry === undefined) return;
    pending.delete(reply.id);
    clearTimeout(entry.timer);
    if (!reply.ok) {
      entry.reject(new Error(reply.error ?? 'browser call failed'));
      return;
    }
    const result = parseResult(entry.method, reply.value);
    if (result === null) {
      entry.reject(new Error('browser reply was malformed'));
      return;
    }
    entry.resolve(result);
  }

  function onClose(): void {
    closed = true;
    rejectAll(CLOSED);
  }

  if (port !== undefined) {
    port.on('message', onMessage);
    port.on('close', onClose);
    port.start?.();
  }

  function call(request: BrowserCall): Promise<BrowserCallResult> {
    if (port === undefined) return Promise.reject(new Error(UNAVAILABLE));
    if (disposed) return Promise.reject(new Error('browser bridge disposed'));
    if (closed) return Promise.reject(new Error(CLOSED));
    const id = newId('brw');
    const { promise, resolve, reject } = Promise.withResolvers<BrowserCallResult>();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`browser ${request.method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    pending.set(id, { method: request.method, resolve, reject, timer });
    try {
      port.postMessage({ id, type: 'browser.call', call: request });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error('browser call failed'));
    }
    return promise;
  }

  return {
    available: port !== undefined,
    call,
    onState: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onTakeover: (listener) => {
      takeoverListeners.add(listener);
      return () => takeoverListeners.delete(listener);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      rejectAll('browser bridge disposed');
      stateListeners.clear();
      takeoverListeners.clear();
      port?.off?.('message', onMessage);
      port?.off?.('close', onClose);
    },
  };
}
