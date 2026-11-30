import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DiffFile, DiffFileStatus } from '@tuffcode/contracts';
import type { Repos } from '../db/repos/index.js';
import { badRequest, conflict } from '../errors.js';
import { createCheckpoint, listCheckpoints } from './checkpoints.js';
import { requireWorktree } from './context.js';
import { getDiff } from './diff.js';
import { runGit } from './runGit.js';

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

/** Hunk metadata for the Changes panel; the raw lines stay on the server. */
export interface HunkView {
  readonly id: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly section: string;
}

/** One file's parsed hunks plus the blob the patch was built against. */
export interface HunkFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: DiffFileStatus;
  readonly binary: boolean;
  /** Blob hash of the patch pre-image; null for a file HEAD does not have. */
  readonly preImage: string | null;
  readonly hunks: HunkView[];
}

export type HunkAction = 'stage' | 'discard';

export interface ApplyHunksInput {
  readonly threadId: string;
  readonly path: string;
  readonly hunkIds: readonly string[];
  readonly action: HunkAction;
  readonly preImage: string | null;
  readonly confirm?: boolean;
}

export interface ApplyHunksResult {
  readonly checkpointId: string | null;
}

const DISCARD_LABEL = 'before hunk discard';

/**
 * Blob the patch was built against: HEAD's copy for a tracked file (the old path for a
 * rename), and the current content for an untracked file. A mismatch means the caller
 * read the hunks before someone else changed the file.
 */
async function preImageOf(worktreePath: string, file: DiffFile): Promise<string | null> {
  if (file.status === 'untracked') {
    try {
      return (await runGit(['hash-object', '--', file.path], worktreePath)).trim();
    } catch {
      return null;
    }
  }
  const path = file.oldPath ?? file.path;
  try {
    return (await runGit(['rev-parse', `HEAD:${path}`], worktreePath)).trim();
  } catch {
    return null;
  }
}

/** Parsed hunks for every changed file in a thread, against HEAD. */
export async function readThreadHunks(repos: Repos, threadId: string): Promise<HunkFile[]> {
  const { worktreePath } = requireWorktree(repos, threadId);
  const files = await getDiff(repos, threadId);
  const result: HunkFile[] = [];
  for (const file of files) {
    const preImage = await preImageOf(worktreePath, file);
    const parsed = file.patch === null ? null : parseHunks(file.patch);
    result.push({
      path: file.path,
      oldPath: file.oldPath,
      status: file.status,
      binary: file.binary || parsed?.binary === true,
      preImage,
      hunks:
        parsed === null
          ? []
          : parsed.hunks.map(({ id, oldStart, oldLines, newStart, newLines, section }) => ({
              id,
              oldStart,
              oldLines,
              newStart,
              newLines,
              section,
            })),
    });
  }
  return result;
}

/** Writes the patch to a fresh 0600 file and always removes its directory. */
async function withPatchFile(
  patch: string,
  run: (patchPath: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tuffcode-hunk-'));
  const patchPath = join(dir, 'hunk.patch');
  try {
    writeFileSync(patchPath, patch, { mode: 0o600 });
    chmodSync(patchPath, 0o600);
    await run(patchPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Stages or discards a chosen subset of one file's hunks. `git apply` is fed through a
 * temp file because `runGit` has no stdin. A stale pre-image, an unknown hunk id or a
 * patch git refuses all leave the repository untouched and surface as `conflict`.
 */
export async function applyHunks(
  repos: Repos,
  input: ApplyHunksInput,
): Promise<ApplyHunksResult> {
  const { worktreePath } = requireWorktree(repos, input.threadId);
  const files = await getDiff(repos, input.threadId);
  const file = files.find((entry) => entry.path === input.path);
  if (file === undefined) throw conflict('the file is no longer in the diff');
  if (file.patch === null || file.binary) throw badRequest('binary files cannot be applied by hunk');

  const parsed = parseHunks(file.patch);
  const wanted = new Set(input.hunkIds);
  const selected = parsed.hunks.filter((hunk) => wanted.has(hunk.id));
  if (selected.length === 0 || selected.length !== wanted.size) {
    throw conflict('the hunk selection is stale');
  }

  const current = await preImageOf(worktreePath, file);
  if (current !== input.preImage) throw conflict('the file changed since the diff was read');

  if (input.action === 'discard' && file.status === 'untracked' && input.confirm !== true) {
    throw badRequest('discarding an untracked file needs confirm: true');
  }

  let checkpointId: string | null = null;
  if (input.action === 'discard') {
    const first = !listCheckpoints(repos, input.threadId).some(
      (checkpoint) => checkpoint.label === DISCARD_LABEL,
    );
    if (first) {
      checkpointId = (await createCheckpoint(repos, input.threadId, DISCARD_LABEL)).id;
    }
  }

  const patch = buildPatch(parsed, selected);
  await withPatchFile(patch, async (patchPath) => {
    try {
      await runGit(
        ['apply', '--recount', ...(input.action === 'stage' ? ['--cached'] : ['-R']), patchPath],
        worktreePath,
      );
    } catch {
      throw conflict('the patch no longer applies');
    }
  });
  return { checkpointId };
}
