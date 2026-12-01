import type { SearchProviderId } from '@tuffcode/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { Secrets } from '../../secrets/bridge.js';
import { createTestContext } from '../../test-support.js';
import { createSearchHolder, SEARCH_ENV_KEY, searchSecretKey, SEARCH_TEST_QUERY } from './holder';
import { SearchProviderRegistry } from './registry';
import {
  SearchProviderError,
  type SearchOptions,
  type SearchProvider,
  type SearchResult,
} from './types';

const KEY_SENTINEL = 'search-key-sentinel';
const RESULT: SearchResult = {
  title: 'Tuffcode',
  url: 'https://tuffcode.example',
  snippet: 'agent',
};

interface FakeSecrets extends Secrets {
  readonly store: Map<string, string>;
}

function fakeSecrets(initial: Record<string, string> = {}): FakeSecrets {
  const store = new Map(Object.entries(initial));
  return {
    available: true,
    backend: 'safeStorage',
    store,
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      if (value.length === 0) store.delete(key);
      else store.set(key, value);
    },
    dispose: () => undefined,
  };
}

type SearchFn = (query: string, options: SearchOptions, key: string) => Promise<SearchResult[]>;

function registryWith(search: SearchFn): {
  registry: SearchProviderRegistry;
  calls: { id: string; key: string }[];
} {
  const calls: { id: string; key: string }[] = [];
  const registry = new SearchProviderRegistry();
  for (const id of ['brave', 'exa'] as const) {
    const provider: SearchProvider = {
      id,
      search: async (query, options, key) => {
        calls.push({ id, key });
        return search(query, options, key);
      },
    };
    registry.register(provider);
  }
  return { registry, calls };
}

function settingsFor(
  provider: SearchProviderId,
  fallback = true,
): () => { searchProvider: SearchProviderId; searchFallback: boolean } {
  return () => ({ searchProvider: provider, searchFallback: fallback });
}

