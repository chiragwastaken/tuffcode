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
    expect(createSearchService([])).toBeNull();
    expect(createSearchService([{ id: 'brave', key: '' }])).toBeNull();
    expect(createSearchService([{ id: '', key: 'k' }])).toBeNull();
    expect(createSearchService([{ id: '  ', key: '  ' }])).toBeNull();
  });

  it('is not offered for a provider that is not registered', () => {
    expect(createSearchService([{ id: 'google', key: 'k' }])).toBeNull();
  });

  it('offers Brave by default', () => {
    const fetchFn = vi.fn(async () => new Response('{"web":{"results":[]}}', { status: 200 }));
    const service = createSearchService([{ id: 'brave', key: 'k' }], { fetch: fetchFn });
    expect(service?.provider).toBe('brave');
  });

  it('falls through to the next provider when the first one fails', async () => {
    const first = vi.fn<SearchFn>(async () => {
      throw new Error('quota');
    });
    const second = vi.fn<SearchFn>(async () => [RESULT]);
    const registry = new SearchProviderRegistry()
      .register({ id: 'one', search: first })
      .register({ id: 'two', search: second });
    const service = createSearchService(
      [
        { id: 'one', key: 'k1' },
        { id: 'two', key: 'k2' },
      ],
      { registry },
    );
    if (service === null) throw new Error('service must exist');
    await expect(service.search('q')).resolves.toEqual([RESULT]);
    expect(service.chain).toEqual(['one', 'two']);
    expect(service.lastProvider()).toBe('two');
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('treats an empty page as a failure and asks the next provider', async () => {
    const empty = vi.fn<SearchFn>(async () => []);
    const full = vi.fn<SearchFn>(async () => [RESULT]);
    const registry = new SearchProviderRegistry()
      .register({ id: 'one', search: empty })
      .register({ id: 'two', search: full });
    const service = createSearchService(
      [
        { id: 'one', key: 'k1' },
        { id: 'two', key: 'k2' },
      ],
      { registry },
    );
    if (service === null) throw new Error('service must exist');
    await expect(service.search('q')).resolves.toEqual([RESULT]);
    expect(service.lastProvider()).toBe('two');
  });

  it('drops a candidate with no key instead of failing the whole chain', async () => {
    const only = vi.fn<SearchFn>(async () => [RESULT]);
    const registry = new SearchProviderRegistry().register({ id: 'two', search: only });
    const service = createSearchService(
      [
        { id: 'one', key: '' },
        { id: 'two', key: 'k2' },
      ],
      { registry },
    );
    expect(service?.provider).toBe('two');
    expect(service?.chain).toEqual(['two']);
  });

  it('caches by provider, query and limit and passes the key only to the provider', async () => {
    const { provider, search } = fakeProvider();
    const registry = new SearchProviderRegistry().register(provider);
    const service = createSearchService([{ id: 'fake', key: 'secret-key' }], { registry });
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
