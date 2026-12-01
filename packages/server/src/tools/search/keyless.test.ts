import { describe, expect, it, vi } from 'vitest';
import { createMojeekProvider, isMojeekBlocked, parseMojeekHtml } from './mojeek';
import { createEcosiaProvider, parseEcosiaHtml } from './ecosia';

const MOJEEK = `
<ul class="results-standard">
  <li>
    <h2><a class="title" href="https://tuffcode.example/docs">Tuffcode docs</a></h2>
    <p class="s">An agent that reads real files.</p>
  </li>
  <li>
    <h2><a class="title" href="https://www.mojeek.com/prefs">Preferences</a></h2>
    <p class="s">Mojeek's own page.</p>
  </li>
  <li>
    <h2><a class="title" href="https://example.org/post">Second hit</a></h2>
    <p class="s">Another snippet.</p>
  </li>
</ul>`;

const ECOSIA = `
<div>
  <article data-test-id="organic-result">
    <a href="https://tuffcode.example/docs"><span>Tuffcode docs</span></a>
    <p>An agent that reads real files.</p>
  </article>
  <article data-test-id="organic-result">
    <a href="https://www.ecosia.org/about">About Ecosia</a>
    <p>Ecosia's own page.</p>
  </article>
</div>`;

describe('keyless html providers', () => {
  it('maps Mojeek hits and drops its own links', () => {
    const results = parseMojeekHtml(MOJEEK, 5);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: 'Tuffcode docs',
      url: 'https://tuffcode.example/docs',
      snippet: 'An agent that reads real files.',
    });
    expect(results[1]?.url).toBe('https://example.org/post');
    expect(parseMojeekHtml(MOJEEK, 1)).toHaveLength(1);
  });

  it('recognizes the Mojeek challenge page', () => {
    expect(isMojeekBlocked('<altcha-widget></altcha-widget>')).toBe(true);
    expect(isMojeekBlocked(MOJEEK)).toBe(false);
  });

  it('maps Ecosia organic results and drops its own links', () => {
    const results = parseEcosiaHtml(ECOSIA, 5);
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      title: 'Tuffcode docs',
      url: 'https://tuffcode.example/docs',
      snippet: 'An agent that reads real files.',
    });
  });

  it('serves both without a key', async () => {
    const mojeek = vi.fn(async (_input: string, _init?: RequestInit) => new Response(MOJEEK));
    const ecosia = vi.fn(async (_input: string, _init?: RequestInit) => new Response(ECOSIA));
    await expect(createMojeekProvider(mojeek).search('tuffcode', { limit: 3 }, '')).resolves.toHaveLength(2);
    await expect(createEcosiaProvider(ecosia).search('tuffcode', { limit: 3 }, '')).resolves.toHaveLength(1);
  });
});
