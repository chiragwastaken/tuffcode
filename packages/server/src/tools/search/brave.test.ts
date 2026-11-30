import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  BRAVE_SEARCH_ENDPOINT,
  createBraveProvider,
  parseBravePayload,
  type SearchFetch,
} from './brave';
import { SearchProviderError } from './types';

/** Recorded Brave `web/search` response, including an extra row that must be skipped. */
const RECORDED = {
  query: { original: 'tuffcode' },
  web: {
    results: [
      {
        title: 'Tuffcode on GitHub',
        url: 'https://github.com/tuffcode-net/tuffcode',
        description: 'The Tuffcode desktop coding agent.',
        page_age: '2026-11-20T10:00:00',
        age: '1 week ago',
        profile: { name: 'GitHub' },
      },
      {
        title: 'Tuffcode documentation',
        url: 'https://tuffcode.example/docs',
        description: 'Install, configure and use Tuffcode.',
        age: '2 days ago',
      },
      {
        title: 'Malformed row without a url',
        description: 'must be skipped',
      },
    ],
  },
};

const KEY = 'brave-key-sentinel';

describe('Brave search provider', () => {
  it('maps the recorded response and keeps the key out of the URL and results', async () => {
    const fetchFn = vi.fn<SearchFetch>(
      async () => new Response(JSON.stringify(RECORDED), { status: 200 }),
    );
    const provider = createBraveProvider(fetchFn);

    const results = await provider.search('tuffcode', { limit: 2, freshness: 'week' }, KEY);

    expect(results).toMatchSnapshot();
    expect(results).toHaveLength(2);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`${BRAVE_SEARCH_ENDPOINT}?q=tuffcode&count=2&freshness=pw`);
    expect(url).not.toContain(KEY);
    expect(init?.headers).toMatchObject({ 'X-Subscription-Token': KEY });
    expect(JSON.stringify(results)).not.toContain(KEY);
  });

  it('uses the documented site operator when a site filter is set', async () => {
    const fetchFn = vi.fn<SearchFetch>(
      async () => new Response(JSON.stringify(RECORDED), { status: 200 }),
    );
    const provider = createBraveProvider(fetchFn);

    await provider.search('tuffcode', { limit: 2, site: 'docs.example.com' }, KEY);

    const [url] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`${BRAVE_SEARCH_ENDPOINT}?q=site%3Adocs.example.com+tuffcode&count=2`);
  });

  it('names the status and the quota on a 429', async () => {
    const provider = createBraveProvider(async () => new Response('', { status: 429 }));

    const error = await provider.search('q', { limit: 1 }, KEY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SearchProviderError);
    expect(error).toHaveProperty('status', 429);
    expect((error as Error).message).toMatch(/status 429/);
    expect((error as Error).message).toMatch(/quota/i);
    expect((error as Error).message).not.toContain(KEY);
  });

  it('names other non-2xx statuses', async () => {
    const provider = createBraveProvider(async () => new Response('', { status: 503 }));
    await expect(provider.search('q', { limit: 1 }, KEY)).rejects.toThrow(/status 503/);
  });

  it('times out instead of waiting forever', async () => {
    const provider = createBraveProvider(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        }),
      10,
    );
    await expect(provider.search('q', { limit: 1 }, KEY)).rejects.toThrow(/timed out after 10 ms/);
  });

  it('times out while the body is still arriving after the headers', async () => {
    // A real server is needed: the timeout must cover the body stream, not just the
    // headers. The server sends the headers and a partial body, then stalls.
    let bodyTimer: NodeJS.Timeout | undefined;
    const server = createServer((_request, response) => {
      response.on('error', () => undefined);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"web":');
      bodyTimer = setTimeout(() => {
        try {
          response.end('{"results":[]}}');
        } catch {
          // The client already aborted.
        }
      }, 200);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no server port');
      const provider = createBraveProvider(
        (_input, init) => fetch(`http://127.0.0.1:${String(address.port)}/search`, init),
        20,
      );
      await expect(provider.search('q', { limit: 1 }, KEY)).rejects.toThrow(
        /timed out after 20 ms/,
      );
    } finally {
      clearTimeout(bodyTimer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it('skips malformed rows', () => {
    expect(
      parseBravePayload({ web: { results: [{ title: 'a' }, RECORDED.web.results[1]] } }, 5),
    ).toEqual([
      {
        title: 'Tuffcode documentation',
        url: 'https://tuffcode.example/docs',
        snippet: 'Install, configure and use Tuffcode.',
        date: '2 days ago',
      },
    ]);
    expect(parseBravePayload(null, 5)).toEqual([]);
    expect(parseBravePayload({ web: {} }, 5)).toEqual([]);
  });
});
