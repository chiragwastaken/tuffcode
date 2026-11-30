/** Freshness windows a search provider may support. */
export type SearchFreshness = 'day' | 'week' | 'month' | 'year';

export interface SearchOptions {
  limit: number;
  freshness?: SearchFreshness;
  /** Restrict hits to one hostname, without a scheme or path. */
  site?: string;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

/** The fetch seam both providers share; a test passes a stub. */
export type SearchFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * One web search backend. The key is passed per call, never stored on the provider, so it
 * cannot end up in a cache key, a result, or a log line.
 */
export interface SearchProvider {
  readonly id: string;
  search(query: string, options: SearchOptions, key: string): Promise<SearchResult[]>;
}

/** A provider answered with a non-2xx status. The message names the provider and status. */
export class SearchProviderError extends Error {
  readonly status: number;

  constructor(provider: string, status: number) {
    super(
      status === 429
        ? `${provider} search failed with status 429: the API quota is exhausted.`
        : `${provider} search failed with status ${status}.`,
    );
    this.name = 'SearchProviderError';
    this.status = status;
  }
}
