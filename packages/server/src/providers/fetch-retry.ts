import {
  RetryBudget,
  classifyError,
  isRetryableStatus,
  jitterDelay,
} from '@tuffcode/adapters/retry';

/** One attempt may not hold a probe longer than this. */
export const ATTEMPT_TIMEOUT_MS = 5_000;

/** Every attempt and every wait for one probe stays inside this window. */
export const PROBE_WALL_CLOCK_MS = 15_000;

/** Timing seams so a test never waits on a real backoff. */
export interface RetrySeams {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface FetchWithRetryOptions {
  url: string;
  headers: Record<string, string>;
  fetchFn: typeof fetch;
  /** Per-attempt timeout, shortened when less than that remains of the window. */
  attemptMs?: number;
  retry?: RetrySeams;
}

export interface FetchOutcome {
  /** The successful response, or null when every attempt failed. */
  response: Response | null;
  /** Why the call failed; null on success. */
  error: string | null;
  /** The last HTTP status seen, or null when no response ever arrived. */
  status: number | null;
}

/**
 * Fetches one endpoint with a fresh retry budget and a hard wall clock, so a transient
 * 502 does not report a healthy provider as broken. A 401 or another client error ends
 * the call at once: a bad key is not a transient failure. The caller reads the body, so
 * a probe only pays for the retries it needs.
 */
export async function fetchWithRetry(options: FetchWithRetryOptions): Promise<FetchOutcome> {
  const budget = new RetryBudget();
  const now = options.retry?.now ?? Date.now;
  const random = options.retry?.random ?? Math.random;
  const sleep =
    options.retry?.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const attemptMs = options.attemptMs ?? ATTEMPT_TIMEOUT_MS;
  const started = now();
  let attempts = 0;
  let error = 'request failed';
  let status: number | null = null;
  for (;;) {
    const remaining = PROBE_WALL_CLOCK_MS - (now() - started);
    if (remaining <= 0) {
      return {
        response: null,
        error: `request failed: timed out after ${PROBE_WALL_CLOCK_MS}ms`,
        status,
      };
    }
    attempts += 1;
    let retryable = false;
    try {
      const response = await options.fetchFn(options.url, {
        headers: options.headers,
        signal: AbortSignal.timeout(Math.min(attemptMs, remaining)),
      });
      status = response.status;
      if (response.ok) return { response, error: null, status };
      error = `endpoint returned HTTP ${response.status}`;
      await response.body?.cancel().catch(() => undefined);
      retryable = isRetryableStatus(response.status);
    } catch (thrown) {
      error = `request failed: ${thrown instanceof Error ? thrown.message : 'request failed'}`;
      retryable = classifyError(thrown) !== null;
    }
    // Same floor and pool as runWithRetry: three attempts per request, then spend.
    if (!retryable || attempts >= budget.maxAttempts) return { response: null, error, status };
    if (attempts >= budget.minAttempts && !budget.spendExtra()) {
      return { response: null, error, status };
    }
    const left = Math.max(0, PROBE_WALL_CLOCK_MS - (now() - started));
    const delay = Math.min(jitterDelay(attempts, random), left);
    if (delay > 0) await sleep(delay);
  }
}
