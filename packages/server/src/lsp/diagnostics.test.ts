import { describe, expect, it } from 'vitest';
import {
  MAX_DIAGNOSTIC_BYTES,
  MAX_DIAGNOSTICS_PER_FILE,
  createDiagnosticStore,
  formatDiagnostics,
  normalizeDiagnostics,
  type LspDiagnostic,
} from './diagnostics.js';

function diagnostic(overrides: Partial<LspDiagnostic> = {}): LspDiagnostic {
  return {
    severity: 1,
    line: 1,
    column: 1,
    message: 'broken',
    ...overrides,
  };
}

describe('normalizeDiagnostics', () => {
  it('turns zero based lsp positions into one based positions and keeps source and code', () => {
    const normalized = normalizeDiagnostics([
      {
        range: { start: { line: 4, character: 9 }, end: { line: 4, character: 12 } },
        severity: 1,
        message: "Type 'number' is not assignable to type 'string'.",
        source: 'ts',
        code: 2322,
      },
    ]);
    expect(normalized).toEqual([
      {
        severity: 1,
        line: 5,
        column: 10,
        message: "Type 'number' is not assignable to type 'string'.",
        source: 'ts',
        code: '2322',
      },
    ]);
  });

  it('defaults a missing position, severity and range', () => {
    expect(normalizeDiagnostics([{ message: '  unknown symbol  ' }])).toEqual([
      { severity: 3, line: 1, column: 1, message: 'unknown symbol' },
    ]);
  });

  it('skips malformed entries and non arrays', () => {
    expect(normalizeDiagnostics(null)).toEqual([]);
    expect(
      normalizeDiagnostics([null, 'text', { message: '   ' }, { message: 'kept', severity: 2 }]),
    ).toEqual([{ severity: 2, line: 1, column: 1, message: 'kept' }]);
  });
});

describe('createDiagnosticStore', () => {
  it('ignores an older version and accepts a newer one', () => {
    const store = createDiagnosticStore();
    expect(store.set('file:///a.ts', 2, [diagnostic({ message: 'new' })])).toBe(true);
    expect(store.set('file:///a.ts', 1, [diagnostic({ message: 'stale' })])).toBe(false);
    expect(store.get('file:///a.ts')).toEqual([diagnostic({ message: 'new' })]);
    expect(store.set('file:///a.ts', 3, [diagnostic({ message: 'newer' })])).toBe(true);
    expect(store.get('file:///a.ts')).toEqual([diagnostic({ message: 'newer' })]);
  });

  it('accepts a publish without a version', () => {
    const store = createDiagnosticStore();
    expect(store.set('file:///a.ts', 4, [diagnostic()])).toBe(true);
    expect(store.set('file:///a.ts', null, [diagnostic({ message: 'unversioned' })])).toBe(true);
    expect(store.get('file:///a.ts')).toEqual([diagnostic({ message: 'unversioned' })]);
  });

  it('counts errors and warnings per uri', () => {
    const store = createDiagnosticStore();
    store.set('file:///a.ts', 1, [
      diagnostic({ severity: 1 }),
      diagnostic({ severity: 1 }),
      diagnostic({ severity: 2 }),
      diagnostic({ severity: 3 }),
    ]);
    expect(store.count('file:///a.ts')).toEqual({ errors: 2, warnings: 1 });
    expect(store.count('file:///missing.ts')).toEqual({ errors: 0, warnings: 0 });
    store.clear('file:///a.ts');
    expect(store.get('file:///a.ts')).toEqual([]);
  });
});

describe('formatDiagnostics', () => {
  it('renders path:line:col severity message with the code', () => {
    const text = formatDiagnostics('src/a.ts', [
      {
        severity: 1,
        line: 3,
        column: 7,
        message: "Type 'number' is not assignable to type 'string'.",
        source: 'ts',
        code: 'TS2322',
      },
    ]);
    expect(text).toBe(
      "src/a.ts:3:7 error Type 'number' is not assignable to type 'string'. [TS2322]",
    );
  });

  it('puts errors before warnings and then orders by position', () => {
    const text = formatDiagnostics('a.ts', [
      diagnostic({ severity: 2, line: 1, column: 1, message: 'warning first' }),
      diagnostic({ severity: 1, line: 9, column: 2, message: 'error later' }),
      diagnostic({ severity: 1, line: 2, column: 5, message: 'error earlier' }),
    ]);
    expect(text.split('\n')).toEqual([
      'a.ts:2:5 error error earlier',
      'a.ts:9:2 error error later',
      'a.ts:1:1 warning warning first',
    ]);
  });

  it('caps at 20 diagnostics and says how many were dropped', () => {
    const many = Array.from({ length: 25 }, (_unused, index) =>
      diagnostic({ line: index + 1, message: `problem ${index + 1}` }),
    );
    const lines = formatDiagnostics('a.ts', many).split('\n');
    expect(lines).toHaveLength(MAX_DIAGNOSTICS_PER_FILE + 1);
    expect(lines.at(-1)).toBe('[5 more diagnostics omitted]');
  });

  it('caps the rendered text at 8 KB', () => {
    const many = Array.from({ length: 20 }, () =>
      diagnostic({ message: 'x'.repeat(1_000) }),
    );
    const text = formatDiagnostics('a.ts', many);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
    expect(text.length).toBeGreaterThan(0);
  });

  it('truncates a single line longer than the byte cap', () => {
    const text = formatDiagnostics('a.ts', [diagnostic({ message: 'y'.repeat(20_000) })]);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
    expect(text.startsWith('a.ts:1:1 error yyy')).toBe(true);
  });
});
