import { describe, expect, it, vi } from 'vitest';
import {
  createDuckDuckGoProvider,
  parseDuckDuckGoHtml,
  plainText,
  realUrl,
} from './duckduckgo';
import type { SearchOptions } from './types';

const PAGE = `
<div class="result results_links">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ftuffcode.example%2Fdocs&amp;rut=abc">Tuffcode <b>docs</b></a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ftuffcode.example%2Fdocs">An agent that reads <b>real</b> files &amp; runs commands.</a>
</div>
<div class="result results_links">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="https://example.org/post">Second &quot;hit&quot;</a>
  </h2>
  <a class="result__snippet" href="https://example.org/post">Another snippet.</a>
</div>
`;

describe('duckduckgo provider', () => {
  it('unwraps the redirect and decodes the entities', () => {
    expect(realUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2Fx&rut=1')).toBe(
      'https://a.example/x',
    );
    expect(realUrl('https://b.example/y')).toBe('https://b.example/y');
    expect(realUrl('javascript:alert(1)')).toBeNull();
    expect(plainText('a <b>b</b> &amp; c')).toBe('a b & c');
  });

  it('pairs each link with its snippet and caps at the limit', () => {
    const results = parseDuckDuckGoHtml(PAGE, 5);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: 'Tuffcode docs',
      url: 'https://tuffcode.example/docs',
      snippet: 'An agent that reads real files & runs commands.',
    });
    expect(results[1]?.title).toBe('Second "hit"');
    expect(parseDuckDuckGoHtml(PAGE, 1)).toHaveLength(1);
  });

  it('searches without a key and turns a non-2xx into a provider error', async () => {
    const ok = vi.fn(async (_input: string, _init?: RequestInit) => new Response(PAGE, { status: 200 }));
    const provider = createDuckDuckGoProvider(ok);
    const options: SearchOptions = { limit: 3 };
    await expect(provider.search('tuffcode', options, '')).resolves.toHaveLength(2);
    const url = String(ok.mock.calls[0]?.[0]);
    expect(url).toContain('q=tuffcode');
    expect(url).not.toContain('key');

    const blocked = vi.fn(async (_input: string, _init?: RequestInit) => new Response('', { status: 429 }));
    await expect(
      createDuckDuckGoProvider(blocked).search('x', { limit: 3 }, ''),
    ).rejects.toThrow(/DuckDuckGo search failed with status 429/);
  });
});
