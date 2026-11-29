import { createBraveProvider } from './brave';
import { cacheKey, createSearchCache, type SearchCache } from './cache';
import { createExaProvider } from './exa';
import type {
  SearchFetch,
  SearchFreshness,
  SearchOptions,
  SearchProvider,
  SearchResult,
} from './types';

export const DEFAULT_SEARCH_LIMIT = 5;
export const MAX_SEARCH_LIMIT = 20;

const FRESHNESS: readonly SearchFreshness[] = ['day', 'week', 'month', 'year'];

/** Provider id to implementation. The server ships Brave and Exa; the map allows more. */
export class SearchProviderRegistry {
  readonly #providers = new Map<string, SearchProvider>();

  register(provider: SearchProvider): this {
    this.#providers.set(provider.id, provider);
    return this;
  }

  get(id: string): SearchProvider | undefined {
    return this.#providers.get(id);
  }

  ids(): string[] {
    return [...this.#providers.keys()];
  }
}

export interface SearchConfig {
  provider?: string | null;
  key?: string | null;
}

export interface SearchServiceOptions {
  fetch?: SearchFetch;
  cache?: SearchCache;
  registry?: SearchProviderRegistry;
}

export interface SearchService {
  readonly provider: string;
  search(query: string, options?: Partial<SearchOptions>): Promise<SearchResult[]>;
}

/** Clamps the limit, drops an unknown freshness value and normalizes the site filter. */
export function normalizeSearchOptions(options: Partial<SearchOptions> = {}): SearchOptions {
  const raw = options.limit ?? DEFAULT_SEARCH_LIMIT;
  const limit = Math.min(
    Math.max(Number.isFinite(raw) ? Math.round(raw) : DEFAULT_SEARCH_LIMIT, 1),
    MAX_SEARCH_LIMIT,
  );
  const freshness =
    options.freshness !== undefined && FRESHNESS.includes(options.freshness)
      ? options.freshness
      : undefined;
  const site =
    typeof options.site === 'string' && options.site.trim().length > 0
      ? options.site.trim().toLowerCase()
      : undefined;
  const normalized: SearchOptions = { limit };
  if (freshness !== undefined) normalized.freshness = freshness;
  if (site !== undefined) normalized.site = site;
  return normalized;
}

export function createDefaultSearchRegistry(fetchFn?: SearchFetch): SearchProviderRegistry {
  return new SearchProviderRegistry()
    .register(createBraveProvider(fetchFn))
    .register(createExaProvider(fetchFn));
}

/**
 * Builds the search service for one configured provider. A missing provider, a missing
 * key, or an unknown provider returns null, so the tool is simply not offered instead of
 * failing on every call.
 */
export function createSearchService(
  config: SearchConfig,
  options: SearchServiceOptions = {},
): SearchService | null {
  const id = config.provider?.trim() ?? '';
  const key = config.key?.trim() ?? '';
  if (id.length === 0 || key.length === 0) return null;

  const registry = options.registry ?? createDefaultSearchRegistry(options.fetch);
  const provider = registry.get(id);
  if (provider === undefined) return null;

  const cache = options.cache ?? createSearchCache();
  return {
    provider: provider.id,
    async search(query: string, rawOptions: Partial<SearchOptions> = {}): Promise<SearchResult[]> {
      const normalized = normalizeSearchOptions(rawOptions);
      const keyOf = cacheKey(provider.id, query, normalized);
      const cached = cache.get(keyOf);
      if (cached !== undefined) return cached;
      const results = await provider.search(query, normalized, key);
      cache.set(keyOf, results);
      return results;
    },
  };
}
