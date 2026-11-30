import type { DiagnosticsPort } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { MAX_DIAGNOSTIC_BYTES } from './diagnostics.js';
import type { LspDiagnostic } from './diagnostics.js';
import { POST_EDIT_WAIT_MS, createPostEditDiagnostics } from './post-edit.js';

const ROOT = '/work/tree';

function diagnostic(overrides: Partial<LspDiagnostic> = {}): LspDiagnostic {
  return { severity: 1, line: 1, column: 1, message: 'broken', ...overrides };
}

interface Call {
  worktree: string;
  filePath: string;
  text: string;
}

function harness(
  diagnostics: LspDiagnostic[] | null,
  options: { enabled?: () => boolean; waitMs?: number; reject?: boolean } = {},
): { port: DiagnosticsPort; calls: Call[] } {
  const calls: Call[] = [];
  const port = createPostEditDiagnostics({
    manager: {
      diagnosticsFor: async (input) => {
        calls.push(input);
        if (options.reject === true) throw new Error('lsp exploded');
        return diagnostics;
      },
    },
    ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
  });
  return { port, calls };
}

describe('createPostEditDiagnostics', () => {
  it('reports errors and warnings with a header and a relative path', async () => {
    const { port, calls } = harness([
      diagnostic({
        severity: 1,
        line: 3,
        column: 7,
        message: "Type 'number' is not assignable to type 'string'.",
        source: 'ts',
        code: 'TS2322',
      }),
      diagnostic({ severity: 2, line: 4, column: 1, message: 'unused', code: 'TS6133' }),
      diagnostic({ severity: 3, line: 5, column: 1, message: 'informational only' }),
    ]);

    const block = await port({ cwd: ROOT, path: `${ROOT}/src/a.ts`, text: 'const a = 1;' });

    expect(block).toBe(
      [
        'diagnostics: 1 error, 1 warning',
        "src/a.ts:3:7 error Type 'number' is not assignable to type 'string'. [TS2322]",
        'src/a.ts:4:1 warning unused [TS6133]',
      ].join('\n'),
    );
    expect(calls[0]).toEqual({
      worktree: ROOT,
      filePath: `${ROOT}/src/a.ts`,
      text: 'const a = 1;',
    });
  });

  it('says no errors when the server has none to report', async () => {
    const empty = harness([]);
    expect(await empty.port({ cwd: ROOT, path: `${ROOT}/a.ts`, text: '' })).toBe(
      'diagnostics: no errors',
    );
    const infoOnly = harness([diagnostic({ severity: 3 })]);
    expect(await infoOnly.port({ cwd: ROOT, path: `${ROOT}/a.ts`, text: '' })).toBe(
      'diagnostics: no errors',
    );
  });

  it('appends nothing when no server serves the file', async () => {
    const { port } = harness(null);
    expect(await port({ cwd: ROOT, path: `${ROOT}/a.py`, text: '' })).toBeNull();
  });

  it('honours the setting without asking the manager', async () => {
    const { port, calls } = harness([diagnostic()], { enabled: () => false });
    expect(await port({ cwd: ROOT, path: `${ROOT}/a.ts`, text: '' })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('says the server is starting when the wait expires', async () => {
    const { promise, resolve } = Promise.withResolvers<LspDiagnostic[]>();
    const port = createPostEditDiagnostics({
      manager: { diagnosticsFor: () => promise },
      waitMs: 20,
    });
    const started = Date.now();
    const block = await port({ cwd: ROOT, path: `${ROOT}/a.ts`, text: '' });
    expect(block).toBe('diagnostics: server starting');
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    resolve([]);
  });

  it('keeps the default wait under the documented 1500 ms', () => {
    expect(POST_EDIT_WAIT_MS).toBe(1_500);
  });

  it('appends nothing when the manager fails', async () => {
    const { port } = harness([], { reject: true });
    expect(await port({ cwd: ROOT, path: `${ROOT}/a.ts`, text: '' })).toBeNull();
  });

  it('caps the block at 20 entries and 8 KB', async () => {
    const many = Array.from({ length: 30 }, (_unused, index) =>
      diagnostic({ line: index + 1, message: `problem ${index + 1}` }),
    );
    const capped = await harness(many).port({ cwd: ROOT, path: `${ROOT}/a.ts`, text: '' });
    expect(capped?.split('\n')).toHaveLength(22);
    expect(capped).toContain('[10 more diagnostics omitted]');

    const long = Array.from({ length: 20 }, () => diagnostic({ message: 'x'.repeat(1_000) }));
    const block = await harness(long).port({ cwd: ROOT, path: `${ROOT}/a.ts`, text: '' });
    expect(Buffer.byteLength(block ?? '', 'utf8')).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
  });
});
