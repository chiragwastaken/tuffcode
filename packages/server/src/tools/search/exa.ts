import {
  SearchProviderError,
  type SearchFetch,
  type SearchFreshness,
  type SearchOptions,
  type SearchProvider,
  type SearchResult,
} from './types';

/**
 * Exa's documented search endpoint. The key travels in `x-api-key`, and the recorded
 * response is `{ results: [{ title, url, text, publishedDate? }] }`.
 * Docs: https://exa.ai/docs/reference/search
 */
export const EXA_SEARCH_ENDPOINT = 'https://api.exa.ai/search';
export const EXA_SEARCH_TIMEOUT_MS = 15_000;
export const EXA_MAX_RESULTS = 100;
export const EXA_SNIPPET_CHARS = 300;

/** Exa filters freshness with an ISO lower bound on the published date. */
const FRESHNESS_DAYS: Record<SearchFreshness, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

const DAY_MS = 24 * 60 * 60 * 1000;

interface ExaRow {
  title?: unknown;
  url?: unknown;
  text?: unknown;
  highlights?: unknown;
  publishedDate?: unknown;
}

interface ExaPayload {
  results?: unknown;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function firstHighlight(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    const line = text(entry);
    if (line !== undefined) return line;
  }
  return undefined;
}

/** Maps Exa's `results` rows, skipping malformed entries and capping at `limit`. */
export function parseExaPayload(payload: unknown, limit: number): SearchResult[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const rows = (payload as ExaPayload).results;
  if (!Array.isArray(rows)) return [];
  const results: SearchResult[] = [];
  for (const entry of rows) {
    if (results.length >= limit) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const row = entry as ExaRow;
    const title = text(row.title);
    const url = text(row.url);
    if (title === undefined || url === undefined) continue;
    const snippet = text(row.text) ?? firstHighlight(row.highlights) ?? '';
    const date = text(row.publishedDate);
    results.push(date === undefined ? { title, url, snippet } : { title, url, snippet, date });
  }
  return results;
}

/** The ISO lower bound for a freshness window, measured back from `now`. */
export function exaFreshnessBound(freshness: SearchFreshness, now: number): string {
  return new Date(now - FRESHNESS_DAYS[freshness] * DAY_MS).toISOString();
}

/**
 * Exa web search. `type: 'lite'` is the low-cost mode and accepts the domain and date
 * filters used here; `contents.text` gives the snippet without a second request.
 */
export function createExaProvider(
  fetchFn: SearchFetch = (input, init) => fetch(input, init),
  timeoutMs = EXA_SEARCH_TIMEOUT_MS,
  now: () => number = Date.now,
): SearchProvider {
  return {
    id: 'exa',
    async search(query: string, options: SearchOptions, key: string): Promise<SearchResult[]> {
      const body: Record<string, unknown> = {
        query,
        numResults: Math.min(Math.max(options.limit, 1), EXA_MAX_RESULTS),
        type: 'lite',
        contents: { text: { maxCharacters: EXA_SNIPPET_CHARS } },
      };
      if (options.site !== undefined) body['includeDomains'] = [options.site];
      if (options.freshness !== undefined) {
        body['startPublishedDate'] = exaFreshnessBound(options.freshness, now());
      }

      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetchFn(EXA_SEARCH_ENDPOINT, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-api-key': key,
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (error) {
        if (signal.aborted) {
          throw new Error(`Exa search timed out after ${timeoutMs} ms`, { cause: error });
        }
        throw error;
      }

      if (!response.ok) throw new SearchProviderError('Exa', response.status);
      try {
        const payload: unknown = await response.json();
        return parseExaPayload(payload, options.limit);
      } catch (error) {
        if (signal.aborted) {
          throw new Error(`Exa search timed out after ${timeoutMs} ms`, { cause: error });
        }
        throw error;
      }
    },
  };
}
