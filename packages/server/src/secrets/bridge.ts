import { z } from 'zod';
import { SECRETS_BACKEND_ENV_VAR, envSecretName, envSecretsSelected } from '@tuffcode/contracts';
import { newId } from '@tuffcode/shared';
import { unwrapPortMessage } from '../ipc.js';

/**
 * The Electron main-process side of the secret bridge. `utilityProcess.parentPort`
 * satisfies this shape; the interface keeps the bridge testable without Electron.
 */
export interface SecretPort {
  postMessage(message: unknown): void;
  on(event: 'message' | 'close', listener: (message?: unknown) => void): void;
  off?(event: 'message' | 'close', listener: (message?: unknown) => void): void;
  start?(): void;
}

export interface SecretBridgeOptions {
  /** Per-request timeout. Tests lower it; production waits longer than main's 15 s. */
  timeoutMs?: number;
  /** Environment that selects and feeds the env backend; tests pass a stub. */
  env?: NodeJS.ProcessEnv;
}

/** Where the server reads API keys from. */
export type SecretsBackend = 'safeStorage' | 'env' | 'none';

/**
 * What the rest of the server sees. `available` is false when no parent port
 * exists, which is a normal state for plain Node runs and tests.
 */
export interface Secrets {
  readonly available: boolean;
  readonly backend: SecretsBackend;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  dispose(): void;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * The reply main sends back. Electron main (#57) correlates by id and omits `type`;
 * a present `type` must still be `secret.result`, so unrelated traffic is ignored.
 */
const SecretResultSchema = z.object({
  id: z.string(),
  type: z.literal('secret.result').optional(),
  ok: z.boolean(),
  value: z.string().nullish(),
  error: z.string().optional(),
});

interface PendingRequest {
  readonly kind: 'get' | 'set';
  readonly resolve: (value: string | null) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Every message that refuses to store a key carries this phrase, so the tool layer
 * can recognise it without matching on a backend-specific sentence.
 */
export const SECRETS_UNAVAILABLE_MARKER = 'cannot store keys';

/** The plain-Node case: the server runs without the desktop secret bridge. */
export function secretsBridgeUnavailableMessage(): string {
  return `Tuffcode cannot store keys because it is running without the desktop secret bridge. Start the desktop app to store keys in the OS keyring, or set ${SECRETS_BACKEND_ENV_VAR}=env and put each key in the environment.`;
}

/** The env backend has no key for this ref: the variable is named so it can be set. */
export class EnvSecretMissingError extends Error {
  readonly variable: string;

  constructor(variable: string) {
    super(
      `The environment variable ${variable} is not set. Tuffcode is running with ${SECRETS_BACKEND_ENV_VAR}=env, so it reads keys from the environment and never stores them. Set ${variable} in the environment of the Tuffcode process and restart.`,
    );
    this.name = 'EnvSecretMissingError';
    this.variable = variable;
  }
}

/** The env backend refuses writes: the value is not stored anywhere, by design. */
export class EnvSecretReadOnlyError extends Error {
  readonly variable: string;

  constructor(variable: string) {
    super(
      `Tuffcode cannot store keys because it is running with ${SECRETS_BACKEND_ENV_VAR}=env. Set ${variable} in the environment of the Tuffcode process instead; nothing was written to disk.`,
    );
    this.name = 'EnvSecretReadOnlyError';
    this.variable = variable;
  }
}

/**
 * Reads keys from the process environment and refuses every write. Opt-in only, so
 * there is no path where a key silently lands in plaintext.
 */
export function createEnvSecrets(env: NodeJS.ProcessEnv = process.env): Secrets {
  return {
    available: true,
    backend: 'env',
    get: async (key) => {
      const variable = envSecretName(key);
      const value = env[variable];
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new EnvSecretMissingError(variable);
      }
      return value;
    },
    set: async (key, value) => {
      // Clearing a key is a no-op: the env backend never had one to clear.
      if (value.length === 0) return;
      throw new EnvSecretReadOnlyError(envSecretName(key));
    },
    dispose: () => undefined,
  };
}

/**
 * Request/response client for the Electron safeStorage bridge. Requests are exactly
 * `{id, type: 'secret.get' | 'secret.set', key, value?}`; main answers with
 * `{id, type: 'secret.result', ok, value?, error?}`. Values never reach a log, an
 * event, the database, or an RPC result, and there is no plaintext fallback.
 */
export function createSecretBridge(
  port: SecretPort | undefined,
  options: SecretBridgeOptions = {},
): Secrets {
  const env = options.env ?? process.env;
  if (envSecretsSelected(env)) return createEnvSecrets(env);
  const backend: SecretsBackend = port === undefined ? 'none' : 'safeStorage';

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pending = new Map<string, PendingRequest>();
  let disposed = false;

  function rejectAll(message: string): void {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
  }

  function onMessage(message: unknown): void {
    // Electron's utility process wraps the payload in a MessageEvent; Node does not.
    const parsed = SecretResultSchema.safeParse(unwrapPortMessage(message));
    if (!parsed.success) return;
    const result = parsed.data;
    const entry = pending.get(result.id);
    if (entry === undefined) return;
    pending.delete(result.id);
    clearTimeout(entry.timer);
    if (!result.ok) {
      const error = result.error ?? 'secret request failed';
      if (entry.kind === 'get') entry.resolve(null);
      else entry.reject(new Error(error));
      return;
    }
    const value = result.value;
    entry.resolve(typeof value === 'string' && value.length > 0 ? value : null);
  }

  function onClose(): void {
    rejectAll('secret bridge closed');
  }

  if (port !== undefined) {
    port.on('message', onMessage);
    port.on('close', onClose);
    port.start?.();
  }

  function request(kind: 'get' | 'set', key: string, value?: string): Promise<string | null> {
    if (port === undefined) {
      return kind === 'get'
        ? Promise.resolve(null)
        : Promise.reject(new Error(secretsBridgeUnavailableMessage()));
    }
    if (disposed) return Promise.reject(new Error('secret bridge disposed'));
    const id = newId('sec');
    const { promise, resolve, reject } = Promise.withResolvers<string | null>();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`secret ${kind} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    pending.set(id, { kind, resolve, reject, timer });
    try {
      port.postMessage(
        kind === 'get'
          ? { id, type: 'secret.get', key }
          : { id, type: 'secret.set', key, value: value ?? '' },
      );
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error('secret request failed'));
    }
    return promise;
  }

  return {
    available: port !== undefined,
    backend,
    get: (key) => request('get', key),
    set: async (key, value) => {
      await request('set', key, value);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      rejectAll('secret bridge disposed');
      port?.off?.('message', onMessage);
      port?.off?.('close', onClose);
    },
  };
}
