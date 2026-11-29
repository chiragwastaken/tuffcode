import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_ATTEMPTS,
  RetryBudget,
  attemptCount,
  classifyError,
  errorCode,
  isRetryableStatus,
  jitterDelay,
  retryAfterMs,
  retryDelay,
  runWithRetry,
  statusClass,
  type RetryFailure,
} from './retry.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function transport(code: string, name = 'TypeError'): Error {
  const error = new TypeError('fetch failed');
  error.name = name;
  (error as Error & { cause?: unknown }).cause = { code };
  return error;
}

describe('RetryBudget', () => {
  it('allows nine retries so one request tops out at ten attempts', () => {
    const budget = new RetryBudget();
    expect(budget.maxAttempts).toBe(DEFAULT_MAX_ATTEMPTS);
    for (let retry = 1; retry <= 9; retry += 1) {
      expect(budget.spend()).toBe(true);
    }
    expect(budget.spend()).toBe(false);
    expect(budget.retriesSpent).toBe(9);
    expect(budget.attemptsLeft).toBe(1);
  });

  it('rejects a budget that cannot make one attempt', () => {
    expect(() => new RetryBudget(0)).toThrow(RangeError);
    expect(() => new RetryBudget(1.5)).toThrow(RangeError);
  });
});

describe('classifyError', () => {
  it('retries a reset connection', () => {
    expect(classifyError(transport('ECONNRESET'))).toEqual({
      retryable: true,
      className: 'network',
    });
  });

  it('retries an undici socket failure', () => {
    expect(classifyError(transport('UND_ERR_SOCKET'))).toEqual({
      retryable: true,
      className: 'network',
    });
  });

  it('retries a timeout and a DNS failure with their own classes', () => {
    expect(classifyError(transport('ETIMEDOUT'))?.className).toBe('timeout');
    expect(classifyError(transport('UND_ERR_HEADERS_TIMEOUT'))?.className).toBe('timeout');
    expect(classifyError(transport('ENOTFOUND'))?.className).toBe('dns');
    expect(classifyError(transport('EAI_AGAIN'))?.className).toBe('dns');
  });

  it('retries a timeout abort but leaves a caller abort alone', () => {
    const timeout = new Error('The operation timed out');
    timeout.name = 'TimeoutError';
    expect(classifyError(timeout)?.className).toBe('timeout');
    const abort = new Error('This operation was aborted');
    abort.name = 'AbortError';
    expect(classifyError(abort)).toBeNull();
  });

  it('treats a bare fetch TypeError as a network failure', () => {
    expect(classifyError(new TypeError('fetch failed'))?.className).toBe('network');
  });

  it('leaves an unrecognized error unclassified', () => {
    expect(classifyError(new Error('bad request'))).toBeNull();
    expect(classifyError('nope')).toBeNull();
  });

  it('reads a code through the cause chain', () => {
    expect(errorCode(transport('ECONNRESET'))).toBe('ECONNRESET');
  });
});

describe('jitterDelay', () => {
  it('stays inside the ceiling and doubles it per retry', () => {
    expect(jitterDelay(1, () => 0.999)).toBe(499);
    expect(jitterDelay(2, () => 0.999)).toBe(999);
    expect(jitterDelay(7, () => 0.999)).toBeLessThan(20000);
  });

  it('is bounded by the cap at every retry', () => {
    for (let retry = 1; retry <= 12; retry += 1) {
      for (let draw = 0; draw < 50; draw += 1) {
        const delay = jitterDelay(retry);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(20000);
      }
    }
  });

  it('is not constant across runs', () => {
    const seen = new Set<number>();
    for (let draw = 0; draw < 100; draw += 1) seen.add(jitterDelay(4));
    expect(seen.size).toBeGreaterThan(1);
  });
});

