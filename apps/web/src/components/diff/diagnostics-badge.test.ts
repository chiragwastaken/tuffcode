import { describe, expect, it } from 'vitest';
import type { DiagnosticsFileSummary } from '@tuffcode/contracts';
import { NO_DIAGNOSTICS, badgeFor } from './diagnostics-badge';

function file(overrides: Partial<DiagnosticsFileSummary> = {}): DiagnosticsFileSummary {
  return { path: 'src/a.ts', errors: 0, warnings: 0, sources: ['typescript'], ...overrides };
}

describe('badgeFor', () => {
  it('returns the counts for the matching file', () => {
    expect(badgeFor([file({ errors: 2, warnings: 1 })], 'src/a.ts')).toEqual({
      errors: 2,
      warnings: 1,
    });
  });

  it('returns null for a clean file or one without a publish', () => {
    expect(badgeFor([file()], 'src/a.ts')).toBeNull();
    expect(badgeFor([file({ errors: 1 })], 'src/b.ts')).toBeNull();
    expect(badgeFor(NO_DIAGNOSTICS, 'src/a.ts')).toBeNull();
  });

  it('ignores a file entry whose path does not match exactly', () => {
    expect(badgeFor([file({ path: 'src/a.tsx', errors: 1 })], 'src/a.ts')).toBeNull();
  });
});
