import type { SearchProviderId, SearchStatus, SearchTestResult } from '@tuffcode/contracts';
import type { Secrets } from '../../secrets/bridge.js';
import {
  createSearchService,
  createDefaultSearchRegistry,
  KEYLESS_SEARCH_PROVIDERS,
  type SearchProviderRegistry,
  type SearchService,
} from './registry.js';
import type { SearchProvider } from './types.js';

/** The headless fallback when no key is stored for the selected provider. */
export const SEARCH_ENV_KEY = 'TUFFCODE_SEARCH_API_KEY';
/** The query the Settings Test button runs; fixed so the report is comparable. */
export const SEARCH_TEST_QUERY = 'Tuffcode web search';
export const SEARCH_TEST_LIMIT = 3;

/** One safeStorage key per provider, so switching backends does not overwrite a token. */
export function searchSecretKey(provider: string): string {
  return `search:${provider}`;
}

export interface SearchHolderDeps {
  secrets: Secrets;
  settings: () => { searchProvider: SearchProviderId; searchFallback?: boolean };
  /** Defaults to `process.env`; a test passes its own map. */
  env?: () => Record<string, string | undefined>;
  /** Test seam for the provider call behind the Test button. */
  registry?: SearchProviderRegistry;
}

export interface SearchHolder {
  /** Synchronous for the per-turn policy; refreshed from the bridge at boot. */
  available(): boolean;
  provider(): SearchProviderId | null;
  status(): SearchStatus;
  service(): SearchService | null;
  refresh(): Promise<void>;
  setKey(provider: SearchProviderId, key: string): Promise<void>;
  clearKey(provider: SearchProviderId): Promise<void>;
  /** One uncached search for the Settings Test button. Never retries. */
  test(): Promise<SearchTestResult>;
}

/**
 * Owns the one configured search service. The token comes from the secret bridge, then
 * from `TUFFCODE_SEARCH_API_KEY` for headless runs; it is never stored in settings. A
 * missing key, an unknown provider or a failed bridge read leaves the service null, so
 * the tool is absent instead of failing on every call.
 */
export function createSearchHolder(deps: SearchHolderDeps): SearchHolder {
  const registry = deps.registry ?? createDefaultSearchRegistry();
  let selected: SearchProviderId = deps.settings().searchProvider;
  let provider: SearchProvider | null = null;
  let key: string | null = null;
  let source: 'stored' | 'env' | null = null;
  let service: SearchService | null = null;

  async function readKey(
    providerId: SearchProviderId,
    allowEnv = true,
  ): Promise<{
    value: string | null;
    source: 'stored' | 'env' | null;
  }> {
    const stored = await deps.secrets.get(searchSecretKey(providerId)).catch(() => null);
    if (stored !== null) return { value: stored, source: 'stored' };
    if (!allowEnv) return { value: null, source: null };
    const env = deps.env?.() ?? process.env;
    const fallback = env[SEARCH_ENV_KEY]?.trim() ?? '';
    return fallback.length === 0
      ? { value: null, source: null }
      : { value: fallback, source: 'env' };
  }

  async function refresh(): Promise<void> {
    const settings = deps.settings();
    selected = settings.searchProvider;
    provider = registry.get(selected) ?? null;
    const read = await readKey(selected);
    key = read.value;
    source = key === null ? null : read.source;

    // The primary first, then every other provider that has a key of its own. The env key
    // belongs to the selected provider only, so a fallback never borrows it.
    const candidates: { id: string; key: string }[] = [];
    if (key !== null) candidates.push({ id: selected, key });
    else if (KEYLESS_SEARCH_PROVIDERS.includes(selected)) candidates.push({ id: selected, key: '' });
    if (settings.searchFallback !== false) {
      for (const id of registry.ids()) {
        if (id === selected) continue;
        // A keyless provider is always usable, so it is the last resort when every
        // keyed provider is missing a key or fails.
        if (KEYLESS_SEARCH_PROVIDERS.includes(id)) {
          candidates.push({ id, key: '' });
          continue;
        }
        const other = await readKey(id as SearchProviderId, false);
        if (other.value !== null) candidates.push({ id, key: other.value });
      }
    }
    service = candidates.length === 0 ? null : createSearchService(candidates, { registry });
  }

  return {
    available: () => service !== null,
    provider: () => (service === null ? null : selected),
    status: () => ({ provider: selected, keyConfigured: key !== null, source }),
    service: () => service,
    refresh,
    setKey: async (providerId, value) => {
      await deps.secrets.set(searchSecretKey(providerId), value);
      await refresh();
    },
    clearKey: async (providerId) => {
      await deps.secrets.set(searchSecretKey(providerId), '');
      await refresh();
    },
    test: async () => {
      if (provider === null || key === null) {
        return { ok: false, hits: 0, detail: 'No search provider key is configured.' };
      }
      try {
        const results = await provider.search(SEARCH_TEST_QUERY, { limit: SEARCH_TEST_LIMIT }, key);
        return {
          ok: true,
          hits: results.length,
          detail: `${String(results.length)} hits from ${selected}.`,
        };
      } catch (error) {
        return {
          ok: false,
          hits: 0,
          detail: error instanceof Error ? error.message : 'search failed',
        };
      }
    },
  };
}
