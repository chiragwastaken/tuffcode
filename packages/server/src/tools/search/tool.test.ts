import { describe, expect, it, vi } from 'vitest';
import { createSearchCache } from './cache';
import { createSearchService, SearchProviderRegistry, type SearchService } from './registry';
import {
  createWebSearchTool,
  formatWebSearchResults,
  parseWebSearchArgs,
  searchFailure,
  WEB_SEARCH_FOOTER,
  WEB_SEARCH_MAX_BYTES,
  WEB_SEARCH_MAX_HITS,
} from './tool';
import {
  SearchProviderError,
  type SearchOptions,
  type SearchProvider,
  type SearchResult,
} from './types';

function result(index: number, overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    title: `Result ${String(index)}`,
    url: `https://example.com/${String(index)}`,
    snippet: `Snippet ${String(index)}`,
    ...overrides,
  };
}

type SearchFn = (query: string, options: SearchOptions, key: string) => Promise<SearchResult[]>;

function serviceFor(search: SearchFn, id = 'fake'): SearchService | null {
  const provider: SearchProvider = { id, search };
  const registry = new SearchProviderRegistry().register(provider);
  return createSearchService([{ id, key: 'key-sentinel' }], { registry });
}

describe('web_search tool', () => {
  it('formats numbered hits with title, URL, one-line snippet and the web_fetch pointer', async () => {
    const service = serviceFor(async () => [
      result(1, { title: '<b>Tuffcode</b>', snippet: 'An\nagent &amp; a harness' }),
      result(2),
    ]);
    if (service === null) throw new Error('service must exist');
    const tool = createWebSearchTool(service);

    const output = await tool({ query: 'tuffcode', limit: 5 });

    expect(output).toBe(
      [
        '1. Tuffcode',
        '   https://example.com/1',
        '   An agent & a harness',
        '',
        '2. Result 2',
        '   https://example.com/2',
        '   Snippet 2',
        '',
        WEB_SEARCH_FOOTER,
      ].join('\n'),
    );
    expect(output).not.toContain('key-sentinel');
  });

  it('caps the hits at ten and the text at eight kilobytes', async () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      result(index + 1, { snippet: 'word '.repeat(200) }),
    );
    const service = serviceFor(async () => many);
    if (service === null) throw new Error('service must exist');

    const output = await createWebSearchTool(service)({ query: 'q', limit: 10 });

    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(WEB_SEARCH_MAX_BYTES);
    expect(output).toContain('1. Result 1');
    expect(output).not.toContain(`${String(WEB_SEARCH_MAX_HITS + 1)}. Result`);
    expect(output.endsWith(WEB_SEARCH_FOOTER)).toBe(true);
  });

  it('keeps one oversized first hit inside the byte budget', () => {
    const output = formatWebSearchResults(
      [result(1, { title: 'x'.repeat(4000), snippet: 'y'.repeat(20000) })],
      5,
    );
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(WEB_SEARCH_MAX_BYTES);
    expect(output.endsWith(WEB_SEARCH_FOOTER)).toBe(true);
  });

  it('answers with the status on a provider error and never retries', async () => {
    const search = vi.fn<SearchFn>(async () => {
      throw new SearchProviderError('Brave', 429);
    });
    const service = serviceFor(search);
    if (service === null) throw new Error('service must exist');

    const output = await createWebSearchTool(service)({ query: 'q', limit: 5 });

    expect(output).toBe('search failed: 429 (the API quota is exhausted)');
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('names a non-quota status without the quota wording', () => {
    expect(searchFailure(new SearchProviderError('Exa', 503))).toBe('search failed: 503');
    expect(searchFailure(new Error('socket hang up'))).toBeNull();
  });

  it('clamps the limit, drops an unknown freshness and normalizes the site', () => {
    expect(parseWebSearchArgs({ query: '  tuffcode  ' })).toEqual({ query: 'tuffcode', limit: 5 });
    expect(parseWebSearchArgs({ query: 'q', limit: 99 })).toEqual({ query: 'q', limit: 10 });
    expect(parseWebSearchArgs({ query: 'q', limit: 0 })).toEqual({ query: 'q', limit: 1 });
    expect(parseWebSearchArgs({ query: 'q', freshness: 'day' })).toMatchObject({
      freshness: 'day',
    });
    expect(parseWebSearchArgs({ query: 'q', freshness: 'hour' })).not.toHaveProperty('freshness');
    expect(parseWebSearchArgs({ query: 'q', site: 'https://Docs.Example.com/a' })).toMatchObject({
      site: 'docs.example.com',
    });
    expect(() => parseWebSearchArgs({ query: ' ' })).toThrow(/required/);
    expect(() => parseWebSearchArgs({ query: 'q'.repeat(401) })).toThrow(/400/);
  });

  it('is absent when no provider or key is configured', () => {
    expect(createSearchService([])).toBeNull();
    expect(createSearchService([{ id: 'brave', key: '' }])).toBeNull();
    expect(createSearchService([{ id: '', key: 'k' }])).toBeNull();
  });

  it('reuses the cache for the same provider, query, limit, freshness and site', async () => {
    const search = vi.fn<SearchFn>(async () => [result(1)]);
    const provider: SearchProvider = { id: 'fake', search };
    const registry = new SearchProviderRegistry().register(provider);
    const service = createSearchService([{ id: 'fake', key: 'key-sentinel' }], {
      registry,
      cache: createSearchCache(),
    });
    if (service === null) throw new Error('service must exist');
    const tool = createWebSearchTool(service);

    await tool({ query: 'tuffcode', limit: 5, freshness: 'week', site: 'example.com' });
    await tool({ query: 'tuffcode', limit: 5, freshness: 'week', site: 'example.com' });
    expect(search).toHaveBeenCalledTimes(1);

    await tool({ query: 'tuffcode', limit: 5, freshness: 'week', site: 'other.com' });
    await tool({ query: 'tuffcode', limit: 5, freshness: 'day', site: 'example.com' });
    await tool({ query: 'tuffcode', limit: 6, freshness: 'week', site: 'example.com' });
    expect(search).toHaveBeenCalledTimes(4);
  });
});
