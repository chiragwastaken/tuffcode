import type { DiagnosticsFileSummary } from '@tuffcode/contracts';

/** Stable empty list: a zustand selector must not build a new array each render. */
export const NO_DIAGNOSTICS: DiagnosticsFileSummary[] = [];

export interface DiagnosticsBadge {
  errors: number;
  warnings: number;
}

/**
 * Counts for one file in the Changes header, or null when the file is clean or has
 * never been published. The diff viewer renders in a shadow root, so the header badge
 * is the only inline marker available.
 */
export function badgeFor(
  files: readonly DiagnosticsFileSummary[],
  path: string,
): DiagnosticsBadge | null {
  const file = files.find((entry) => entry.path === path);
  if (file === undefined || file.errors + file.warnings === 0) return null;
  return { errors: file.errors, warnings: file.warnings };
}
