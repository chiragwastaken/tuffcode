import { relative } from 'node:path';
import type { DiagnosticsPort } from '@tuffcode/contracts';
import {
  MAX_DIAGNOSTIC_BYTES,
  MAX_DIAGNOSTICS_PER_FILE,
  formatDiagnostics,
} from './diagnostics.js';
import type { LspManager } from './manager.js';

/**
 * How long an edit result waits for the language server. A cold TypeScript server
 * takes seconds, so a slow first edit reports `diagnostics: server starting` instead
 * of pretending the file is clean; the server keeps warming in the background and the
 * next edit reads its publish.
 */
export const POST_EDIT_WAIT_MS = 1_500;

export interface PostEditDiagnosticsOptions {
  manager: Pick<LspManager, 'diagnosticsFor'>;
  /** Read per edit so toggling the setting takes effect without a restart. */
  enabled?: () => boolean;
  waitMs?: number;
}

function displayPath(cwd: string, filePath: string): string {
  const rel = relative(cwd, filePath);
  return rel.length === 0 ? filePath : rel.split('\\').join('/');
}

/**
 * The `diagnostics` port the harness edit and write tools append. Errors and warnings
 * only, one based positions, at most 20 lines and 8 KB including the header.
 */
export function createPostEditDiagnostics(options: PostEditDiagnosticsOptions): DiagnosticsPort {
  const waitMs = options.waitMs ?? POST_EDIT_WAIT_MS;

  return async (input) => {
    if (options.enabled !== undefined && !options.enabled()) return null;
    const pending = options.manager
      .diagnosticsFor({ worktree: input.cwd, filePath: input.path, text: input.text })
      .then((diagnostics) => ({ diagnostics }))
      .catch(() => ({ diagnostics: null }));
    const { promise: expired, resolve: expire } = Promise.withResolvers<{ starting: true }>();
    const timer = setTimeout(() => expire({ starting: true }), waitMs);
    timer.unref?.();
    try {
      const outcome = await Promise.race([pending, expired]);
      if ('starting' in outcome) return 'diagnostics: server starting';
      if (outcome.diagnostics === null) return null;
      const relevant = outcome.diagnostics.filter(
        (diagnostic) => diagnostic.severity === 1 || diagnostic.severity === 2,
      );
      if (relevant.length === 0) return 'diagnostics: no errors';
      const errors = relevant.filter((diagnostic) => diagnostic.severity === 1).length;
      const warnings = relevant.length - errors;
      const header =
        `diagnostics: ${errors} error${errors === 1 ? '' : 's'}, ` +
        `${warnings} warning${warnings === 1 ? '' : 's'}`;
      const body = formatDiagnostics(
        displayPath(input.cwd, input.path),
        relevant,
        MAX_DIAGNOSTICS_PER_FILE,
        MAX_DIAGNOSTIC_BYTES - Buffer.byteLength(header, 'utf8') - 1,
      );
      return `${header}\n${body}`;
    } finally {
      clearTimeout(timer);
    }
  };
}
