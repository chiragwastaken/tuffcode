import { describe, expect, it, vi } from 'vitest';
import { createExaProvider, EXA_SEARCH_ENDPOINT, exaFreshnessBound, parseExaPayload } from './exa';
import { SearchProviderError, type SearchFetch } from './types';

/**
 * One real Exa `/search` response, recorded with `type: "lite"` and
 * `contents.text.maxCharacters: 300`. The provider's title contains one U+2013, which
 * this repository forbids in tracked text, so it is normalized to a hyphen here; every
 * other byte is as recorded.
 */
const RECORDED = {
  requestId: '1d1401449b1302421fea40ad1cb790ba',
  resolvedSearchType: '',
  results: [
    {
      id: 'https://news.ycombinator.com/item?id=50680216',
      title:
        'Tuffcode open source harness remembers what you do - Memory and Council | Hacker News',
      url: 'https://news.ycombinator.com/item?id=50680216',
      text: 'Tuffcode open source harness remembers what you do - Memory and Council | Hacker News\n\nTuffcode open source harness remembers what you do - Memory and Council\n\n1 point by holosticwave 54 minutes ago | past | favorite | discuss\n\nWe have made Tuffcode. I used to keep switching between two or three har',
    },
    {
      id: 'https://ainews.leverageai.com.au/case/tuffcode-memory-council-agent-harness',
      title: 'tuffcode-memory-council-agent-harness · ainews radar',
      url: 'https://ainews.leverageai.com.au/case/tuffcode-memory-council-agent-harness',
      publishedDate: '2026-11-29T00:00:00.000Z',
      text: 'tuffcode-memory-council-agent-harness · ainews radar\n\n📡 AINEWS RADAR 2026-11-29 02:09 UTC\n\n# Tuffcode creator describes open-source harness with persistent memory and agent council\n\n## What is this?\n\nTuffcode is presented by its maker as an open-source coding-agent harness, but the supplied evidenc',
    },
    {
      id: 'https://aihotradar.com/items/9913513e-49ee-4b0e-bae1-145dd9f571f3',
      title: '开源工具 Tuffcode 发布：主打多智能体记忆与协作流程 | AI 热点雷达',
      url: 'https://aihotradar.com/items/9913513e-49ee-4b0e-bae1-145dd9f571f3',
      publishedDate: '2026-11-28T17:57:57.000Z',
      text: '开源工具 Tuffcode 发布：主打多智能体记忆与协作流程 | AI 热点雷达\n\n# 开源工具 Tuffcode 发布：主打多智能体记忆与协作流程\n\n原标题：Tuffcode open source harness remembers what you do - Memory and Council\n\n## 导读\n\n作者在介绍开源工具Tuffcode时提到，该项目大部分工作由DeepSeek V4.1 1017完成，累计消耗约60亿token。\n\n值得看的原因：适合关注 AI Agent 工作流与多智能体架构的开发者，可参考其主/子智能体通信机制及记忆管理思路。\n\n导读由 AI 根据原文写成',
      image:
        'https://aihotradar.com/items/9913513e-49ee-4b0e-bae1-145dd9f571f3/opengraph-image?352d655f0d1bab59',
    },
  ],
  searchTime: 102.1,
  costDollars: { total: 0.004, search: { neural: 0.004 } },
};

const KEY = 'exa-key-sentinel';

describe('Exa search provider', () => {
  it('maps the recorded response and keeps the key out of the URL, body and results', async () => {
    const fetchFn = vi.fn<SearchFetch>(
      async () => new Response(JSON.stringify(RECORDED), { status: 200 }),
    );
    const provider = createExaProvider(fetchFn, 15_000, () => Date.parse('2026-11-29T12:00:00Z'));

    const results = await provider.search('tuffcode', { limit: 3 }, KEY);

    expect(results).toMatchSnapshot();
    expect(results).toHaveLength(3);
    expect(results[1]).toMatchObject({
      title: 'tuffcode-memory-council-agent-harness · ainews radar',
      date: '2026-11-29T00:00:00.000Z',
    });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(EXA_SEARCH_ENDPOINT);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({ 'x-api-key': KEY });
    expect(String(init?.body)).not.toContain(KEY);
    expect(JSON.stringify(results)).not.toContain(KEY);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      query: 'tuffcode',
      numResults: 3,
      type: 'lite',
      contents: { text: { maxCharacters: 300 } },
    });
  });

  it('maps site and freshness onto the documented filters', async () => {
    const fetchFn = vi.fn<SearchFetch>(
      async () => new Response(JSON.stringify(RECORDED), { status: 200 }),
    );
    const provider = createExaProvider(fetchFn, 15_000, () => Date.parse('2026-11-29T12:00:00Z'));

    await provider.search(
      'tuffcode',
      { limit: 2, site: 'news.ycombinator.com', freshness: 'week' },
      KEY,
    );

    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toMatchObject({
      includeDomains: ['news.ycombinator.com'],
      startPublishedDate: '2026-11-22T12:00:00.000Z',
    });
    expect(exaFreshnessBound('day', Date.parse('2026-11-29T12:00:00Z'))).toBe(
      '2026-11-28T12:00:00.000Z',
    );
    expect(exaFreshnessBound('year', Date.parse('2026-11-29T12:00:00Z'))).toBe(
      '2025-11-29T12:00:00.000Z',
    );
  });

  it('names the status and the quota on a 429', async () => {
    const provider = createExaProvider(async () => new Response('', { status: 429 }));

    const error = await provider.search('q', { limit: 1 }, KEY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SearchProviderError);
    expect(error).toHaveProperty('status', 429);
    expect((error as Error).message).toMatch(/status 429/);
    expect((error as Error).message).toMatch(/quota/i);
    expect((error as Error).message).not.toContain(KEY);
  });

  it('times out instead of waiting forever', async () => {
    const provider = createExaProvider((_url, init) => {
      const pending = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => pending.reject(new Error('aborted')));
      return pending.promise;
    }, 10);
    await expect(provider.search('q', { limit: 1 }, KEY)).rejects.toThrow(/timed out after 10 ms/);
  });

  it('skips malformed rows and handles a missing result list', () => {
    expect(
      parseExaPayload(
        {
          results: [
            { title: 'no url' },
            { title: 'ok', url: 'https://example.com', highlights: ['first', 'second'] },
          ],
        },
        5,
      ),
    ).toEqual([{ title: 'ok', url: 'https://example.com', snippet: 'first' }]);
    expect(parseExaPayload(null, 5)).toEqual([]);
    expect(parseExaPayload({ results: 'nope' }, 5)).toEqual([]);
  });
});
