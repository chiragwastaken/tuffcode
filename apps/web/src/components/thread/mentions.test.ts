import { describe, expect, it } from 'vitest';
import { MENTION_RESULT_LIMIT, rankMentionPaths, type MentionCandidate } from './mentions';

function ranked(query: string, candidates: readonly MentionCandidate[]): string[] {
  return rankMentionPaths(query, candidates).map((candidate) => candidate.path);
}

describe('rankMentionPaths', () => {
  it('prefers a basename prefix over a segment-only match', () => {
    expect(
      ranked('app', [{ path: 'src/application/index.ts' }, { path: 'src/app.ts' }]),
    ).toEqual(['src/app.ts', 'src/application/index.ts']);
  });

  it('prefers a segment boundary over a match inside a segment', () => {
    expect(
      ranked('app', [{ path: 'src/wrapper.ts' }, { path: 'src/app/index.ts' }]),
    ).toEqual(['src/app/index.ts', 'src/wrapper.ts']);
  });

  it('breaks a tie by recency and then by path without folding case', () => {
    expect(
      ranked('app', [
        { path: 'src/app/b.ts', lastUsedAt: 100 },
        { path: 'src/app/A.ts', lastUsedAt: 200 },
        { path: 'src/app/c.ts' },
      ]),
    ).toEqual(['src/app/A.ts', 'src/app/b.ts', 'src/app/c.ts']);
  });

  it('does not fold case', () => {
    expect(ranked('app', [{ path: 'src/App.ts' }])).toEqual([]);
    expect(ranked('App', [{ path: 'src/App.ts' }])).toEqual(['src/App.ts']);
  });

  it('uses the path as the deterministic tie-break', () => {
    expect(
      ranked('app', [
        { path: 'src/app/z.ts' },
        { path: 'src/app/A.ts' },
        { path: 'src/app/m.ts' },
      ]),
    ).toEqual(['src/app/A.ts', 'src/app/m.ts', 'src/app/z.ts']);
  });

  it('orders an empty query by recency and then path', () => {
    expect(
      ranked('', [
        { path: 'src/b.ts' },
        { path: 'src/a.ts', lastUsedAt: 50 },
        { path: 'src/c.ts', lastUsedAt: 10 },
      ]),
    ).toEqual(['src/a.ts', 'src/c.ts', 'src/b.ts']);
  });

  it('treats a trailing slash as a folder prefix', () => {
    expect(
      ranked('src/', [{ path: 'apps/web/src/x.ts' }, { path: 'src/app.ts' }]),
    ).toEqual(['src/app.ts']);
  });

  it('normalizes candidate separators before ranking', () => {
    expect(ranked('app', [{ path: 'src\\app.ts' }])).toEqual(['src/app.ts']);
  });

  it('returns at most eight rows', () => {
    const candidates = Array.from({ length: 12 }, (_unused, index) => ({
      path: `src/app/f${String(index).padStart(2, '0')}.ts`,
    }));

    expect(MENTION_RESULT_LIMIT).toBe(8);
    expect(rankMentionPaths('app', candidates)).toHaveLength(8);
  });
});
