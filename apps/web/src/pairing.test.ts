import { describe, expect, it } from 'vitest';
import {
  claimPairing,
  normalizePairingCode,
  pairFromCode,
  pairingCodeFromLocation,
} from './pairing';

describe('pairingCodeFromLocation', () => {
  it('reads the code only from the pair route', () => {
    expect(pairingCodeFromLocation({ pathname: '/pair', search: '?code=ABCD2345' })).toBe(
      'ABCD2345',
    );
    expect(pairingCodeFromLocation({ pathname: '/pair/', search: '?code=abcd2345' })).toBe(
      'abcd2345',
    );
    expect(pairingCodeFromLocation({ pathname: '/', search: '?code=ABCD2345' })).toBeUndefined();
    expect(pairingCodeFromLocation({ pathname: '/pair', search: '' })).toBeUndefined();
  });
});

describe('normalizePairingCode', () => {
  it('trims, uppercases and strips spaces and hyphens', () => {
    expect(normalizePairingCode('  ab cd-2345 ')).toBe('ABCD2345');
    expect(normalizePairingCode('abcd-2345')).toBe('ABCD2345');
    expect(normalizePairingCode('\tabcd 2345\n')).toBe('ABCD2345');
  });
});

describe('claimPairing', () => {
  it('posts the code and device name with the cookie enabled', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    await claimPairing('ABCD2345', {
      deviceName: 'Phone',
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response('{}', { status: 201 });
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/pair/claim');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.credentials).toBe('include');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      code: 'ABCD2345',
      deviceName: 'Phone',
    });
  });

  it('normalizes a typed code before the request', async () => {
    const bodies: unknown[] = [];
    await claimPairing(' ab-cd 2345 ', {
      deviceName: 'Phone',
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 201 });
      },
    });

    expect(bodies).toEqual([{ code: 'ABCD2345', deviceName: 'Phone' }]);
  });

  it('surfaces the invalid code message for an expired or unknown code', async () => {
    await expect(
      claimPairing('WRONG999', {
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'invalid-code' }), { status: 401 }),
      }),
    ).rejects.toThrow(
      'That code is not valid or has expired. Create a new pairing code on the desktop.',
    );
  });

  it('surfaces the rate limit message when the server throttles', async () => {
    await expect(
      claimPairing('ABCD2345', {
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'rate-limited' }), { status: 429 }),
      }),
    ).rejects.toThrow('Too many pairing attempts. Wait a minute, then try again.');
  });

  it('uses the server message for an insecure transport refusal', async () => {
    const message =
      'Pairing over plain HTTP on a network address would send the session cookie in the clear. Use an HTTPS address, or turn on the plain HTTP option in Settings > Remote access.';
    await expect(
      claimPairing('ABCD2345', {
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'insecure-transport', message }), { status: 400 }),
      }),
    ).rejects.toThrow(message);
  });

  it('does not claim an empty code', async () => {
    let called = false;
    await expect(
      claimPairing('   ', {
        fetchImpl: async () => {
          called = true;
          return new Response('{}', { status: 201 });
        },
      }),
    ).rejects.toThrow('Enter the eight character code shown on the desktop.');
    expect(called).toBe(false);
  });
});

describe('pairFromCode', () => {
  it('claims the normalized code and replaces the path with /', async () => {
    const bodies: unknown[] = [];
    const replaced: Array<{ data: unknown; title: string; url?: string }> = [];
    await pairFromCode('ab cd-2345', {
      deviceName: 'Phone',
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 201 });
      },
      history: {
        replaceState: (data, title, url) => {
          replaced.push({ data, title, url });
        },
      },
    });

    expect(bodies).toEqual([{ code: 'ABCD2345', deviceName: 'Phone' }]);
    expect(replaced).toEqual([{ data: {}, title: '', url: '/' }]);
  });

  it('leaves the path alone when the claim fails', async () => {
    let replaced = false;
    await expect(
      pairFromCode('WRONG999', {
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'invalid-code' }), { status: 401 }),
        history: {
          replaceState: () => {
            replaced = true;
          },
        },
      }),
    ).rejects.toThrow('That code is not valid or has expired.');
    expect(replaced).toBe(false);
  });
});
