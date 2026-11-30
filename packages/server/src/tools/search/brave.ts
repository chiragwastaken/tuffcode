import {
  SearchProviderError,
  type SearchFreshness,
  type SearchOptions,
  type SearchProvider,
  type SearchResult,
} from './types';

/** Brave's documented web search endpoint and auth header. */
export const BRAVE_SEARCH_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
export const BRAVE_SEARCH_TIMEOUT_MS = 15_000;
export const BRAVE_MAX_COUNT = 20;

const FRESHNESS: Record<SearchFreshness, string> = {
  day: 'pd',
  week: 'pw',
  month: 'pm',
  year: 'py',
};

export type SearchFetch = (input: string, init?: RequestInit) => Promise<Response>;

interface BraveRow {
  title?: unknown;
  url?: unknown;
  description?: unknown;
  page_age?: unknown;
  age?: unknown;
}

interface BravePayload {
  web?: { results?: unknown };
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Maps Brave's `web.results` rows, skipping malformed entries and capping at `limit`. */
export function parseBravePayload(payload: unknown, limit: number): SearchResult[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const rows = (payload as BravePayload).web?.results;
  if (!Array.isArray(rows)) return [];
  const results: SearchResult[] = [];
  for (const entry of rows) {
    if (results.length >= limit) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const row = entry as BraveRow;
    const title = text(row.title);
    const url = text(row.url);
    if (title === undefined || url === undefined) continue;
    const snippet = text(row.description) ?? '';
    const date = text(row.page_age) ?? text(row.age);
    results.push(date === undefined ? { title, url, snippet } : { title, url, snippet, date });
  }
  return results;
}

/**
 * Brave web search. The subscription token travels in the header, never the URL, and a
 * non-2xx status becomes a `SearchProviderError` that names the status and the quota.
 */
export function createBraveProvider(
  fetchFn: SearchFetch = (input, init) => fetch(input, init),
  timeoutMs = BRAVE_SEARCH_TIMEOUT_MS,
): SearchProvider {
  return {
    id: 'brave',
    async search(query: string, options: SearchOptions, key: string): Promise<SearchResult[]> {
      const url = new URL(BRAVE_SEARCH_ENDPOINT);
      // Brave has no dedicated site parameter; its documented `site:` operator is part
      // of the query grammar.
      const q = options.site === undefined ? query : `site:${options.site} ${query}`;
      url.searchParams.set('q', q);
      url.searchParams.set('count', String(Math.min(Math.max(options.limit, 1), BRAVE_MAX_COUNT)));
      if (options.freshness !== undefined) {
        url.searchParams.set('freshness', FRESHNESS[options.freshness]);
      }

      // The signal covers the headers and the body. Clearing a timer after fetch
      // resolved would leave a stalled response.json() unbounded.
      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetchFn(url.toString(), {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'X-Subscription-Token': key,
          },
          signal,
        });
      } catch (error) {
        if (signal.aborted) {
          throw new Error(`Brave search timed out after ${timeoutMs} ms`, { cause: error });
        }
        throw error;
      }

      if (!response.ok) throw new SearchProviderError('Brave', response.status);
      try {
        const payload: unknown = await response.json();
        return parseBravePayload(payload, options.limit);
      } catch (error) {
        if (signal.aborted) {
          throw new Error(`Brave search timed out after ${timeoutMs} ms`, { cause: error });
        }
        throw error;
      }
    },
  };
}
