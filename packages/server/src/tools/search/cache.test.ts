import { describe, expect, it } from 'vitest';
import {
  cacheKey,
  createSearchCache,
  SEARCH_CACHE_MAX_ENTRIES,
  SEARCH_CACHE_TTL_MS,
} from './cache';

const RESULT = { title: 'Tuffcode', url: 'https://tuffcode.example', snippet: 'agent' };

describe('search cache', () => {
  it('expires entries after five minutes', () => {
    let now = 1_000;
    const cache = createSearchCache({ now: () => now });
    const key = cacheKey('brave', 'tuffcode', { limit: 5 });
    cache.set(key, [RESULT]);

    now += SEARCH_CACHE_TTL_MS - 1;
    expect(cache.get(key)).toEqual([RESULT]);

    now += 1;
    expect(cache.get(key)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('is bounded at 100 entries and evicts the oldest', () => {
    const cache = createSearchCache();
    for (let index = 0; index < SEARCH_CACHE_MAX_ENTRIES + 5; index += 1) {
      cache.set(cacheKey('brave', `query-${String(index)}`, { limit: 5 }), []);
    }
    expect(cache.size).toBe(SEARCH_CACHE_MAX_ENTRIES);
    expect(cache.get(cacheKey('brave', 'query-0', { limit: 5 }))).toBeUndefined();
    expect(cache.get(cacheKey('brave', 'query-5', { limit: 5 }))).toEqual([]);
    expect(cache.get(cacheKey('brave', 'query-104', { limit: 5 }))).toEqual([]);
  });

  it('keys by provider, query, limit, freshness and site', () => {
    const base = cacheKey('brave', 'tuffcode', { limit: 5 });
    expect(cacheKey('brave', ' tuffcode ', { limit: 5 })).toBe(base);
    expect(cacheKey('brave', 'tuffcode', { limit: 6 })).not.toBe(base);
    expect(cacheKey('brave', 'other', { limit: 5 })).not.toBe(base);
    expect(cacheKey('other', 'tuffcode', { limit: 5 })).not.toBe(base);
    expect(cacheKey('brave', 'tuffcode', { limit: 5, freshness: 'day' })).not.toBe(base);
    expect(cacheKey('brave', 'tuffcode', { limit: 5, site: 'example.com' })).not.toBe(base);
  });

  it('clears on demand', () => {
    const cache = createSearchCache();
    cache.set(cacheKey('brave', 'q', { limit: 1 }), [RESULT]);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});