describe('search holder', () => {
  it('falls back to the keyless provider when no key is stored', async () => {
    const holder = createSearchHolder({
      secrets: fakeSecrets(),
      settings: settingsFor('brave'),
      env: () => ({}),
    });
    await holder.refresh();

    // Brave has no key, so the free provider carries the tool instead of it being absent.
    expect(holder.available()).toBe(true);
    expect(holder.service()?.chain).toEqual(['duckduckgo', 'mojeek', 'ecosia']);
    expect(holder.status()).toEqual({ provider: 'brave', keyConfigured: false, source: null });
  });

  it('is absent with no key when the fallback is off', async () => {
    const holder = createSearchHolder({
      secrets: fakeSecrets(),
      settings: settingsFor('brave', false),
      env: () => ({}),
    });
    await holder.refresh();

    expect(holder.available()).toBe(false);
    expect(holder.provider()).toBeNull();
    expect(holder.service()).toBeNull();
  });

  it('prefers the stored key and never puts it in the status', async () => {
    const secrets = fakeSecrets({ [searchSecretKey('brave')]: KEY_SENTINEL });
    const { registry, calls } = registryWith(async () => [RESULT]);
    const holder = createSearchHolder({
      secrets,
      settings: settingsFor('brave'),
      env: () => ({ [SEARCH_ENV_KEY]: 'env-key' }),
      registry,
    });
    await holder.refresh();

    expect(holder.available()).toBe(true);
    expect(holder.status()).toEqual({ provider: 'brave', keyConfigured: true, source: 'stored' });
    expect(JSON.stringify(holder.status())).not.toContain(KEY_SENTINEL);
    await holder.service()?.search('tuffcode');
    expect(calls).toEqual([{ id: 'brave', key: KEY_SENTINEL }]);
  });

  it('falls back to TUFFCODE_SEARCH_API_KEY for headless runs', async () => {
    const { registry, calls } = registryWith(async () => [RESULT]);
    const holder = createSearchHolder({
      secrets: fakeSecrets(),
      settings: settingsFor('brave'),
      env: () => ({ [SEARCH_ENV_KEY]: ' env-key ' }),
      registry,
    });
    await holder.refresh();

    expect(holder.available()).toBe(true);
    expect(holder.status()).toEqual({ provider: 'brave', keyConfigured: true, source: 'env' });
    await holder.service()?.search('tuffcode');
    expect(calls).toEqual([{ id: 'brave', key: 'env-key' }]);
  });

  it('stores one key per provider and keeps it out of the settings object', async () => {
    const secrets = fakeSecrets();
    const { registry, calls } = registryWith(async () => [RESULT]);
    const settings: { searchProvider: SearchProviderId; searchFallback?: boolean } = {
      searchProvider: 'brave',
    };
    const holder = createSearchHolder({
      secrets,
      settings: () => settings,
      env: () => ({}),
      registry,
    });
    await holder.refresh();
    await holder.setKey('brave', KEY_SENTINEL);

    expect(secrets.store.get('search:brave')).toBe(KEY_SENTINEL);
    expect(JSON.stringify(settings)).not.toContain(KEY_SENTINEL);
    expect(holder.status()).toEqual({ provider: 'brave', keyConfigured: true, source: 'stored' });

    // A key stored for one provider does not become another provider's key, but with
    // fallback on the chain still reaches it.
    settings.searchProvider = 'exa';
    await holder.refresh();
    expect(holder.available()).toBe(true);
    // This fake registry only has the keyed providers, so the chain is the one with a key.
    expect(holder.service()?.chain).toEqual(['brave']);
    expect(holder.status()).toEqual({ provider: 'exa', keyConfigured: false, source: null });
    // Fallback off restores the single-provider rule.
    settings.searchFallback = false;
    await holder.refresh();
    expect(holder.available()).toBe(false);
    settings.searchFallback = true;
    await holder.setKey('exa', 'exa-key');
    await holder.service()?.search('tuffcode');
    expect(calls.at(-1)).toEqual({ id: 'exa', key: 'exa-key' });
  });

  it('clears a stored key and falls back to the environment again', async () => {
    const secrets = fakeSecrets({ [searchSecretKey('brave')]: KEY_SENTINEL });
    const holder = createSearchHolder({
      secrets,
      settings: settingsFor('brave'),
      env: () => ({ [SEARCH_ENV_KEY]: 'env-key' }),
    });
    await holder.refresh();
    await holder.clearKey('brave');

    expect(secrets.store.has('search:brave')).toBe(false);
    expect(holder.status()).toEqual({ provider: 'brave', keyConfigured: true, source: 'env' });
  });

  it('reports the hit count from one uncached search', async () => {
    const search = vi.fn<SearchFn>(async () => [RESULT, RESULT]);
    const { registry } = registryWith(search);
    const holder = createSearchHolder({
      secrets: fakeSecrets({ [searchSecretKey('brave')]: KEY_SENTINEL }),
      settings: settingsFor('brave'),
      env: () => ({}),
      registry,
    });
    await holder.refresh();

    const result = await holder.test();

    expect(result).toEqual({ ok: true, hits: 2, detail: '2 hits from brave.' });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith(SEARCH_TEST_QUERY, { limit: 3 }, KEY_SENTINEL);
    expect(JSON.stringify(result)).not.toContain(KEY_SENTINEL);
  });

  it('reports a provider error once and never retries', async () => {
    const search = vi.fn<SearchFn>(async () => {
      throw new SearchProviderError('Exa', 429);
    });
    const { registry } = registryWith(search);
    const holder = createSearchHolder({
      secrets: fakeSecrets({ [searchSecretKey('exa')]: KEY_SENTINEL }),
      settings: settingsFor('exa'),
      env: () => ({}),
      registry,
    });
    await holder.refresh();

    const result = await holder.test();

    expect(result.ok).toBe(false);
    expect(result.hits).toBe(0);
    expect(result.detail).toMatch(/status 429/);
    expect(result.detail).toMatch(/quota/i);
    expect(result.detail).not.toContain(KEY_SENTINEL);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('says no key is configured when Test runs without one', async () => {
    const holder = createSearchHolder({
      secrets: fakeSecrets(),
      settings: settingsFor('brave'),
      env: () => ({}),
    });
    await holder.refresh();

    expect(await holder.test()).toEqual({
      ok: false,
      hits: 0,
      detail: 'No search provider key is configured.',
    });
  });

  it('keeps the key out of SQLite and stores only the provider choice', async () => {
    const ctx = createTestContext();
    try {
      const holder = createSearchHolder({
        secrets: fakeSecrets(),
        settings: () => ctx.repos.settings.get(),
        env: () => ({}),
        registry: registryWith(async () => [RESULT]).registry,
      });
      await holder.refresh();
      await holder.setKey('brave', KEY_SENTINEL);
      ctx.repos.settings.patch({ searchProvider: 'exa' });
      await holder.refresh();

      const rows = ctx.db.prepare('SELECT key, value FROM settings').all();
      expect(JSON.stringify(rows)).not.toContain(KEY_SENTINEL);
      expect(JSON.stringify(ctx.repos.settings.get())).not.toContain(KEY_SENTINEL);
      expect(ctx.repos.settings.get().searchProvider).toBe('exa');
    } finally {
      ctx.dispose();
    }
  });
});
