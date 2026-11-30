import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const SCRIPT_FILES = ['bench-memory.mjs', 'bench-memory-budget.mjs', 'bench-memory-probe.mjs'];

let staged;

afterEach(() => {
  if (staged !== undefined) rmSync(staged, { recursive: true, force: true });
  staged = undefined;
});

/**
 * Copies the bench scripts into a throwaway tree with a tiny built renderer, so the
 * check exits on the sample alone instead of depending on this checkout's dist.
 */
function stage() {
  const root = mkdtempSync(join(tmpdir(), 'bench-memory-check-'));
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'apps', 'web', 'dist', 'assets'), { recursive: true });
  for (const file of SCRIPT_FILES) {
    copyFileSync(join(scriptDir, file), join(root, 'scripts', file));
  }
  writeFileSync(
    join(root, 'apps', 'web', 'dist', 'index.html'),
    '<script type="module" src="./assets/main.js"></script>\n',
  );
  writeFileSync(join(root, 'apps', 'web', 'dist', 'assets', 'main.js'), 'console.log(1);\n');
  staged = root;
  return root;
}

function sample(root, rows) {
  const path = join(root, 'sample.json');
  writeFileSync(path, JSON.stringify(rows));
  return path;
}

function run(root, args) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'bench-memory.mjs'), ...args], {
    encoding: 'utf8',
  });
}

const measuredRows = [
  { pid: 101, role: 'main', name: 'tuffcode', workingSetMb: 120, privateMb: 50, heapMb: 40 },
  { pid: 102, role: 'server', name: 'tuffcode', workingSetMb: 80, privateMb: 30, heapMb: 30 },
  { pid: 103, role: 'renderer', name: 'tuffcode', workingSetMb: 70, privateMb: 20, heapMb: 50 },
  { pid: 104, role: 'gpu', name: 'tuffcode', workingSetMb: 40, privateMb: 10, heapMb: null },
];

describe('bench-memory --check', () => {
  it('fails a sample with an unmeasured server row and names it', () => {
    const root = stage();
    const rows = measuredRows.map((row) =>
      row.role === 'server'
        ? { ...row, heapMb: null, heapNote: 'the inspector did not open on port 9229' }
        : row,
    );
    const result = run(root, ['--check', '--sample', sample(root, rows)]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('JS heap not measured for server (pid 102)');
    expect(result.stderr).toContain('the inspector did not open on port 9229');
  });

  it('passes a fully measured sample', () => {
    const root = stage();
    const result = run(root, ['--check', '--sample', sample(root, measuredRows)]);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('bench-memory: all budgets pass');
  });

  it('prints n/a without failing when --check is absent', () => {
    const root = stage();
    const rows = measuredRows.map((row) =>
      row.role === 'server'
        ? { ...row, heapMb: null, heapNote: 'the inspector did not open on port 9229' }
        : row,
    );
    const result = run(root, ['--sample', sample(root, rows)]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('n/a');
    expect(result.stdout).toContain('heap not measured: server (pid 102)');
    expect(result.stdout).not.toContain('JS heap not measured for');
    expect(result.stderr).toBe('');
  });
});
