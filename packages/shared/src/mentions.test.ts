import { describe, expect, it } from 'vitest';
import {
  formatMention,
  isMentionPathValid,
  normalizeMentionPath,
  parseMentionTokens,
} from './mentions';

describe('mention collisions', () => {
  it('ignores an email address', () => {
    expect(parseMentionTokens('mail user@example.com now')).toEqual([]);
  });

  it('reads a leading decorator-shaped word as a mention but not inside a word', () => {
    expect(parseMentionTokens('@Component')).toEqual([
      { start: 0, end: 10, path: 'Component', folder: false },
    ]);
    expect(parseMentionTokens('foo@Component')).toEqual([]);
  });

  it('reads a scoped package path as one mention', () => {
    expect(parseMentionTokens('@scope/pkg')).toEqual([
      { start: 0, end: 10, path: 'scope/pkg', folder: false },
    ]);
  });
});

describe('parseMentionTokens', () => {
  it('requires the at sign at the start, after whitespace, or after an opening paren', () => {
    expect(parseMentionTokens('@a.ts')).toHaveLength(1);
    expect(parseMentionTokens('see @a.ts')).toHaveLength(1);
    expect(parseMentionTokens('(@a.ts)')).toHaveLength(1);
    expect(parseMentionTokens('x@a.ts')).toEqual([]);
    expect(parseMentionTokens('[@a.ts]')).toEqual([]);
  });

  it('records the start and exclusive end of every token', () => {
    expect(parseMentionTokens('see @a.ts, then @b.ts')).toEqual([
      { start: 4, end: 9, path: 'a.ts', folder: false },
      { start: 16, end: 21, path: 'b.ts', folder: false },
    ]);
  });

  it('parses both range forms and keeps the path', () => {
    expect(parseMentionTokens('@src/app.ts:12-40')).toEqual([
      { start: 0, end: 17, path: 'src/app.ts', folder: false, range: { start: 12, end: 40 } },
    ]);
    expect(parseMentionTokens('@src/app.ts#L12-L40')).toEqual([
      { start: 0, end: 19, path: 'src/app.ts', folder: false, range: { start: 12, end: 40 } },
    ]);
  });

  it('marks a trailing slash as a folder', () => {
    expect(parseMentionTokens('@src/components/')).toEqual([
      { start: 0, end: 16, path: 'src/components', folder: true },
    ]);
  });

  it('normalizes Windows separators', () => {
    expect(parseMentionTokens('@src\\app.ts')).toEqual([
      { start: 0, end: 11, path: 'src/app.ts', folder: false },
    ]);
    expect(parseMentionTokens('@src\\components\\')).toEqual([
      { start: 0, end: 16, path: 'src/components', folder: true },
    ]);
  });

  it('leaves a sentence period outside the mention and keeps interior dots', () => {
    expect(parseMentionTokens('see @src/app.ts.')).toEqual([
      { start: 4, end: 15, path: 'src/app.ts', folder: false },
    ]);
    expect(parseMentionTokens('@src/app.v2.ts')).toEqual([
      { start: 0, end: 14, path: 'src/app.v2.ts', folder: false },
    ]);
    expect(parseMentionTokens('@src/app.ts...')).toEqual([
      { start: 0, end: 11, path: 'src/app.ts', folder: false },
    ]);
  });

  it('keeps a hash that is part of the path', () => {
    expect(parseMentionTokens('@src/my-file#2.ts')).toEqual([
      { start: 0, end: 17, path: 'src/my-file#2.ts', folder: false },
    ]);
  });

  it('rejects absolute paths and parent traversal', () => {
    expect(parseMentionTokens('@/etc/passwd')).toEqual([]);
    expect(parseMentionTokens('@../secret')).toEqual([]);
    expect(parseMentionTokens('@src/../secret')).toEqual([]);
    expect(parseMentionTokens('@')).toEqual([]);
  });
});

describe('isMentionPathValid', () => {
  it('accepts relative paths and rejects escapes', () => {
    expect(isMentionPathValid('src/app.ts')).toBe(true);
    expect(isMentionPathValid('C:/work/app.ts')).toBe(false);
    expect(isMentionPathValid('/etc/passwd')).toBe(false);
    expect(isMentionPathValid('src/../app.ts')).toBe(false);
    expect(isMentionPathValid('')).toBe(false);
  });
});

describe('normalizeMentionPath', () => {
  it('uses forward slashes', () => {
    expect(normalizeMentionPath('src\\app.ts')).toBe('src/app.ts');
    expect(normalizeMentionPath('src/app.ts')).toBe('src/app.ts');
  });
});

describe('formatMention', () => {
  it('builds the canonical text the parser reads back', () => {
    expect(formatMention({ path: 'src/app.ts', range: { start: 12, end: 40 } })).toBe(
      '@src/app.ts:12-40',
    );
    expect(formatMention({ path: 'src', folder: true })).toBe('@src/');
  });

  it('round-trips through the parser', () => {
    const [token] = parseMentionTokens('@src/app.ts:12-40');
    expect(token).toBeDefined();
    if (token === undefined) return;
    expect(formatMention(token)).toBe('@src/app.ts:12-40');
  });
});
