import type { SearchOptions, SearchResult } from './types';

/** Five minutes, per the search cache contract. */
export const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
export const SEARCH_CACHE_MAX_ENTRIES = 100;

export interface SearchCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export interface SearchCache {
  get(key: string): SearchResult[] | undefined;
  set(key: string, results: SearchResult[]): void;
  readonly size: number;
  clear(): void;
}

/**
 * The cache identity is the provider, the trimmed query, the limit and the freshness
 * window. Freshness changes the result set, so it belongs in the key even though the
 * issue names only the first three components.
 */
export function cacheKey(provider: string, query: string, options: SearchOptions): string {
  return [provider, query.trim(), String(options.limit), options.freshness ?? ''].join('\u0000');
}

interface CacheEntry {
  results: SearchResult[];
  expiresAt: number;
}

/** Bounded in-memory search cache. The oldest inserted entry is evicted at the limit. */
export function createSearchCache(options: SearchCacheOptions = {}): SearchCache {
  const ttlMs = options.ttlMs ?? SEARCH_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? SEARCH_CACHE_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const entries = new Map<string, CacheEntry>();

  return {
    get size() {
      return entries.size;
    },
    get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.results;
    },
    set(key, results) {
      // Reinsert so a refreshed entry moves to the newest position.
      entries.delete(key);
      entries.set(key, { results, expiresAt: now() + ttlMs });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    clear() {
      entries.clear();
    },
  };
}
