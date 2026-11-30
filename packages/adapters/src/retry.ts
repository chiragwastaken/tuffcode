import type { AdapterLogger, TurnRetryBudget } from '@tuffcode/contracts';

/**
 * One retry policy for every provider client. The budget is shared for the life of a
 * turn so a client retry and a later request on the same turn draw from one counter
 * instead of each starting with a fresh allowance.
 */

/** Total attempts one request may reach, including its first. */
export const DEFAULT_MAX_ATTEMPTS = 10;
/** Every request gets this many attempts even when the shared pool is empty. */
export const MIN_ATTEMPTS = 3;
/** The first backoff ceiling; it doubles per retry until the cap. */
export const RETRY_BASE_MS = 500;
export const RETRY_CAP_MS = 20000;

/**
 * A turn's retry allowance. Every request gets `minAttempts` attempts for free, so a
 * blip late in a turn is still absorbed; retries above that floor draw from a shared
 * pool, so a turn cannot fan out into hundreds of calls. `maxAttempts` caps a single
 * request, and the pool holds `maxAttempts - 1` extra retries for the whole turn.
 */
export class RetryBudget implements TurnRetryBudget {
  private extras = 0;
  readonly minAttempts: number;

  constructor(readonly maxAttempts: number = DEFAULT_MAX_ATTEMPTS) {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError('a retry budget needs at least one attempt');
    }
    this.minAttempts = Math.min(MIN_ATTEMPTS, maxAttempts);
  }

  /** Extra retries spent from the shared pool. */
  get extraRetriesSpent(): number {
    return this.extras;
  }

  /** Extra retries the turn can still spend above the per-request floor. */
  get extraRetriesLeft(): number {
    return this.maxAttempts - 1 - this.extras;
  }

  /** Spend one retry above the per-request floor, or false when the pool is gone. */
  spendExtra(): boolean {
    if (this.extras >= this.maxAttempts - 1) return false;
    this.extras += 1;
    return true;
  }
}

/** What a provider request is for; a compaction is not part of any turn. */
export type RequestKind = 'turn' | 'compaction';

/** What the caller knows about a request before the client fills in provider and model. */
export interface RequestCallContext {
  turnId?: string;
  threadId?: string;
  requestKind?: RequestKind;
}

/** The full attribution every attempt line carries; no secret belongs here. */
export interface RequestLogContext {
  providerId: string | null;
  model: string;
  turnId: string | null;
  threadId: string | null;
  requestKind: RequestKind;
}

/** The transport classes the retry path recognizes. */
export type TransportClass = 'network' | 'timeout' | 'dns';

export interface ClassifiedError {
  retryable: true;
  className: TransportClass;
}

const TIMEOUT_CODES: Record<string, true> = {
  ETIMEDOUT: true,
  ESOCKETTIMEDOUT: true,
};
const DNS_CODES: Record<string, true> = {
  ENOTFOUND: true,
  EAI_AGAIN: true,
  EAI_NODATA: true,
};
const NETWORK_CODES: Record<string, true> = {
  ECONNRESET: true,
  ECONNREFUSED: true,
  ECONNABORTED: true,
  EPIPE: true,
  ENETUNREACH: true,
  EHOSTUNREACH: true,
  ENETDOWN: true,
  UND_ERR_SOCKET: true,
  UND_ERR_CLOSED: true,
};

/** Reads a system or undici error code, walking the `cause` chain fetch uses. */
export function errorCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null) return null;
    const record = current as { code?: unknown; errno?: unknown; cause?: unknown };
    if (typeof record.code === 'string') return record.code;
    if (typeof record.errno === 'string') return record.errno;
    current = record.cause;
  }
  return null;
}

/**
 * Names a thrown fetch failure. A caller abort is not a transport failure: the
 * caller's signal decides, so this returns null for a plain `AbortError`. A timeout
 * abort (`TimeoutError`, or an `AbortError` whose message says timeout) is retryable.
 */
export function classifyError(error: unknown): ClassifiedError | null {
  if (!(error instanceof Error)) return null;
  if (error.name === 'TimeoutError') return { retryable: true, className: 'timeout' };
  if (error.name === 'AbortError') {
    return /timed? ?out/i.test(error.message) ? { retryable: true, className: 'timeout' } : null;
  }
  const code = errorCode(error);
  if (code !== null) {
    if (Object.hasOwn(TIMEOUT_CODES, code) || code.endsWith('_TIMEOUT')) {
      return { retryable: true, className: 'timeout' };
    }
    if (Object.hasOwn(DNS_CODES, code)) return { retryable: true, className: 'dns' };
    if (Object.hasOwn(NETWORK_CODES, code) || code.startsWith('UND_ERR_')) {
      return { retryable: true, className: 'network' };
    }
  }
  // Undici reports a dropped connection as a bare TypeError with the code on `cause`.
  if (error instanceof TypeError) return { retryable: true, className: 'network' };
  return null;
}

