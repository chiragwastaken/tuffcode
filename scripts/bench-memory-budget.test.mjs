import { describe, expect, it } from 'vitest';
import { budgetViolations } from './bench-memory-budget.mjs';

const chunk = { file: 'main.js', kb: 12.5 };

/** Evaluates a process list with every other budget well inside its limit. */
function evaluate(rows, overrides = {}) {
  const measuredPrivate = rows.every((row) => typeof row.privateMb === 'number');
  return budgetViolations({
    rows,
    totalPrivateMb: measuredPrivate ? rows.reduce((sum, row) => sum + row.privateMb, 0) : null,
    initial: [chunk],
    largestKb: chunk.kb,
    firstLaunchMs: null,
    warmMedianMs: null,
    maxPrivateMb: 300,
    maxHeapMb: 64,
    maxInitialKb: 1500,
    maxFirstLaunchMs: 2800,
    maxWarmMedianMs: 400,
    platform: 'linux',
    ...overrides,
  });
}

const measured = [
  { pid: 11, role: 'main', privateMb: 50, heapMb: 40, heapNote: null },
  { pid: 12, role: 'server', privateMb: 30, heapMb: 30, heapNote: null },
  { pid: 13, role: 'renderer', privateMb: 20, heapMb: 50, heapNote: null },
  { pid: 14, role: 'gpu', privateMb: 10, heapMb: null, heapNote: 'gpu is not a Node process' },
];

describe('budgetViolations heap gate', () => {
  it('passes when every gated process has a heap reading', () => {
    expect(evaluate(measured)).toEqual([]);
  });

  it('fails an unmeasured server row and names the process, pid and reason', () => {
    const rows = measured.map((row) =>
      row.role === 'server'
        ? { ...row, heapMb: null, heapNote: 'the inspector did not open on port 9229' }
        : row,
    );
    const violations = evaluate(rows);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('JS heap not measured for server (pid 12)');
    expect(violations[0]).toContain('the inspector did not open on port 9229');
    expect(violations[0]).toContain('64 MB heap ceiling could not be checked');
  });

  it('fails an unmeasured main process whose port belonged to another pid', () => {
    const rows = measured.map((row) =>
      row.role === 'main'
        ? { ...row, heapMb: null, heapNote: 'the inspector on port 9229 belongs to pid 999' }
        : row,
    );
    const violations = evaluate(rows);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('main (pid 11)');
    expect(violations[0]).toContain('belongs to pid 999');
  });

  it('fails an unmeasured renderer row', () => {
    const rows = measured.map((row) =>
      row.role === 'renderer' ? { ...row, heapMb: null, heapNote: 'no DevTools endpoint' } : row,
    );
    const violations = evaluate(rows);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('renderer (pid 13)');
    expect(violations[0]).toContain('no DevTools endpoint');
  });

  it('does not gate a Chromium helper with no heap', () => {
    expect(evaluate(measured)).toEqual([]);
  });

  it('surfaces the win32 missing-inspector reason', () => {
    const rows = measured.map((row) =>
      row.role === 'main'
        ? {
            ...row,
            heapMb: null,
            heapNote: 'no inspector on win32; start the app with --inspect=<port>',
          }
        : row,
    );
    const violations = evaluate(rows, { platform: 'win32' });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('no inspector on win32');
    expect(violations[0]).toContain('start the app with --inspect=<port>');
  });

  it('still fails a measured heap over the ceiling', () => {
    const rows = measured.map((row) => (row.role === 'server' ? { ...row, heapMb: 70 } : row));
    const violations = evaluate(rows);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('over budget: server (pid 12) JS heap 70 MB > 64 MB');
  });
});
