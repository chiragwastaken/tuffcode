import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInside, resolveWithin } from '@tuffcode/shared';
import {
  MAX_DIAGNOSTIC_BYTES,
  MAX_DIAGNOSTICS_PER_FILE,
  formatDiagnostics,
  type LspDiagnostic,
} from './diagnostics.js';
import type { LspManager } from './manager.js';

/**
 * The model-facing `diagnostics` tool: one file on demand, or the project summary of
 * every file the language servers have reported on. Pull first, and when the wait
 * expires say the server is starting instead of pretending the file is clean.
 */
export const DIAGNOSTICS_TOOL_WAIT_MS = 1_500;

export interface DiagnosticsToolOptions {
  manager: Pick<LspManager, 'diagnosticsFor' | 'cached'>;
  waitMs?: number;
}

export type DiagnosticsTool = (input: { cwd: string; path?: string }) => Promise<string>;

function displayPath(cwd: string, filePath: string): string {
  const rel = relative(cwd, filePath);
  return rel.length === 0 ? filePath : rel.split('\\').join('/');
}

function isRelevant(diagnostic: LspDiagnostic): boolean {
  return diagnostic.severity === 1 || diagnostic.severity === 2;
}

function counts(diagnostics: readonly LspDiagnostic[]): { errors: number; warnings: number } {
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 1).length;
  return { errors, warnings: diagnostics.length - errors };
}

function header(scope: string, diagnostics: readonly LspDiagnostic[]): string {
  const { errors, warnings } = counts(diagnostics);
  if (errors === 0 && warnings === 0) return `diagnostics: ${scope}: no errors`;
  return (
    `diagnostics: ${scope}: ${errors} error${errors === 1 ? '' : 's'}, ` +
    `${warnings} warning${warnings === 1 ? '' : 's'}`
  );
}

function capBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export function createDiagnosticsTool(options: DiagnosticsToolOptions): DiagnosticsTool {
  const waitMs = options.waitMs ?? DIAGNOSTICS_TOOL_WAIT_MS;

  async function fileDiagnostics(cwd: string, requested: string): Promise<string> {
    const root = resolve(cwd);
    let target: string;
    try {
      // resolveWithin rejects an absolute or drive-relative escape, which `relative`
      // does not across Windows drives.
      target = resolveWithin(root, requested);
    } catch {
      return `diagnostics: ${requested}: path escapes the worktree`;
    }
    const rel = relative(root, target);
    if (rel.length === 0) {
      return `diagnostics: ${requested}: path escapes the worktree`;
    }
    const display = rel.split('\\').join('/');
    let text: string;
    try {
      text = await readFile(target, 'utf8');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return `diagnostics: cannot read ${display}: ${reason}`;
    }
    const pending = options.manager
      .diagnosticsFor({ worktree: root, filePath: target, text })
      .then((diagnostics) => ({ diagnostics }))
      .catch(() => ({ diagnostics: null }));
    const { promise: expired, resolve: expire } = Promise.withResolvers<{ starting: true }>();
    const timer = setTimeout(() => expire({ starting: true }), waitMs);
    timer.unref?.();
    try {
      const outcome = await Promise.race([pending, expired]);
      if ('starting' in outcome) return 'diagnostics: server starting';
      if (outcome.diagnostics === null) return `diagnostics: no server for ${display}`;
      const relevant = outcome.diagnostics.filter(isRelevant);
      if (relevant.length === 0) return `diagnostics: ${display}: no errors`;
      return [
        header(display, relevant),
        formatDiagnostics(display, relevant, MAX_DIAGNOSTICS_PER_FILE, MAX_DIAGNOSTIC_BYTES),
      ].join('\n');
    } finally {
      clearTimeout(timer);
    }
  }

  function projectSummary(cwd: string): string {
    const root = resolve(cwd);
    // The store is process wide; another worktree's publishes must not leak in.
    const files = options.manager
      .cached()
      .flatMap((entry) => {
        let absolute: string;
        try {
          absolute = fileURLToPath(entry.uri);
        } catch {
          return [];
        }
        if (!isInside(root, absolute)) return [];
        return [{ path: displayPath(root, absolute), diagnostics: entry.diagnostics.filter(isRelevant) }];
      })
      .filter((file) => file.diagnostics.length > 0)
      .sort(
        (left, right) =>
          counts(right.diagnostics).errors - counts(left.diagnostics).errors ||
          left.path.localeCompare(right.path),
      );
    if (files.length === 0) return 'diagnostics: no errors';
    const all = files.flatMap((file) => file.diagnostics);
    const total = counts(all);
    const lines: string[] = [
      `diagnostics: ${files.length} file${files.length === 1 ? '' : 's'} with problems`,
      `${total.errors} error${total.errors === 1 ? '' : 's'}, ` +
        `${total.warnings} warning${total.warnings === 1 ? '' : 's'}`,
    ];
    for (const file of files) {
      const room = MAX_DIAGNOSTICS_PER_FILE - (lines.length - 2);
      if (room <= 0) break;
      lines.push(
        formatDiagnostics(file.path, file.diagnostics, room, MAX_DIAGNOSTIC_BYTES),
      );
    }
    return capBytes(lines.join('\n'), MAX_DIAGNOSTIC_BYTES);
  }

  return async (input) => {
    if (input.path === undefined) return projectSummary(input.cwd);
    return fileDiagnostics(input.cwd, input.path);
  };
}