describe('retryAfterMs', () => {
  it('reads delta-seconds and a decimal', () => {
    expect(retryAfterMs('60')).toBe(60000);
    expect(retryAfterMs('1.5')).toBe(1500);
  });

  it('reads the HTTP-date form against the given clock', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const header = new Date(now + 30000).toUTCString();
    expect(retryAfterMs(header, now)).toBe(30000);
  });

  it('returns null for an absent or unreadable header', () => {
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs('')).toBeNull();
    expect(retryAfterMs('soon')).toBeNull();
  });

  it('does not clamp a long server wait while budget remains', () => {
    expect(retryDelay('60', 1)).toBe(60000);
    expect(retryDelay('120', 1)).toBe(120000);
  });

  it('falls back to jitter without a header', () => {
    expect(retryDelay(null, 1, () => 0)).toBe(0);
    expect(retryDelay(null, 1, () => 0.999)).toBe(499);
  });
});

describe('status helpers', () => {
  it('retries 408, 425, 429 and every 5xx', () => {
    for (const status of [408, 425, 429, 500, 502, 529]) {
      expect(isRetryableStatus(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 422]) {
      expect(isRetryableStatus(status)).toBe(false);
    }
  });

  it('names the status class', () => {
    expect(statusClass(401)).toBe('auth');
    expect(statusClass(403)).toBe('auth');
    expect(statusClass(429)).toBe('rate-limit');
    expect(statusClass(503)).toBe('server');
    expect(statusClass(400)).toBe('client');
  });
});

describe('runWithRetry', () => {
  it('stops at ten attempts and names the count', async () => {
    const budget = new RetryBudget();
    let calls = 0;
    const failure: RetryFailure = {
      retryable: true,
      className: 'server',
      terminal: (attempts) => new Error('gave up after ' + attemptCount(attempts)),
    };
    await expect(
      runWithRetry(
        { budget, sleep: async () => {}, logger, label: 'test', random: () => 0 },
        async () => {
          calls += 1;
          return { ok: false, failure };
        },
      ),
    ).rejects.toThrow('gave up after 10 attempts');
    expect(calls).toBe(10);
  });

  it('does not retry a non-retryable failure', async () => {
    const budget = new RetryBudget();
    let calls = 0;
    await expect(
      runWithRetry({ budget, sleep: async () => {}, logger, label: 'test' }, async () => {
        calls += 1;
        return {
          ok: false,
          failure: {
            retryable: false,
            className: 'client',
            terminal: () => new Error('bad request'),
          },
        };
      }),
    ).rejects.toThrow('bad request');
    expect(calls).toBe(1);
    expect(budget.retriesSpent).toBe(0);
  });

  it('shares one budget between two request chains', async () => {
    const budget = new RetryBudget(4);
    let calls = 0;
    const failing: RetryFailure = {
      retryable: true,
      className: 'server',
      terminal: (attempts) => new Error('gave up after ' + attemptCount(attempts)),
    };
    await expect(
      runWithRetry(
        { budget, sleep: async () => {}, logger, label: 'test', random: () => 0 },
        async () => {
          calls += 1;
          return calls < 4 ? { ok: false, failure: failing } : { ok: true, value: 'first' };
        },
      ),
    ).resolves.toBe('first');
    expect(calls).toBe(4);
    expect(budget.retriesSpent).toBe(3);

    let restarted = 0;
    await expect(
      runWithRetry(
        { budget, sleep: async () => {}, logger, label: 'test', random: () => 0 },
        async () => {
          restarted += 1;
          return { ok: false, failure: failing };
        },
      ),
    ).rejects.toThrow('gave up after 1 attempt');
    expect(restarted).toBe(1);
    expect(budget.retriesSpent).toBe(3);
  });

  it('honours the server wait before the next attempt', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await runWithRetry(
      {
        budget: new RetryBudget(),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        logger,
        label: 'test',
        random: () => 0.999,
      },
      async () => {
        calls += 1;
        return calls === 1
          ? {
              ok: false,
              failure: {
                retryable: true,
                className: 'rate-limit',
                retryAfterMs: 60000,
                terminal: () => new Error('never'),
              },
            }
          : { ok: true, value: 'ok' };
      },
    );
    expect(sleeps).toEqual([60000]);
  });
});
