import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parsePullRequestNumber, parseRunId, readChecks } from './checks.js';

/**
 * Cross-platform fake `gh`: a Node script run through `process.execPath`, so the same
 * fixture works on POSIX and Windows without a shell or a `.cmd` shim.
 */
const FAKE_GH = `
const mode = process.env.FAKE_GH_MODE ?? 'pass';
const argsFile = process.env.FAKE_GH_ARGS_FILE;
if (argsFile) require('node:fs').writeFileSync(argsFile, process.argv.slice(2).join(' '));
const rows = {
  pass: [{ name: 'build', state: 'SUCCESS', bucket: 'pass', link: 'https://github.com/o/r/actions/runs/123/job/1', description: '' }],
  fail: [{ name: 'test', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/123/job/2', description: '2 tests failed' }],
  pending: [{ name: 'test', state: 'PENDING', bucket: 'pending', link: 'https://github.com/o/r/actions/runs/123/job/3', description: '' }],
};
if (mode === 'noauth') {
  process.stderr.write('To get started with GitHub CLI, please run: gh auth login\\n');
  process.exit(4);
}
process.stdout.write(JSON.stringify(rows[mode] ?? []));
process.exit(mode === 'pending' ? 8 : mode === 'fail' ? 1 : 0);
`;

const directories: string[] = [];
let dir = '';
let script = '';
let argsFile = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tuffcode-gh-checks-'));
  directories.push(dir);
  script = join(dir, 'fake-gh.cjs');
  argsFile = join(dir, 'args.txt');
  writeFileSync(script, FAKE_GH, 'utf8');
});

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function options(mode: string) {
  return {
    executable: process.execPath,
    prefixArgs: [script],
    env: { ...process.env, FAKE_GH_MODE: mode, FAKE_GH_ARGS_FILE: argsFile },
  };
}

describe('readChecks', () => {
  it('parses passing checks and calls gh with the json fields', async () => {
    const result = await readChecks(dir, 42, options('pass'));

    expect(result.warning).toBeUndefined();
    expect(result.checks).toEqual([
      {
        name: 'build',
        state: 'SUCCESS',
        bucket: 'pass',
        link: 'https://github.com/o/r/actions/runs/123/job/1',
        description: '',
      },
    ]);
    expect(readFileSync(argsFile, 'utf8')).toBe(
      'pr checks 42 --json name,state,bucket,link,description',
    );
  });

  it('parses failing checks from exit 1', async () => {
    const result = await readChecks(dir, 42, options('fail'));
    expect(result.warning).toBeUndefined();
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ name: 'test', bucket: 'fail' });
  });

  it('treats exit 8 as pending data', async () => {
    const result = await readChecks(dir, 42, options('pending'));
    expect(result.warning).toBeUndefined();
    expect(result.checks[0]).toMatchObject({ state: 'PENDING', bucket: 'pending' });
  });

  it('returns one warning for an auth failure', async () => {
    const result = await readChecks(dir, 42, options('noauth'));
    expect(result.checks).toEqual([]);
    expect(result.warning).toMatch(/not authenticated/);
    expect(result.warning).toMatch(/gh auth login/);
  });

  it('returns one warning when gh is missing', async () => {
    const result = await readChecks(dir, 42, {
      executable: join(dir, 'missing-gh'),
      env: { ...process.env },
    });
    expect(result.checks).toEqual([]);
    expect(result.warning).toMatch(/not found/);
  });
});

describe('link parsing', () => {
  it('extracts the run id from an Actions URL', () => {
    expect(parseRunId('https://github.com/o/r/actions/runs/1234567890')).toBe('1234567890');
    expect(parseRunId('https://github.com/o/r/actions/runs/1234567890/job/987')).toBe('1234567890');
    expect(parseRunId('https://github.com/o/r/pull/1')).toBeNull();
    expect(parseRunId('')).toBeNull();
  });

  it('extracts the pull request number from a PR URL', () => {
    expect(parsePullRequestNumber('https://github.com/o/r/pull/42')).toBe(42);
    expect(parsePullRequestNumber('https://github.com/o/r/pull/42/files')).toBe(42);
    expect(parsePullRequestNumber('https://github.com/o/r/issues/42')).toBeNull();
    expect(parsePullRequestNumber(null)).toBeNull();
  });
});
