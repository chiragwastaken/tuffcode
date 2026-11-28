import { createHash } from 'node:crypto';

/**
 * One hunk of a unified diff, kept as raw lines so a selection can be rebuilt byte for
 * byte (including CRLF and a missing final newline marker).
 */
export interface Hunk {
  /** Stable across reparses: a hash of the file path, the file header and the hunk text. */
  readonly id: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  /** Text after the closing `@@`, without the leading space. Empty when git prints none. */
  readonly section: string;
  /** The `@@` header line and every body line, each with its original terminator. */
  readonly lines: readonly string[];
}

/** A parsed single-file patch. Binary patches carry a header and no hunks. */
export interface FilePatch {
  readonly path: string;
  /** Everything before the first hunk: `diff --git`, mode/index lines, `---`/`+++`, rename lines. */
  readonly header: string;
  readonly hunks: readonly Hunk[];
  readonly binary: boolean;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const BINARY_HEADER = /^(?:Binary files .+ differ|GIT binary patch)$/;

/** Splits a patch into lines that keep their own terminator, so nothing is normalized. */
function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lines.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function withoutTerminator(line: string): string {
  return line.endsWith('\r\n')
    ? line.slice(0, -2)
    : line.endsWith('\n')
      ? line.slice(0, -1)
      : line;
}

function hunkHeader(line: string): RegExpExecArray | null {
  return HUNK_HEADER.exec(withoutTerminator(line));
}

/** Strips git's `a/` or `b/` prefix and any timestamp git appended to a plain patch. */
function stripPrefix(value: string): string {
  const path = value.split('\t')[0] ?? '';
  return path.startsWith('a/') || path.startsWith('b/') ? path.slice(2) : path;
}

/** The new path when there is one, otherwise the old path, otherwise the `diff --git` pair. */
function patchPath(header: string): string {
  let minus: string | null = null;
  let plus: string | null = null;
  for (const raw of splitLines(header)) {
    const line = withoutTerminator(raw);
    if (line.startsWith('--- ')) minus = line.slice(4);
    else if (line.startsWith('+++ ')) plus = line.slice(4);
  }
  if (plus !== null && plus !== '/dev/null') return stripPrefix(plus);
  if (minus !== null && minus !== '/dev/null') return stripPrefix(minus);
  for (const raw of splitLines(header)) {
    const line = withoutTerminator(raw);
    if (!line.startsWith('diff --git ')) continue;
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (match !== null) return match[2] ?? match[1] ?? '';
  }
  return '';
}

function hunkId(path: string, header: string, lines: readonly string[]): string {
  return createHash('sha1').update(`${path}\u0000${header}\u0000${lines.join('')}`).digest('hex');
}

/**
 * Parses one file's unified diff into its header and hunks. No git call and no file
 * access: the patch is the whole input. A binary patch has no hunks, so it stays at the
 * file level.
 */
export function parseHunks(patch: string): FilePatch {
  const lines = splitLines(patch);
  const first = lines.findIndex((line) => hunkHeader(line) !== null);
  const header = first === -1 ? patch : lines.slice(0, first).join('');
  const path = patchPath(header);
  const binary =
    first === -1 &&
    splitLines(header).some((line) => BINARY_HEADER.test(withoutTerminator(line)));
  const hunks: Hunk[] = [];

  let index = first;
  while (index !== -1 && index < lines.length) {
    const headerLine = lines[index];
    const match = headerLine === undefined ? null : hunkHeader(headerLine);
    if (match === null) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < lines.length && hunkHeader(lines[end] ?? '') === null) end += 1;
    const raw = lines.slice(index, end);
    hunks.push({
      id: hunkId(path, header, raw),
      oldStart: Number.parseInt(match[1] ?? '0', 10),
      oldLines: match[2] === undefined ? 1 : Number.parseInt(match[2], 10),
      newStart: Number.parseInt(match[3] ?? '0', 10),
      newLines: match[4] === undefined ? 1 : Number.parseInt(match[4], 10),
      section: (match[5] ?? '').replace(/^ /, ''),
      lines: raw,
    });
    index = end;
  }

  return { path, header, hunks, binary };
}

/**
 * Rebuilds the patch for one file with only the selected hunks. The header is always
 * kept, so the result stays a valid single-file patch; selecting none leaves the header
 * alone, which is how a binary patch round-trips.
 */
export function buildPatch(file: FilePatch, hunks: readonly Hunk[]): string {
  return file.header + hunks.map((hunk) => hunk.lines.join('')).join('');
}