/** Full jitter: a uniform draw from `[0, min(cap, base * 2^(retry - 1)))`. */
export function jitterDelay(retry: number, random: () => number = Math.random): number {
  const ceiling = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (retry - 1));
  return Math.floor(random() * ceiling);
}

/**
 * `Retry-After` in delta-seconds or HTTP-date form. Returns null when the header is
 * absent or unreadable, so the caller falls back to jitter.
 */
export function retryAfterMs(header: string | null, now: number = Date.now()): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed.length === 0) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

/**
 * The wait before the next attempt. A server that named a wait wins at any length;
 * clamping it would burn an attempt before the server said it was ready.
 */
export function retryDelay(
  header: string | null,
  retry: number,
  random: () => number = Math.random,
): number {
  const asked = retryAfterMs(header);
  return asked !== null ? asked : jitterDelay(retry, random);
}

/** Statuses worth another attempt: request timeout, too early, rate limit, any 5xx. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Names an attempt count for a terminal message, singular or plural. */
export function attemptCount(attempts: number): string {
  return String(attempts) + (attempts === 1 ? ' attempt' : ' attempts');
}

/** A coarse class for logs and tests. */
export function statusClass(status: number): string {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 529) return 'overloaded';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'client_error';
  return 'http_error';
}

/** One failed attempt, already classified by the client that performed it. */
export interface RetryFailure {
  retryable: boolean;
  className: string;
  /** Server-requested wait in ms, when the response carried Retry-After. */
  retryAfterMs?: number;
  /** A corrective retry that should not wait, such as the output token field swap. */
  immediate?: boolean;
  /** HTTP status, or 0 when the failure never reached the provider. */
  status?: number;
  /** Builds the error thrown when the class or the budget ends the retry path. */
  terminal: (attempts: number) => Error;
}

export type AttemptResult<T> = { ok: true; value: T } | { ok: false; failure: RetryFailure };

export interface RetryOptions {
  budget: TurnRetryBudget;
  sleep: (ms: number) => Promise<void>;
  logger: AdapterLogger;
  /** The provider name used in the warning log. */
  label: string;
  /** Attribution for the attempt and terminal lines. */
  context: RequestLogContext;
  /** Injectable for tests; defaults to Math.random. */
  random?: () => number;
}

/**
 * Runs one request with the shared budget. The caller performs the HTTP call so the
 * request body can change between attempts; this owns the count, the wait and the
 * terminal error.
 */
export async function runWithRetry<T>(
  options: RetryOptions,
  attempt: (attempts: number) => Promise<AttemptResult<T>>,
): Promise<T> {
  const startedAt = Date.now();
  let attempts = 1;
  for (;;) {
    const attemptStartedAt = Date.now();
    const result = await attempt(attempts);
    if (result.ok) return result.value;
    const failure = result.failure;
    // Every request keeps its floor; above it, a retry must come from the turn pool.
    let willRetry = failure.retryable && attempts < options.budget.maxAttempts;
    if (willRetry && attempts >= options.budget.minAttempts) {
      willRetry = options.budget.spendExtra();
    }
    const delayMs = willRetry
      ? failure.immediate
        ? 0
        : failure.retryAfterMs !== undefined
          ? failure.retryAfterMs
          : jitterDelay(attempts, options.random)
      : null;
    const fields = {
      providerId: options.context.providerId,
      model: options.context.model,
      turnId: options.context.turnId,
      threadId: options.context.threadId,
      requestKind: options.context.requestKind,
      attempt: attempts,
      maxAttempts: options.budget.maxAttempts,
      errorClass: failure.className,
      status: failure.status ?? 0,
      retryAfterMs: failure.retryAfterMs ?? null,
      delayMs,
      elapsedMs: Date.now() - attemptStartedAt,
    };
    options.logger.warn(options.label + ' request attempt failed', fields);
    if (delayMs === null) {
      options.logger.error(options.label + ' request failed after ' + attemptCount(attempts), {
        ...fields,
        attempts,
        elapsedMs: Date.now() - startedAt,
      });
      throw failure.terminal(attempts);
    }
    attempts += 1;
    await options.sleep(delayMs);
  }
}
