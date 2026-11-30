/**
 * The `@path` grammar shared by the composer palette and the server. The palette
 * inserts `formatMention` output and the server parses the same text, so the two cannot
 * drift on separators, ranges, or what counts as a path.
 */

/** One line range, 1-based and inclusive. */
export interface MentionRange {
  start: number;
  end: number;
}

/** One `@path` mention found in a message. */
export interface MentionToken {
  /** Index of the `@`. */
  start: number;
  /** Index just past the token, range included. */
  end: number;
  /** Path with `/` separators and no trailing slash. */
  path: string;
  /** True when the token ended with `/` and names a folder. */
  folder: boolean;
  /** Present when the token carried `:12-40` or `#L12-L40`. */
  range?: MentionRange;
}

/**
 * `@` must start the input or follow whitespace or `(`, which keeps an email address and
 * a word-internal decorator from being read as a mention. Paths use `A-Za-z0-9_./-#`
 * plus `\`, which is normalized to `/` so a Windows separator still reads as one path.
 */
const MENTION = /(^|[\s(])@([A-Za-z0-9_./#\\-]+)/g;

/** `:12-40` follows the path run directly, so `:` itself is never part of the path. */
const COLON_RANGE = /^:(\d+)-(\d+)/;

/** The `#L12-L40` form sits inside the path run and is split off after the match. */
const HASH_RANGE = /#L(\d+)-L(\d+)$/;

const DRIVE_PREFIX = /^[A-Za-z]:\//;

/** Windows separators become `/`, so display and matching agree. */
export function normalizeMentionPath(path: string): string {
  return path.replace(/\\/g, '/');
}

/** True for a relative path with no `..` segment; absolute paths are never mentions. */
export function isMentionPathValid(path: string): boolean {
  if (path.length === 0) return false;
  if (path.startsWith('/') || DRIVE_PREFIX.test(path)) return false;
  return !path.split('/').includes('..');
}

/** A range is only a range when it is 1-based and does not end before it starts. */
function readRange(start: number, end: number): MentionRange | undefined {
  return start >= 1 && end >= start ? { start, end } : undefined;
}

/** Every `@path` mention in `text`, in message order. Invalid mentions are not tokens. */
export function parseMentionTokens(text: string): MentionToken[] {
  const tokens: MentionToken[] = [];
  for (const match of text.matchAll(MENTION)) {
    const boundary = match[1] ?? '';
    const raw = match[2];
    if (raw === undefined) continue;
    const start = (match.index ?? 0) + boundary.length;
    let pathPart = raw;
    let end = start + 1 + raw.length;
    let range: MentionRange | undefined;

    const colon = COLON_RANGE.exec(text.slice(end));
    if (colon !== null) {
      range = readRange(Number(colon[1]), Number(colon[2]));
      if (range !== undefined) end += colon[0].length;
    } else {
      const hash = HASH_RANGE.exec(raw);
      if (hash !== null) {
        range = readRange(Number(hash[1]), Number(hash[2]));
        if (range !== undefined) pathPart = raw.slice(0, hash.index);
      }
    }

    // A sentence period is not part of a path: `@src/app.ts.` names `src/app.ts`.
    // Interior dots stay, so `@src/app.v2.ts` is unchanged. Without a range the token
    // end moves back too, leaving the punctuation outside the mention span.
    const trimmed = pathPart.replace(/\.+$/, '');
    if (range === undefined) end -= pathPart.length - trimmed.length;
    pathPart = trimmed;

    let folder = false;
    let path = normalizeMentionPath(pathPart);
    if (path.endsWith('/')) {
      folder = true;
      path = path.replace(/\/+$/, '');
    }
    if (!isMentionPathValid(path)) continue;
    tokens.push({ start, end, path, folder, ...(range === undefined ? {} : { range }) });
  }
  return tokens;
}

/** The canonical text for one mention, which the parser reads back unchanged. */
export function formatMention(mention: {
  path: string;
  folder?: boolean;
  range?: MentionRange;
}): string {
  const base = `@${normalizeMentionPath(mention.path)}${mention.folder === true ? '/' : ''}`;
  return mention.range === undefined ? base : `${base}:${mention.range.start}-${mention.range.end}`;
}
