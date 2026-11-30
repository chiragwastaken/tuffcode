import { describe, expect, it } from 'vitest';
import { resolveBootOutcome } from './boot';
import type { TuffcodeBridge } from './types';

const SERVED_LOCATION = { protocol: 'http:', host: '10.0.0.5:4310' };

const SERVED_PAYLOAD = {
  port: 4310,
  version: '0.4.0',
  platform: 'linux',
  wsPath: '/ws',
  remote: true,
  deviceName: 'Pixel 9',
};

function stubFetch(body: unknown, status: number): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
}

describe('resolveBootOutcome', () => {
  it('offers pairing to a served page without a session', async () => {
    const outcome = await resolveBootOutcome({
      bridge: undefined,
      fetchImpl: stubFetch({ error: 'unauthorized' }, 401),
      location: SERVED_LOCATION,
    });

    expect(outcome).toEqual({ kind: 'pair' });
  });

  it('keeps the desktop listener fatal instead of offering a code', async () => {
    const outcome = await resolveBootOutcome({
      bridge: undefined,
      fetchImpl: stubFetch({ error: 'session-auth-unsupported' }, 403),
      location: SERVED_LOCATION,
    });

    expect(outcome.kind).toBe('fatal');
    if (outcome.kind !== 'fatal') return;
    expect(outcome.title).toBe('Could not start the Tuffcode server bridge');
    expect(outcome.detail).toContain('does not accept browser sessions');
  });

  it('does not loop on the pairing screen when a claim left no session', async () => {
    const outcome = await resolveBootOutcome({
      alreadyClaimed: true,
      bridge: undefined,
      fetchImpl: stubFetch({ error: 'unauthorized' }, 401),
      location: SERVED_LOCATION,
    });

    expect(outcome.kind).toBe('fatal');
    if (outcome.kind !== 'fatal') return;
    expect(outcome.title).toBe('Pairing did not complete');
    expect(outcome.detail).toContain('Allow cookies');
  });

  it('lands a paired phone on the workspace', async () => {
    const outcome = await resolveBootOutcome({
      bridge: undefined,
      fetchImpl: stubFetch(SERVED_PAYLOAD, 200),
      location: SERVED_LOCATION,
    });

    expect(outcome.kind).toBe('ready');
    if (outcome.kind !== 'ready') return;
    expect(outcome.resolved.bootstrap.remote).toBe(true);
    expect(outcome.resolved.wsUrl).toBe('ws://10.0.0.5:4310/ws');
  });

  it('keeps a server failure fatal instead of asking for a code', async () => {
    const outcome = await resolveBootOutcome({
      bridge: undefined,
      fetchImpl: stubFetch({ error: 'internal' }, 500),
      location: SERVED_LOCATION,
    });

    expect(outcome.kind).toBe('fatal');
    if (outcome.kind !== 'fatal') return;
    expect(outcome.detail).toContain('HTTP 500');
  });

  it('never asks for a code when a preload bridge exists', async () => {
    const outcome = await resolveBootOutcome({
      bridge: {} as Partial<TuffcodeBridge>,
      fetchImpl: stubFetch({ error: 'unauthorized' }, 401),
      location: SERVED_LOCATION,
    });

    expect(outcome.kind).toBe('fatal');
  });

  it('uses the preload bridge on the desktop and never fetches', async () => {
    const outcome = await resolveBootOutcome({
      bridge: {
        getBootstrap: async () => ({ port: 8787, version: '0.4.0', platform: 'linux' }),
      },
      fetchImpl: async () => {
        throw new Error('the desktop must not fetch /bootstrap');
      },
    });

    expect(outcome.kind).toBe('ready');
    if (outcome.kind !== 'ready') return;
    expect(outcome.resolved.wsUrl).toBe('ws://127.0.0.1:8787/ws');
  });
});
