import { describe, expect, it } from 'vitest';
import type { Secrets } from '../../secrets/bridge.js';
import { RpcError } from '../../errors.js';
import { createSearchHolder } from './holder';
import { SearchProviderRegistry } from './registry';
import { createSearchHandlers } from './rpc';
import type { SearchResult } from './types';

const KEY_SENTINEL = 'rpc-key-sentinel';
const RESULT: SearchResult = {
  title: 'Tuffcode',
  url: 'https://tuffcode.example',
  snippet: 'agent',
};

function fakeSecrets(store = new Map<string, string>()): Secrets {
  return {
    available: true,
    backend: 'safeStorage',
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      if (value.length === 0) store.delete(key);
      else store.set(key, value);
    },
    dispose: () => undefined,
  };
}

function registry(): SearchProviderRegistry {
  return new SearchProviderRegistry().register({
    id: 'brave',
    search: async () => [RESULT],
  });
}

function handlerFor(search: ReturnType<typeof createSearchHolder>, name: string) {
  const handler = createSearchHandlers({ search }).get(name);
  if (handler === undefined) throw new Error(`${name} is not registered`);
  return handler;
}

describe('search RPC handlers', () => {
  it('sets a key and returns a status that never contains it', async () => {
    const store = new Map<string, string>();
    const search = createSearchHolder({
      secrets: fakeSecrets(store),
      settings: () => ({ searchProvider: 'brave' }),
      env: () => ({}),
      registry: registry(),
    });
    await search.refresh();

    const result = await handlerFor(
      search,
      'search.setKey',
    )({
      provider: 'brave',
      key: KEY_SENTINEL,
    });

    expect(result).toEqual({ provider: 'brave', keyConfigured: true, source: 'stored' });
    expect(JSON.stringify(result)).not.toContain(KEY_SENTINEL);
    expect(store.get('search:brave')).toBe(KEY_SENTINEL);
  });

  it('clears a key and reports the environment fallback', async () => {
    const store = new Map([['search:brave', KEY_SENTINEL]]);
    const search = createSearchHolder({
      secrets: fakeSecrets(store),
      settings: () => ({ searchProvider: 'brave' }),
      env: () => ({ TUFFCODE_SEARCH_API_KEY: 'env-key' }),
      registry: registry(),
    });
    await search.refresh();

    const cleared = await handlerFor(search, 'search.clearKey')({ provider: 'brave' });

    expect(cleared).toEqual({ provider: 'brave', keyConfigured: true, source: 'env' });
    expect(JSON.stringify(cleared)).not.toContain(KEY_SENTINEL);
    expect(store.has('search:brave')).toBe(false);
  });

  it('tests one search and returns the hit count', async () => {
    const search = createSearchHolder({
      secrets: fakeSecrets(new Map([['search:brave', KEY_SENTINEL]])),
      settings: () => ({ searchProvider: 'brave' }),
      env: () => ({}),
      registry: registry(),
    });
    await search.refresh();

    const result = await handlerFor(search, 'search.test')({});

    expect(result).toEqual({ ok: true, hits: 1, detail: '1 hits from brave.' });
    expect(JSON.stringify(result)).not.toContain(KEY_SENTINEL);
  });

  it('reports a storage failure without echoing the key', async () => {
    const search = createSearchHolder({
      secrets: {
        available: true,
        backend: 'safeStorage',
        get: async () => null,
        set: async () => {
          throw new Error('keychain locked');
        },
        dispose: () => undefined,
      },
      settings: () => ({ searchProvider: 'brave' }),
      env: () => ({}),
      registry: registry(),
    });
    await search.refresh();

    let error: unknown;
    try {
      await handlerFor(search, 'search.setKey')({ provider: 'brave', key: KEY_SENTINEL });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(RpcError);
    expect((error as Error).message).toBe('secret storage unavailable');
    expect((error as Error).message).not.toContain(KEY_SENTINEL);
  });
});
