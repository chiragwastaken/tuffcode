import { z } from 'zod';

/**
 * Diagnostics as the agent sees them: one based positions, the LSP severity number,
 * and a short text rendering that is hard capped so a broken file cannot flood a
 * prompt.
 */
export type LspSeverity = 1 | 2 | 3 | 4;

export interface LspDiagnostic {
  severity: LspSeverity;
  line: number;
  column: number;
  message: string;
  source?: string;
  code?: string;
}

/** What the language server last published for one document URI. */
export interface DiagnosticSnapshot {
  version: number | null;
  diagnostics: readonly LspDiagnostic[];
}

export const MAX_DIAGNOSTICS_PER_FILE = 20;
export const MAX_DIAGNOSTIC_BYTES = 8 * 1024;

export const SEVERITY_LABEL: Record<LspSeverity, string> = {
  1: 'error',
  2: 'warning',
  3: 'info',
  4: 'hint',
};

const RawDiagnosticSchema = z.object({
  severity: z.number().optional(),
  message: z.string(),
  source: z.string().optional(),
  code: z.union([z.string(), z.number()]).optional(),
  range: z
    .object({
      start: z
        .object({
          line: z.number(),
          character: z.number(),
        })
        .optional(),
    })
    .optional(),
});

/** LSP positions are zero based; the contract is one based. Malformed entries are skipped. */
export function normalizeDiagnostics(input: unknown): LspDiagnostic[] {
  if (!Array.isArray(input)) return [];
  const result: LspDiagnostic[] = [];
  for (const entry of input) {
    const parsed = RawDiagnosticSchema.safeParse(entry);
    if (!parsed.success) continue;
    const message = parsed.data.message.trim();
    if (message.length === 0) continue;
    const start = parsed.data.range?.start;
    const line = start === undefined ? 1 : Math.max(0, Math.trunc(start.line)) + 1;
    const column = start === undefined ? 1 : Math.max(0, Math.trunc(start.character)) + 1;
    const source = parsed.data.source;
    const rawSeverity = parsed.data.severity;
    const severity: LspSeverity =
      rawSeverity === 1 || rawSeverity === 2 || rawSeverity === 3 || rawSeverity === 4
        ? rawSeverity
        : 3;
    const rawCode = parsed.data.code;
    const code =
      typeof rawCode === 'string' && rawCode.length > 0
        ? rawCode
        : typeof rawCode === 'number'
          ? String(rawCode)
          : undefined;
    result.push({
      severity,
      line,
      column,
      message,
      ...(source === undefined ? {} : { source }),
      ...(code === undefined ? {} : { code }),
    });
  }
  return result;
}

export interface DiagnosticStore {
  /**
   * Records a publish for `uri`. A publish carrying an older numeric version than the
   * one already stored is ignored, which is how a late frame from before an edit
   * cannot resurrect stale errors. Returns whether the publish was accepted.
   */
  set(uri: string, version: number | null, diagnostics: readonly LspDiagnostic[]): boolean;
  get(uri: string): readonly LspDiagnostic[];
  /** Every URI with a stored publish, for the project summary. */
  entries(): { uri: string; diagnostics: readonly LspDiagnostic[] }[];
  snapshot(uri: string): DiagnosticSnapshot | undefined;
  count(uri: string): { errors: number; warnings: number };
  clear(uri: string): void;
  clearAll(): void;
}

export function createDiagnosticStore(): DiagnosticStore {
  const files = new Map<string, DiagnosticSnapshot>();

  return {
    set(uri, version, diagnostics) {
      const previous = files.get(uri);
      if (
        previous !== undefined &&
        previous.version !== null &&
        version !== null &&
        version < previous.version
      ) {
        return false;
      }
      files.set(uri, { version, diagnostics: [...diagnostics] });
      return true;
    },

    get(uri) {
      return files.get(uri)?.diagnostics ?? [];
    },

    entries() {
      return [...files.entries()].map(([uri, snapshot]) => ({
        uri,
        diagnostics: snapshot.diagnostics,
      }));
    },

    snapshot(uri) {
      return files.get(uri);
    },

    count(uri) {
      let errors = 0;
      let warnings = 0;
      for (const diagnostic of files.get(uri)?.diagnostics ?? []) {
        if (diagnostic.severity === 1) errors += 1;
        else if (diagnostic.severity === 2) warnings += 1;
      }
      return { errors, warnings };
    },

    clear(uri) {
      files.delete(uri);
    },

    clearAll() {
      files.clear();
    },
  };
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

/**
 * Renders `path:line:col severity message [code]`, errors first, at most `max` lines
 * and at most `maxBytes` of UTF-8. The omitted line keeps the tail honest about what
 * was dropped.
 */
export function formatDiagnostics(
  path: string,
  diagnostics: readonly LspDiagnostic[],
  max = MAX_DIAGNOSTICS_PER_FILE,
  maxBytes = MAX_DIAGNOSTIC_BYTES,
): string {
  const sorted = diagnostics.toSorted(
    (left, right) =>
      left.severity - right.severity || left.line - right.line || left.column - right.column,
  );
  const visible = sorted.slice(0, Math.max(0, max));
  const lines = visible.map((diagnostic) => {
    const code = diagnostic.code === undefined ? '' : ` [${diagnostic.code}]`;
    const message = diagnostic.message.replace(/\s+/g, ' ').trim();
    return `${path}:${diagnostic.line}:${diagnostic.column} ${SEVERITY_LABEL[diagnostic.severity]} ${message}${code}`;
  });
  if (sorted.length > visible.length) {
    lines.push(`[${sorted.length - visible.length} more diagnostics omitted]`);
  }
  while (lines.length > 1 && Buffer.byteLength(lines.join('\n'), 'utf8') > maxBytes) {
    lines.pop();
  }
  return truncateUtf8(lines.join('\n'), maxBytes);
}
