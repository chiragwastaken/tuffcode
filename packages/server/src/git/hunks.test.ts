import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createProjectThread,
  createTestContext,
  initRepo,
  type ProjectThread,
  type TestContext,
} from '../test-support.js';
import { listCheckpoints } from './checkpoints.js';
import { applyHunks, buildPatch, parseHunks, readThreadHunks } from './hunks.js';

const MODIFY = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@ function start()',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  ' export { a, b };',
  '@@ -10,3 +11,3 @@',
  ' context',
  '-old',
  '+new',
  ' end',
  '',
].join('\n');

const ADD = [
  'diff --git a/new.txt b/new.txt',
  'new file mode 100644',
  'index 0000000..1111111',
  '--- /dev/null',
  '+++ b/new.txt',
  '@@ -0,0 +1,2 @@',
  '+one',
  '+two',
  '',
].join('\n');

const DELETE = [
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  'index 1111111..0000000',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-one',
  '-two',
  '',
].join('\n');

const RENAME = [
  'diff --git a/old/name.ts b/new/name.ts',
  'similarity index 90%',
  'rename from old/name.ts',
  'rename to new/name.ts',
  'index 1111111..2222222 100644',
  '--- a/old/name.ts',
  '+++ b/new/name.ts',
  '@@ -1,2 +1,2 @@',
  ' keep',
  '-old',
  '+new',
  '',
].join('\n');

const NO_TRAILING_NEWLINE = [
  'diff --git a/x.txt b/x.txt',
  'index 1111111..2222222 100644',
  '--- a/x.txt',
  '+++ b/x.txt',
  '@@ -1 +1 @@',
  '-old',
  '+new',
  '\\ No newline at end of file',
  '',
].join('\n');

const BINARY = [
  'diff --git a/img.png b/img.png',
  'index 1111111..2222222 100644',
  'Binary files a/img.png and b/img.png differ',
  '',
].join('\n');

describe('parseHunks', () => {
  it('parses a modified file into hunks with ranges and a section heading', () => {
    const file = parseHunks(MODIFY);

    expect(file.path).toBe('src/app.ts');
    expect(file.binary).toBe(false);
    expect(file.header).toContain('diff --git a/src/app.ts b/src/app.ts');
    expect(file.header).toContain('+++ b/src/app.ts');
    expect(file.hunks).toHaveLength(2);

    const [first, second] = file.hunks;
    expect(first).toMatchObject({
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 4,
      section: 'function start()',
    });
    expect(first?.lines[0]).toBe('@@ -1,3 +1,4 @@ function start()\n');
    expect(first?.lines).toContain('+const c = 4;\n');
    expect(second).toMatchObject({ oldStart: 10, oldLines: 3, newStart: 11, newLines: 3, section: '' });
  });

  it('gives each hunk a stable id that includes the path', () => {
    const first = parseHunks(MODIFY);
    const second = parseHunks(MODIFY);

    expect(first.hunks.map((hunk) => hunk.id)).toEqual(second.hunks.map((hunk) => hunk.id));
    for (const hunk of first.hunks) expect(hunk.id).toMatch(/^[0-9a-f]{40}$/);
    expect(new Set(first.hunks.map((hunk) => hunk.id)).size).toBe(2);

    const otherPath = parseHunks(MODIFY.replaceAll('src/app.ts', 'src/other.ts'));
    expect(otherPath.hunks[0]?.id).not.toBe(first.hunks[0]?.id);
  });

  it('defaults a missing line count to one', () => {
    const file = parseHunks(
      [
        'diff --git a/x.txt b/x.txt',
        '--- a/x.txt',
        '+++ b/x.txt',
        '@@ -5 +5 @@',
        ' context',
        '',
      ].join('\n'),
    );

    expect(file.hunks[0]).toMatchObject({ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1 });
  });

  it('parses an added file and keeps the new-file header', () => {
    const file = parseHunks(ADD);

    expect(file.path).toBe('new.txt');
    expect(file.header).toContain('new file mode 100644');
    expect(file.header).toContain('--- /dev/null');
    expect(file.hunks).toHaveLength(1);
    expect(file.hunks[0]).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 });
  });

  it('parses a deleted file', () => {
    const file = parseHunks(DELETE);

    expect(file.path).toBe('gone.txt');
    expect(file.header).toContain('deleted file mode 100644');
    expect(file.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 });
  });

  it('parses a rename and keeps both rename lines', () => {
    const file = parseHunks(RENAME);

    expect(file.path).toBe('new/name.ts');
    expect(file.header).toContain('rename from old/name.ts');
    expect(file.header).toContain('rename to new/name.ts');
    expect(file.hunks).toHaveLength(1);
  });

  it('keeps CRLF terminators in the header and the hunk lines', () => {
    const file = parseHunks(MODIFY.split('\n').join('\r\n'));

    expect(file.header.endsWith('\r\n')).toBe(true);
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) expect(line.endsWith('\r\n')).toBe(true);
    }
    expect(buildPatch(file, file.hunks)).toBe(MODIFY.split('\n').join('\r\n'));
  });

  it('keeps the no-newline marker as a hunk line', () => {
    const file = parseHunks(NO_TRAILING_NEWLINE);

    expect(file.hunks[0]?.lines).toContain('\\ No newline at end of file\n');
    expect(buildPatch(file, file.hunks)).toBe(NO_TRAILING_NEWLINE);
  });

  it('treats a binary patch as header only', () => {
    const file = parseHunks(BINARY);

    expect(file.path).toBe('img.png');
    expect(file.binary).toBe(true);
    expect(file.hunks).toEqual([]);
    expect(buildPatch(file, [])).toBe(BINARY);
  });
});

