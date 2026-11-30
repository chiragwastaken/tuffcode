import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isInside, normalizePath, resolveWithin, toLongPath } from '@tuffcode/shared';

const isWindows = process.platform === 'win32';

describe('normalizePath', () => {
  it('collapses separators and dot segments', () => {
    expect(normalizePath('a//b/../c')).toBe(join('a', 'c'));
  });

  it('leaves an extended-length prefix intact', () => {
    if (!isWindows) return;
    expect(normalizePath('\\\\?\\C:\\a\\..\\b')).toBe('\\\\?\\C:\\b');
  });
});

describe('toLongPath', () => {
  it('leaves short paths alone', () => {
    expect(toLongPath('C:\\short')).toBe('C:\\short');
  });

  it('prefixes absolute paths at or beyond 248 characters', () => {
    if (!isWindows) {
      expect(toLongPath(`/${'a'.repeat(300)}`)).toBe(`/${'a'.repeat(300)}`);
      return;
    }
    const long = `C:\\${'a'.repeat(260)}`;
    expect(toLongPath(long)).toBe(`\\\\?\\${long}`);
  });

  it('does not double-prefix and handles UNC roots', () => {
    if (!isWindows) return;
    const long = `C:\\${'a'.repeat(260)}`;
    expect(toLongPath(`\\\\?\\${long}`)).toBe(`\\\\?\\${long}`);

    const unc = `\\\\server\\share\\${'b'.repeat(250)}`;
    expect(toLongPath(unc)).toBe(`\\\\?\\UNC\\server\\share\\${'b'.repeat(250)}`);
  });

  it('never prefixes relative paths', () => {
    expect(toLongPath(`${'c'.repeat(260)}`)).toBe(`${'c'.repeat(260)}`);
  });
});

describe('isInside', () => {
  const root = resolve('root');

  it('accepts the root itself and descendants', () => {
    expect(isInside(root, root)).toBe(true);
    expect(isInside(root, join(root, 'src', 'index.ts'))).toBe(true);
  });

  it('rejects parent traversal and absolute siblings', () => {
    expect(isInside(root, join(root, '..', 'escape.txt'))).toBe(false);
    expect(isInside(root, join(dirname(root), 'sibling.txt'))).toBe(false);
    expect(isInside(root, resolve(root, '..', '..', 'elsewhere'))).toBe(false);
  });

  it('allows names that merely start with two dots', () => {
    expect(isInside(root, join(root, '..cache', 'file.txt'))).toBe(true);
  });

  it('is case-insensitive on win32', () => {
    if (!isWindows) return;
    expect(isInside('C:\\Root', 'c:\\root\\file.txt')).toBe(true);
  });
});

describe('resolveWithin', () => {
  const root = resolve('root');

  it('resolves inside paths', () => {
    expect(resolveWithin(root, join('src', 'index.ts'))).toBe(resolve(root, 'src', 'index.ts'));
    expect(resolveWithin(root, join('src', '..', 'ok.txt'))).toBe(resolve(root, 'ok.txt'));
  });

  it('throws on escape attempts', () => {
    // A backslash is a separator only on win32. On posix it is an ordinary filename
    // character, so `..\escape.txt` names a child of `root` and stays inside it.
    if (isWindows) {
      expect(() => resolveWithin(root, '..\\escape.txt')).toThrow(/escapes root/);
    } else {
      expect(resolveWithin(root, '..\\escape.txt')).toBe(resolve(root, '..\\escape.txt'));
    }
    expect(() => resolveWithin(root, '../escape.txt')).toThrow(/escapes root/);
    expect(() => resolveWithin(root, '..')).toThrow(/escapes root/);
  });
});

describe('symlink containment', () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'tuffcode-winpath-')));
    root = join(base, 'root');
    outside = join(base, 'outside');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    writeFileSync(join(root, 'src', 'ok.txt'), 'ok');
    // Junctions work on Windows without the symlink privilege; POSIX uses a directory link.
    const kind = isWindows ? 'junction' : 'dir';
    symlinkSync(outside, join(root, 'link-out'), kind);
    symlinkSync(join(root, 'src'), join(root, 'link-in'), kind);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('rejects a directory link that points outside the root', () => {
    expect(isInside(root, join(root, 'link-out'))).toBe(false);
    expect(isInside(root, join(root, 'link-out', 'secret.txt'))).toBe(false);
  });

  it('rejects a path through a directory link that points outside the root', () => {
    expect(() => resolveWithin(root, join('link-out', 'secret.txt'))).toThrow(/escapes root/);
    expect(() => resolveWithin(root, join('link-out', 'missing.txt'))).toThrow(/escapes root/);
  });

  it('accepts a directory link that resolves inside the root', () => {
    expect(isInside(root, join(root, 'link-in'))).toBe(true);
    expect(isInside(root, join(root, 'link-in', 'ok.txt'))).toBe(true);
    const resolved = resolveWithin(root, join('link-in', 'ok.txt'));
    expect(resolved).toBe(join(root, 'link-in', 'ok.txt'));
    expect(readFileSync(resolved, 'utf8')).toBe('ok');
  });

  it('accepts the root reached through a link that resolves to it', () => {
    symlinkSync(root, join(base, 'root-link'), isWindows ? 'junction' : 'dir');
    expect(isInside(join(base, 'root-link'), join(root, 'src', 'ok.txt'))).toBe(true);
    expect(isInside(join(base, 'root-link'), join(outside, 'secret.txt'))).toBe(false);
    expect(() => resolveWithin(join(base, 'root-link'), join('..', 'outside', 'secret.txt'))).toThrow(
      /escapes root/,
    );
  });

  it.runIf(!isWindows)('rejects a file link that points outside the root', () => {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'file-out.txt'), 'file');
    expect(isInside(root, join(root, 'file-out.txt'))).toBe(false);
    expect(() => resolveWithin(root, 'file-out.txt')).toThrow(/escapes root/);
  });

  it.runIf(!isWindows)('rejects a dangling link whose target would be created outside', () => {
    symlinkSync(join(outside, 'created.txt'), join(root, 'dangling.txt'), 'file');
    expect(isInside(root, join(root, 'dangling.txt'))).toBe(false);
    expect(() => resolveWithin(root, 'dangling.txt')).toThrow(/escapes root/);
  });
});
