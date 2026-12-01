import { createBraveProvider } from './brave';
import { cacheKey, createSearchCache, type SearchCache } from './cache';
import { createDuckDuckGoProvider } from './duckduckgo';
import { createEcosiaProvider } from './ecosia';
import { createExaProvider } from './exa';
import { createMojeekProvider } from './mojeek';
import type {
  SearchFetch,
  SearchFreshness,
  SearchOptions,
  SearchProvider,
  SearchResult,
} from './types';

/** Providers that need no key. They are always usable, so the tool is never absent. */
export const KEYLESS_SEARCH_PROVIDERS: readonly string[] = ['duckduckgo', 'mojeek', 'ecosia'];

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

/** One provider and the key to use with it. The chain is tried in array order. */
export interface SearchCandidate {
  id: string;
  key: string;
}

export interface SearchServiceOptions {
  fetch?: SearchFetch;
  cache?: SearchCache;
  registry?: SearchProviderRegistry;
}

export interface SearchService {
  /** The primary provider, the first candidate that could be built. */
  readonly provider: string;
  /** Every provider this service may call, in order. */
  readonly chain: readonly string[];
  /** The provider that answered the last search, or null before the first call. */
  lastProvider(): string | null;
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
    .register(createExaProvider(fetchFn))
    .register(createDuckDuckGoProvider(fetchFn))
    .register(createMojeekProvider(fetchFn))
    .register(createEcosiaProvider(fetchFn));
}

/**
 * Builds the search service for an ordered list of providers. The first candidate is the
 * primary; the rest are fallbacks tried when it fails or answers with nothing. A missing
 * key or an unknown provider drops that candidate, and an empty list returns null, so the
 * tool is absent instead of failing on every call.
 */
export function createSearchService(
  candidates: readonly SearchCandidate[],
  options: SearchServiceOptions = {},
): SearchService | null {
  const registry = options.registry ?? createDefaultSearchRegistry(options.fetch);
  const usable: { provider: SearchProvider; key: string }[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const id = candidate.id.trim();
    const key = candidate.key.trim();
    const keyless = KEYLESS_SEARCH_PROVIDERS.includes(id);
    if (id.length === 0 || (key.length === 0 && !keyless) || seen.has(id)) continue;
    const provider = registry.get(id);
    if (provider === undefined) continue;
    seen.add(id);
    usable.push({ provider, key });
  }
  const primary = usable[0];
  if (primary === undefined) return null;

  const cache = options.cache ?? createSearchCache();
  let answeredBy: string | null = null;

  return {
    provider: primary.provider.id,
    chain: usable.map((entry) => entry.provider.id),
    lastProvider: () => answeredBy,
    async search(query: string, rawOptions: Partial<SearchOptions> = {}): Promise<SearchResult[]> {
      const normalized = normalizeSearchOptions(rawOptions);
      let firstError: unknown;
      for (const entry of usable) {
        const keyOf = cacheKey(entry.provider.id, query, normalized);
        const cached = cache.get(keyOf);
        if (cached !== undefined) {
          answeredBy = entry.provider.id;
          return cached;
        }
        try {
          const results = await entry.provider.search(query, normalized, entry.key);
          // An empty page is a failure to answer, so the next provider gets the query.
          if (results.length === 0) continue;
          cache.set(keyOf, results);
          answeredBy = entry.provider.id;
          return results;
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
      return [];
    },
  };
}
