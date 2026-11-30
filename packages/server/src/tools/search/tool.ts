import { htmlToText } from '../web-fetch.js';
import type { SearchService } from './registry.js';
import { SearchProviderError, type SearchFreshness, type SearchResult } from './types.js';

/** The tool contract: at most ten hits, at most eight kilobytes of text. */
export const WEB_SEARCH_MAX_HITS = 10;
export const WEB_SEARCH_MAX_BYTES = 8 * 1024;
export const WEB_SEARCH_MAX_QUERY_CHARS = 400;
export const WEB_SEARCH_MAX_TITLE_CHARS = 200;
export const WEB_SEARCH_MAX_SNIPPET_CHARS = 300;
export const WEB_SEARCH_FOOTER = 'Use web_fetch with a URL above to read a page.';

const FRESHNESS: readonly SearchFreshness[] = ['day', 'week', 'month', 'year'];
const NEWLINE_BYTES = 1;

export interface WebSearchInput {
  query: string;
  limit: number;
  freshness?: SearchFreshness;
  site?: string;
}

/** One line: HTML stripped, whitespace collapsed, and cut at a character budget. */
function oneLine(text: string, maxChars: number): string {
  const flat = htmlToText(text).replace(/\s+/g, ' ').trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 3))}...`;
}

/** The hostname form of a site filter: no scheme, no path, no trailing slash. */
function normalizeSite(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const withoutScheme = trimmed.replace(/^[a-z]+:\/\//i, '');
  const host = withoutScheme.split('/')[0]?.trim().toLowerCase() ?? '';
  return host.length === 0 ? undefined : host;
}

/**
 * Reads the model's arguments. The schema already bounds them, but a model can send
 * anything, so the limit is clamped and an unknown freshness is dropped instead of
 * failing the call.
 */
export function parseWebSearchArgs(args: Record<string, unknown>): WebSearchInput {
  const rawQuery = args['query'];
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  if (query.length === 0) throw new Error('query is required');
  if (query.length > WEB_SEARCH_MAX_QUERY_CHARS) {
    throw new Error(`query must be ${String(WEB_SEARCH_MAX_QUERY_CHARS)} characters or fewer`);
  }

  const rawLimit = args['limit'];
  const numeric = typeof rawLimit === 'number' ? rawLimit : Number.NaN;
  const limit = Number.isFinite(numeric)
    ? Math.min(Math.max(Math.round(numeric), 1), WEB_SEARCH_MAX_HITS)
    : 5;

  const rawFreshness = args['freshness'];
  const freshness =
    typeof rawFreshness === 'string' && FRESHNESS.includes(rawFreshness as SearchFreshness)
      ? (rawFreshness as SearchFreshness)
      : undefined;

  const rawSite = args['site'];
  const site = typeof rawSite === 'string' ? normalizeSite(rawSite) : undefined;

  const input: WebSearchInput = { query, limit };
  if (freshness !== undefined) input.freshness = freshness;
  if (site !== undefined) input.site = site;
  return input;
}

/** Cuts a string to a byte budget without splitting a multi-byte character. */
function truncateBytes(text: string, budget: number): string {
  if (Buffer.byteLength(text, 'utf8') <= budget) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}

function blockFor(index: number, result: SearchResult): string {
  const title = oneLine(result.title, WEB_SEARCH_MAX_TITLE_CHARS);
  const url = result.url.trim();
  const snippet = oneLine(result.snippet, WEB_SEARCH_MAX_SNIPPET_CHARS);
  const head = `${String(index)}. ${title}\n   ${url}`;
  return snippet.length === 0 ? head : `${head}\n   ${snippet}`;
}

/**
 * Numbered hits with title, URL and one-line snippet, then the pointer to web_fetch.
 * The body is bounded at 8 KB including the footer: hits that do not fit are dropped,
 * and a first hit too large for the budget is cut rather than dropped.
 */
export function formatWebSearchResults(results: readonly SearchResult[], limit: number): string {
  const hits = results.slice(0, Math.min(limit, WEB_SEARCH_MAX_HITS));
  if (hits.length === 0) return 'No results.';

  const footer = WEB_SEARCH_FOOTER;
  const footerGap = 2 * NEWLINE_BYTES;
  const bodyBudget = WEB_SEARCH_MAX_BYTES - Buffer.byteLength(footer, 'utf8') - footerGap;
  const blocks: string[] = [];
  let used = 0;
  for (const [index, result] of hits.entries()) {
    const block = blockFor(index + 1, result);
    const separator = blocks.length === 0 ? 0 : 2 * NEWLINE_BYTES;
    const size = Buffer.byteLength(block, 'utf8') + separator;
    if (used + size <= bodyBudget) {
      blocks.push(block);
      used += size;
      continue;
    }
    if (blocks.length === 0) {
      blocks.push(truncateBytes(block, bodyBudget));
      used = bodyBudget;
    }
    break;
  }
  return `${blocks.join('\n\n')}\n\n${footer}`;
}

/**
 * A provider error becomes the short `search failed: <status>` line. A 429 names the
 * quota, and nothing here retries: a rate limit is deterministic inside its window, so
 * a retry would burn quota without changing the answer.
 */
export function searchFailure(error: unknown): string | null {
  if (!(error instanceof SearchProviderError)) return null;
  return error.status === 429
    ? 'search failed: 429 (the API quota is exhausted)'
    : `search failed: ${String(error.status)}`;
}

/** One search call: format the hits, or answer with the provider's status. */
export function createWebSearchTool(
  service: SearchService,
): (input: WebSearchInput) => Promise<string> {
  return async (input) => {
    try {
      const results = await service.search(input.query, {
        limit: input.limit,
        ...(input.freshness === undefined ? {} : { freshness: input.freshness }),
        ...(input.site === undefined ? {} : { site: input.site }),
      });
      return formatWebSearchResults(results, input.limit);
    } catch (error) {
      const failure = searchFailure(error);
      if (failure !== null) return failure;
      throw error;
    }
  };
}