describe('buildPatch', () => {
  it('keeps the file header and only the selected hunks', () => {
    const file = parseHunks(MODIFY);
    const [first] = file.hunks;

    const patch = buildPatch(file, first === undefined ? [] : [first]);

    expect(patch).toContain('diff --git a/src/app.ts b/src/app.ts');
    expect(patch).toContain('+const c = 4;');
    expect(patch).not.toContain('-old');
    expect(patch).not.toContain('@@ -10,3 +11,3 @@');
  });

  it('round-trips every hunk', () => {
    for (const patch of [MODIFY, ADD, DELETE, RENAME, NO_TRAILING_NEWLINE]) {
      const file = parseHunks(patch);
      expect(buildPatch(file, file.hunks)).toBe(patch);
    }
  });

  it('returns just the header when nothing is selected', () => {
    const file = parseHunks(MODIFY);

    expect(buildPatch(file, [])).toBe(file.header);
  });
});

describe('hunk apply against a temp repository', () => {
  let ctx: TestContext;
  let setup: ProjectThread;
  let worktree: string;
  let guide: string;

  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: worktree, encoding: 'utf8' });

  function editTwoHunks(): void {
    const lines = readFileSync(guide, 'utf8').split('\n');
    lines[1] = 'line 2 changed';
    lines[17] = 'line 18 changed';
    writeFileSync(guide, lines.join('\n'));
  }

  async function guideHunks() {
    const files = await readThreadHunks(ctx.repos, setup.thread.id);
    const file = files.find((entry) => entry.path === 'docs/guide.md');
    if (file === undefined) throw new Error('docs/guide.md is missing from the diff');
    return file;
  }

  beforeEach(async () => {
    ctx = createTestContext();
    const repo = initRepo(join(ctx.env.root, 'hunk-repo'));
    mkdirSync(join(repo, 'docs'), { recursive: true });
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    writeFileSync(join(repo, 'docs', 'guide.md'), `${lines.join('\n')}\n`);
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'guide'], { cwd: repo });
    setup = await createProjectThread(ctx.repos, repo);
    worktree = setup.thread.worktreePath ?? '';
    guide = join(worktree, 'docs', 'guide.md');
  });

  afterEach(() => {
    ctx.dispose();
  });

  it('reads two hunks with a pre-image hash', async () => {
    editTwoHunks();

    const file = await guideHunks();

    expect(file.status).toBe('modified');
    expect(file.binary).toBe(false);
    expect(file.hunks).toHaveLength(2);
    expect(file.preImage).toMatch(/^[0-9a-f]{40}$/);
    expect(new Set(file.hunks.map((hunk) => hunk.id)).size).toBe(2);
  });

  it('stages only the selected hunk and leaves the working tree alone', async () => {
    editTwoHunks();
    const file = await guideHunks();
    const first = file.hunks[0];
    if (first === undefined) throw new Error('no first hunk');

    const result = await applyHunks(ctx.repos, {
      threadId: setup.thread.id,
      path: 'docs/guide.md',
      hunkIds: [first.id],
      action: 'stage',
      preImage: file.preImage,
    });

    expect(result.checkpointId).toBeNull();
    const staged = git(['show', ':docs/guide.md']);
    expect(staged).toContain('line 2 changed');
    expect(staged).not.toContain('line 18 changed');
    const working = readFileSync(guide, 'utf8');
    expect(working).toContain('line 2 changed');
    expect(working).toContain('line 18 changed');
    expect(git(['diff', '--name-only']).trim()).toBe('docs/guide.md');
  });

  it('discards one hunk and creates the discard checkpoint once per thread', async () => {
    editTwoHunks();
    const file = await guideHunks();
    const second = file.hunks[1];
    if (second === undefined) throw new Error('no second hunk');

    const first = await applyHunks(ctx.repos, {
      threadId: setup.thread.id,
      path: 'docs/guide.md',
      hunkIds: [second.id],
      action: 'discard',
      preImage: file.preImage,
    });
    expect(first.checkpointId).not.toBeNull();
    const afterFirst = readFileSync(guide, 'utf8');
    expect(afterFirst).toContain('line 2 changed');
    expect(afterFirst).not.toContain('line 18 changed');

    const checkpoints = listCheckpoints(ctx.repos, setup.thread.id);
    expect(checkpoints.filter((checkpoint) => checkpoint.label === 'before hunk discard')).toHaveLength(1);

    const remaining = await guideHunks();
    const only = remaining.hunks[0];
    if (only === undefined) throw new Error('no remaining hunk');
    const secondResult = await applyHunks(ctx.repos, {
      threadId: setup.thread.id,
      path: 'docs/guide.md',
      hunkIds: [only.id],
      action: 'discard',
      preImage: remaining.preImage,
    });

    expect(secondResult.checkpointId).toBeNull();
    expect(readFileSync(guide, 'utf8')).not.toContain('line 2 changed');
    expect(
      listCheckpoints(ctx.repos, setup.thread.id).filter(
        (checkpoint) => checkpoint.label === 'before hunk discard',
      ),
    ).toHaveLength(1);
  });

  it('refuses a stale pre-image and applies nothing', async () => {
    editTwoHunks();
    const file = await guideHunks();
    const first = file.hunks[0];
    if (first === undefined) throw new Error('no first hunk');

    const lines = readFileSync(guide, 'utf8').split('\n');
    lines[0] = 'line 1 changed too';
    writeFileSync(guide, lines.join('\n'));

    await expect(
      applyHunks(ctx.repos, {
        threadId: setup.thread.id,
        path: 'docs/guide.md',
        hunkIds: [first.id],
        action: 'stage',
        preImage: file.preImage,
      }),
    ).rejects.toMatchObject({ code: 'conflict' });

    expect(git(['diff', '--cached', '--name-only']).trim()).toBe('');
    expect(readFileSync(guide, 'utf8')).toContain('line 1 changed too');
  });

  it('requires confirmation before discarding an untracked file', async () => {
    writeFileSync(join(worktree, 'notes.txt'), 'hello\n');
    const files = await readThreadHunks(ctx.repos, setup.thread.id);
    const notes = files.find((entry) => entry.path === 'notes.txt');
    if (notes === undefined) throw new Error('notes.txt is missing from the diff');
    expect(notes.status).toBe('untracked');

    await expect(
      applyHunks(ctx.repos, {
        threadId: setup.thread.id,
        path: 'notes.txt',
        hunkIds: notes.hunks.map((hunk) => hunk.id),
        action: 'discard',
        preImage: notes.preImage,
      }),
    ).rejects.toMatchObject({ code: 'bad-request' });
    expect(existsSync(join(worktree, 'notes.txt'))).toBe(true);

    const result = await applyHunks(ctx.repos, {
      threadId: setup.thread.id,
      path: 'notes.txt',
      hunkIds: notes.hunks.map((hunk) => hunk.id),
      action: 'discard',
      preImage: notes.preImage,
      confirm: true,
    });

    expect(existsSync(join(worktree, 'notes.txt'))).toBe(false);
    expect(result.checkpointId).not.toBeNull();
  });

  it('refuses a hunk id that no longer exists', async () => {
    editTwoHunks();
    const file = await guideHunks();

    await expect(
      applyHunks(ctx.repos, {
        threadId: setup.thread.id,
        path: 'docs/guide.md',
        hunkIds: ['stale-id'],
        action: 'stage',
        preImage: file.preImage,
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
});
