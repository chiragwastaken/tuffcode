import {
  SearchProviderError,
  type SearchFetch,
  type SearchOptions,
  type SearchProvider,
  type SearchResult,
} from './types';

/**
 * DuckDuckGo's no-key HTML endpoint. It is the free fallback: no account, no token, and
 * the query travels in the URL because there is nothing to put in a header.
 */
export const DUCKDUCKGO_SEARCH_ENDPOINT = 'https://html.duckduckgo.com/html/';
export const DUCKDUCKGO_SEARCH_TIMEOUT_MS = 15_000;

const RESULT_LINK = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
const RESULT_SNIPPET =
  /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;

/** Strips tags and decodes the entities DuckDuckGo emits in titles and snippets. */
export function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** DuckDuckGo wraps every result in `/l/?uddg=<encoded target>`; the target is the hit. */
export function realUrl(href: string): string | null {
  const trimmed = href.trim();
  if (trimmed.length === 0) return null;
  const absolute = trimmed.startsWith('//')
    ? `https:${trimmed}`
    : trimmed.startsWith('/')
      ? `https://duckduckgo.com${trimmed}`
      : trimmed;
  try {
    const url = new URL(absolute);
    const target = url.searchParams.get('uddg');
    if (target !== null && target.length > 0) {
      const decoded = new URL(target);
      return decoded.protocol === 'http:' || decoded.protocol === 'https:' ? decoded.toString() : null;
    }
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Maps a DuckDuckGo HTML page to results, pairing each link with the snippet that follows. */
export function parseDuckDuckGoHtml(html: string, limit: number): SearchResult[] {
  const snippets: string[] = [];
  for (const match of html.matchAll(RESULT_SNIPPET)) snippets.push(plainText(match[1] ?? ''));
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(RESULT_LINK)) {
    if (results.length >= limit) break;
    const url = realUrl(match[1] ?? '');
    const title = plainText(match[2] ?? '');
    if (url === null || title.length === 0 || seen.has(url)) continue;
    seen.add(url);
    const snippet = snippets[results.length] ?? '';
    results.push({ title, url, snippet });
  }
  return results;
}

/**
 * Keyless web search. A non-2xx status becomes a `SearchProviderError` like the keyed
 * providers, so the chain treats a blocked request the same way it treats a quota error.
 */
export function createDuckDuckGoProvider(
  fetchFn: SearchFetch = (input, init) => fetch(input, init),
  timeoutMs = DUCKDUCKGO_SEARCH_TIMEOUT_MS,
): SearchProvider {
  return {
    id: 'duckduckgo',
    async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
      const url = new URL(DUCKDUCKGO_SEARCH_ENDPOINT);
      const q = options.site === undefined ? query : `site:${options.site} ${query}`;
      url.searchParams.set('q', q);
      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetchFn(url.toString(), {
          method: 'GET',
          headers: {
            accept: 'text/html',
            'user-agent': 'Mozilla/5.0 (compatible; Tuffcode search)',
          },
          signal,
        });
      } catch (error) {
        if (signal.aborted) {
          throw new Error(`DuckDuckGo search timed out after ${timeoutMs} ms`, { cause: error });
        }
        throw error;
      }
      if (!response.ok) throw new SearchProviderError('DuckDuckGo', response.status);
      try {
        return parseDuckDuckGoHtml(await response.text(), options.limit);
      } catch (error) {
        if (signal.aborted) {
          throw new Error(`DuckDuckGo search timed out after ${timeoutMs} ms`, { cause: error });
        }
        throw error;
      }
    },
  };
}
