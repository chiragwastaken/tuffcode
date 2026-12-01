import { plainText } from './duckduckgo';
import {
  SearchProviderError,
  type SearchFetch,
  type SearchOptions,
  type SearchProvider,
  type SearchResult,
} from './types';

/**
 * Ecosia's no-key HTML endpoint. Each organic hit is an `article` with
 * `data-test-id="organic-result"`, the same marker the reference agents parse.
 */
export const ECOSIA_SEARCH_ENDPOINT = 'https://www.ecosia.org/search';
export const ECOSIA_SEARCH_TIMEOUT_MS = 15_000;

function isInternal(href: string): boolean {
  try {
    const host = new URL(href).hostname.replace(/^www\./, '');
    return host === 'ecosia.org' || host.endsWith('.ecosia.org');
  } catch {
    return true;
  }
}

/** Maps the organic results to hits, skipping Ecosia's own links and duplicates. */
export function parseEcosiaHtml(html: string, limit: number): SearchResult[] {
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const articles = html.split('data-test-id="organic-result"').slice(1);
  for (const article of articles) {
    if (results.length >= limit) break;
    const link = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(article);
    if (link === null) continue;
    const href = (link[1] ?? '').replace(/&amp;/g, '&');
    if (href.length === 0 || isInternal(href) || seen.has(href)) continue;
    const title = plainText(link[2] ?? '');
    if (title.length === 0) continue;
    seen.add(href);
    const snippet = /<p[^>]*>([\s\S]*?)<\/p>/.exec(article);
    results.push({
      title,
      url: href,
      snippet: snippet === null ? '' : plainText(snippet[1] ?? ''),
    });
  }
  return results;
}

/** Keyless Ecosia search. A challenge page becomes a 429 so the chain moves on. */
export function createEcosiaProvider(
  fetchFn: SearchFetch = (input, init) => fetch(input, init),
  timeoutMs = ECOSIA_SEARCH_TIMEOUT_MS,
): SearchProvider {
  return {
    id: 'ecosia',
    async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
      const url = new URL(ECOSIA_SEARCH_ENDPOINT);
      const q = options.site === undefined ? query : `site:${options.site} ${query}`;
      url.searchParams.set('q', q);
      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetchFn(url.toString(), {
          method: 'GET',
          headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; Tuffcode search)' },
          signal,
        });
      } catch (error) {
        if (signal.aborted) {
          throw new Error(`Ecosia search timed out after ${timeoutMs} ms`, { cause: error });
        }
        throw error;
      }
      if (!response.ok) throw new SearchProviderError('Ecosia', response.status);
      const html = await response.text();
      if (!html.includes('data-test-id="organic-result"')) {
        // A page without the marker is a challenge or a layout change, not zero hits.
        if (/captcha|challenge|automated/i.test(html)) throw new SearchProviderError('Ecosia', 429);
        return [];
      }
      return parseEcosiaHtml(html, options.limit);
    },
  };
}
