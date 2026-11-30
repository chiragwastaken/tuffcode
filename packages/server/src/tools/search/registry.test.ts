import { describe, expect, it, vi, type Mock } from 'vitest';
import { createSearchService, normalizeSearchOptions, SearchProviderRegistry } from './registry';
import type { SearchOptions, SearchProvider, SearchResult } from './types';

const RESULT: SearchResult = {
  title: 'Tuffcode',
  url: 'https://tuffcode.example',
  snippet: 'agent',
};

type SearchFn = (query: string, options: SearchOptions, key: string) => Promise<SearchResult[]>;

function fakeProvider(id = 'fake'): { provider: SearchProvider; search: Mock<SearchFn> } {
  const search = vi.fn<SearchFn>(async () => [RESULT]);
  return { provider: { id, search }, search };
}

describe('search service', () => {
  it('is not offered without a provider or a key', () => {
    expect(createSearchService({})).toBeNull();
    expect(createSearchService({ provider: 'brave' })).toBeNull();
    expect(createSearchService({ key: 'k' })).toBeNull();
    expect(createSearchService({ provider: '  ', key: '  ' })).toBeNull();
  });

  it('is not offered for a provider that is not registered', () => {
    expect(createSearchService({ provider: 'google', key: 'k' })).toBeNull();
  });

  it('offers Brave by default', () => {
    const fetchFn = vi.fn(async () => new Response('{"web":{"results":[]}}', { status: 200 }));
    const service = createSearchService({ provider: 'brave', key: 'k' }, { fetch: fetchFn });
    expect(service?.provider).toBe('brave');
  });

  it('caches by provider, query and limit and passes the key only to the provider', async () => {
    const { provider, search } = fakeProvider();
    const registry = new SearchProviderRegistry().register(provider);
    const service = createSearchService({ provider: 'fake', key: 'secret-key' }, { registry });
    expect(service).not.toBeNull();
    if (service === null) return;

    await expect(service.search('tuffcode', { limit: 3 })).resolves.toEqual([RESULT]);
    await service.search('tuffcode', { limit: 3 });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('tuffcode', { limit: 3 }, 'secret-key');

    await service.search('tuffcode', { limit: 4 });
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('normalizes the limit, freshness and site', () => {
    expect(normalizeSearchOptions()).toEqual({ limit: 5 });
    expect(normalizeSearchOptions({ limit: 0 })).toEqual({ limit: 1 });
    expect(normalizeSearchOptions({ limit: 99 })).toEqual({ limit: 20 });
    expect(normalizeSearchOptions({ limit: 2.6 })).toEqual({ limit: 3 });
    expect(normalizeSearchOptions({ freshness: 'day' })).toEqual({ limit: 5, freshness: 'day' });
    expect(normalizeSearchOptions({ freshness: 'hour' as never })).toEqual({ limit: 5 });
    expect(normalizeSearchOptions({ site: '  Docs.Example.com  ' })).toEqual({
      limit: 5,
      site: 'docs.example.com',
    });
    expect(normalizeSearchOptions({ site: '   ' })).toEqual({ limit: 5 });
  });
});
