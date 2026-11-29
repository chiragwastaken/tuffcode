import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isStale, newestMtime } from './build-staleness.mjs';

test('a deletion of the newest source makes the build stale', () => {
  const root = mkdtempSync(join(tmpdir(), 'staleness-'));
  try {
    const older = join(root, 'older.ts');
    const newer = join(root, 'newer.ts');
    writeFileSync(older, 'a');
    writeFileSync(newer, 'b');
    utimesSync(older, new Date(1000), new Date(1000));
    utimesSync(newer, new Date(2000), new Date(2000));
    // The directory is older than the build, so nothing is stale yet.
    utimesSync(root, new Date(3000), new Date(3000));
    assert.equal(newestMtime(older), 1000);
    assert.equal(isStale(4000, [root]), false);

    // Deleting the newest file bumps only the directory mtime, which is after the
    // build. File mtimes alone would miss it and keep the stale artifact.
    rmSync(newer);
    utimesSync(root, new Date(5000), new Date(5000));
    assert.equal(newestMtime(older), 1000);
    assert.equal(isStale(4000, [root]), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a directory with only an old file is current', () => {
  const root = mkdtempSync(join(tmpdir(), 'staleness-'));
  try {
    const file = join(root, 'old.ts');
    writeFileSync(file, 'a');
    utimesSync(file, new Date(1000), new Date(1000));
    utimesSync(root, new Date(1000), new Date(1000));
    assert.equal(isStale(2000, [root]), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
