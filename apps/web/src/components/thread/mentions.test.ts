import { describe, expect, it, vi } from 'vitest';
import { parseMentionTokens } from '../../../../../packages/shared/src/mentions';
import {
  MENTION_RESULT_LIMIT,
  insertMention,
  loadMentionFiles,
  mentionCandidates,
  mentionQueryAt,
  rankMentionPalette,
  rankMentionPaths,
  readRecentMentions,
  rememberMention,
  type MentionCandidate,
  type MentionStorage,
} from './mentions';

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

describe('mentionQueryAt', () => {
  it('opens only at a mention boundary', () => {
    expect(mentionQueryAt('@src', 4)).toEqual({ start: 0, end: 4, query: 'src' });
    expect(mentionQueryAt('see @src', 8)).toEqual({ start: 4, end: 8, query: 'src' });
    expect(mentionQueryAt('(@src', 5)).toEqual({ start: 1, end: 5, query: 'src' });
    expect(mentionQueryAt('user@example.com', 16)).toBeNull();
    expect(mentionQueryAt('foo@Component', 13)).toBeNull();
  });

  it('keeps the palette closed away from the end of the typed path', () => {
    expect(mentionQueryAt('@src/app.ts', 4)).toBeNull();
    expect(mentionQueryAt('@src and more', 13)).toBeNull();
    expect(mentionQueryAt('@a.ts:12-40', 12)).toBeNull();
    expect(mentionQueryAt('no mention', 10)).toBeNull();
  });

  it('reads a bare at sign and a folder query', () => {
    expect(mentionQueryAt('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(mentionQueryAt('@src/', 5)).toEqual({ start: 0, end: 5, query: 'src/' });
  });
});

describe('insertMention', () => {
  it('replaces the query and leaves the caret after the mention', () => {
    expect(
      insertMention('ask @sr', { start: 4, end: 7, query: 'sr' }, { path: 'src/app.ts' }),
    ).toEqual({ text: 'ask @src/app.ts ', caret: 16 });
  });

  it('does not add a second space before existing whitespace', () => {
    expect(
      insertMention('see @ap now', { start: 4, end: 7, query: 'ap' }, { path: 'src/app.ts' }),
    ).toEqual({ text: 'see @src/app.ts now', caret: 15 });
  });

  it('keeps a folder open and inserts a range with a space', () => {
    expect(
      insertMention('@sr', { start: 0, end: 3, query: 'sr' }, { path: 'src', folder: true }),
    ).toEqual({ text: '@src/', caret: 5 });
    expect(
      insertMention(
        '@app',
        { start: 0, end: 4, query: 'app' },
        { path: 'src/app.ts', range: { start: 12, end: 40 } },
      ),
    ).toEqual({ text: '@src/app.ts:12-40 ', caret: 18 });
  });
});

describe('mentionCandidates and rankMentionPalette', () => {
  const paths = ['src/app.ts', 'src/apple.ts', 'apps/web/src/index.ts'];

  it('derives folders from file paths and marks them', () => {
    expect(
      mentionCandidates(paths).map((entry) => `${entry.folder ? 'dir' : 'file'}:${entry.path}`),
    ).toEqual([
      'file:src/app.ts',
      'dir:src',
      'file:src/apple.ts',
      'file:apps/web/src/index.ts',
      'dir:apps',
      'dir:apps/web',
      'dir:apps/web/src',
    ]);
  });

  it('keeps the ranker as the only ordering source and keeps the folder flag', () => {
    const entries = mentionCandidates(paths, new Map([['apps/web/src/index.ts', 100]]));

    const ranked = rankMentionPalette('app', entries);

    expect(ranked.map((entry) => entry.path)).toEqual(
      rankMentionPaths('app', entries).map((candidate) => candidate.path),
    );
    expect(ranked.every((entry) => entries.some((source) => source.path === entry.path))).toBe(
      true,
    );
    expect(rankMentionPalette('index', entries)[0]?.path).toBe('apps/web/src/index.ts');
    expect(
      rankMentionPalette('app', entries)
        .filter((entry) => entry.folder)
        .map((entry) => entry.path),
    ).toEqual(['apps', 'apps/web', 'apps/web/src']);
  });

  it('shows a recent file first for a bare at sign', () => {
    const entries = mentionCandidates(['src/a.ts', 'src/b.ts'], new Map([['src/b.ts', 50]]));

    expect(rankMentionPalette('', entries).map((entry) => entry.path)).toEqual([
      'src/b.ts',
      'src',
      'src/a.ts',
    ]);
  });

  it('caps the palette at eight rows', () => {
    const many = mentionCandidates(
      Array.from({ length: 12 }, (_unused, index) => `src/app/f${String(index).padStart(2, '0')}.ts`),
    );

    expect(rankMentionPalette('app', many)).toHaveLength(MENTION_RESULT_LIMIT);
  });
});

describe('recent mentions', () => {
  function memoryStorage(initial: string | null = null): MentionStorage & { raw: string | null } {
    const store = {
      raw: initial,
      getItem: () => store.raw,
      setItem: (_key: string, value: string) => {
        store.raw = value;
      },
    };
    return store;
  }

  it('remembers picks newest first and survives a round trip', () => {
    const store = memoryStorage();

    rememberMention('src/a.ts', store, 100);
    const recent = rememberMention('src/b.ts', store, 200);

    expect([...recent.entries()]).toEqual([
      ['src/b.ts', 200],
      ['src/a.ts', 100],
    ]);
    expect([...readRecentMentions(store).entries()]).toEqual([
      ['src/b.ts', 200],
      ['src/a.ts', 100],
    ]);
  });

  it('ignores malformed storage', () => {
    expect(readRecentMentions(memoryStorage('not json')).size).toBe(0);
    expect(readRecentMentions(memoryStorage('[]')).size).toBe(0);
  });

  it('trims to the newest 32 picks', () => {
    const store = memoryStorage();
    let recent = new Map<string, number>();
    for (let index = 0; index < 40; index += 1) {
      recent = rememberMention(`src/f${String(index)}.ts`, store, index);
    }

    expect(recent.size).toBe(32);
    expect(recent.has('src/f39.ts')).toBe(true);
    expect(recent.has('src/f0.ts')).toBe(false);
  });
});

describe('loadMentionFiles', () => {
  it('reads the tree once per thread and keeps the truncated flag', async () => {
    const request = vi.fn(async () => ({ paths: ['src/a.ts'], truncated: true }));
    const rpc = { request } as unknown as Parameters<typeof loadMentionFiles>[0];

    const first = await loadMentionFiles(rpc, 'thr_files_1');
    const second = await loadMentionFiles(rpc, 'thr_files_1');

    expect(first).toEqual({ paths: ['src/a.ts'], truncated: true });
    expect(second).toBe(first);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('files.tree', { threadId: 'thr_files_1' });
  });
});

describe('mention chips', () => {
  it('derive from the draft and disappear when the text is deleted', () => {
    const draft = 'fix @src/app.ts:12-40 and @src/ please';
    const chips = parseMentionTokens(draft).map(
      (token) =>
        `${token.path}${token.folder ? '/' : ''}${
          token.range === undefined ? '' : `:${String(token.range.start)}-${String(token.range.end)}`
        }`,
    );

    expect(chips).toEqual(['src/app.ts:12-40', 'src/']);
    expect(parseMentionTokens('fix  and  please')).toEqual([]);
  });
});
