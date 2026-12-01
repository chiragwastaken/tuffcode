import { plainText } from './duckduckgo';
import {
  SearchProviderError,
  type SearchFetch,
  type SearchOptions,
  type SearchProvider,
  type SearchResult,
} from './types';

/**
 * Mojeek's no-key HTML endpoint. The markup is one `ul.results-standard` list with a
 * `a.title` per hit, which is the same shape the reference agents parse.
 */
export const MOJEEK_SEARCH_ENDPOINT = 'https://www.mojeek.com/search';
export const MOJEEK_SEARCH_TIMEOUT_MS = 15_000;

const INTERNAL_HOSTS = ['mojeek.com', 'mojeek.co.uk', 'mojeek.fr', 'mojeek.de'];

function isInternal(href: string): boolean {
  try {
    const host = new URL(href).hostname.replace(/^www\./, '');
    return INTERNAL_HOSTS.some((internal) => host === internal || host.endsWith(`.${internal}`));
  } catch {
    return true;
  }
}

/** Mojeek answers a bot with an Altcha challenge instead of results. */
export function isMojeekBlocked(html: string): boolean {
  return (
    html.includes('altcha-widget') ||
    html.includes('captcha-wrap') ||
    /sending automated queries/i.test(html)
  );
}

/** Maps the results list to hits, pairing each title with the snippet that follows it. */
export function parseMojeekHtml(html: string, limit: number): SearchResult[] {
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const items = html.split(/<li[^>]*>/).slice(1);
  for (const item of items) {
    if (results.length >= limit) break;
    const link = /<a[^>]+class="[^"]*title[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(item);
    if (link === null) continue;
    const href = (link[1] ?? '').replace(/&amp;/g, '&');
    if (href.length === 0 || isInternal(href)) continue;
    const title = plainText(link[2] ?? '');
    if (title.length === 0 || seen.has(href)) continue;
    seen.add(href);
    const snippet = /<p class="[^"]*s[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(item);
    results.push({
      title,
      url: href,
      snippet: snippet === null ? '' : plainText(snippet[1] ?? ''),
    });
  }
  return results;
}

/** Keyless Mojeek search. A challenge page becomes a 429 so the chain moves on. */
export function createMojeekProvider(
  fetchFn: SearchFetch = (input, init) => fetch(input, init),
  timeoutMs = MOJEEK_SEARCH_TIMEOUT_MS,
): SearchProvider {
  return {
    id: 'mojeek',
    async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
      const url = new URL(MOJEEK_SEARCH_ENDPOINT);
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
          throw new Error(`Mojeek search timed out after ${timeoutMs} ms`, { cause: error });
        }
        throw error;
      }
      if (!response.ok) throw new SearchProviderError('Mojeek', response.status);
      const html = await response.text();
      if (isMojeekBlocked(html)) throw new SearchProviderError('Mojeek', 429);
      return parseMojeekHtml(html, options.limit);
    },
  };
}
