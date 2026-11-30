import { describe, expect, it } from 'vitest';
import { PROBE_WALL_CLOCK_MS, fetchWithRetry } from './fetch-retry.js';

describe('fetchWithRetry', () => {
  it('stops at the wall clock instead of retrying a dead endpoint forever', async () => {
    let clock = 0;
    let calls = 0;
    const outcome = await fetchWithRetry({
      url: 'https://api.example.com/v1/models',
      headers: {},
      retry: { now: () => clock, random: () => 0, sleep: async () => undefined },
      fetchFn: async () => {
        calls += 1;
        clock += 5_000;
        return new Response('down', { status: 502 });
      },
    });

    // Three five second attempts fill the window; a fourth would start past it.
    expect(calls).toBe(3);
    expect(outcome.response).toBeNull();
    expect(outcome.error).toBe(`request failed: timed out after ${PROBE_WALL_CLOCK_MS}ms`);
  });

  it('returns the successful response without spending another attempt', async () => {
    let calls = 0;
    const outcome = await fetchWithRetry({
      url: 'https://api.example.com/v1/models',
      headers: {},
      retry: { random: () => 0, sleep: async () => undefined },
      fetchFn: async () => {
        calls += 1;
        return new Response('{"data":[]}', { status: 200 });
      },
    });

    expect(calls).toBe(1);
    expect(outcome.error).toBeNull();
    await expect(outcome.response?.json()).resolves.toEqual({ data: [] });
  });
});
