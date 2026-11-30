import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { estimateTokens } from '@tuffcode/prompt';
import { isInside, parseMentionTokens, resolveWithin, type MentionToken } from '@tuffcode/shared';

/**
 * Turns `@path` mentions into one bounded prompt section. The transcript keeps the text
 * the user typed; only the prompt gains file content, which is why the guards here are
 * strict: a mention is a file read the model can ask for by writing text, so it must not
 * escape the worktree or bypass the secret-file confirmation the attachment path has.
 */
export const MENTION_FILE_MAX_BYTES = 256 * 1024;
export const MENTION_LINE_LIMIT = 400;
export const MENTION_TOKEN_BUDGET = 2000;
export const MENTIONED_FILES_HEADING = '## Mentioned files';

/** Files whose content is refused unless the caller confirms the exact path. */
export function isSecretShaped(path: string): boolean {
  const name = basename(path).toLowerCase();
  return (
    name === '.env' ||
    name.startsWith('.env.') ||
    name.endsWith('.pem') ||
    name.endsWith('.key') ||
    name.startsWith('id_') ||
    name === 'secrets.bin'
  );
}

export interface MentionRefusal {
  path: string;
  reason: string;
}

export interface MentionExpansion {
  /** The rendered section, empty when the message has no valid mention. */
  text: string;
  /** Paths whose content made it into the section. */
  included: string[];
  /** Paths refused for a guard, never carrying content. */
  refused: MentionRefusal[];
  /** Paths listed without content because the token budget was spent. */
  deferred: string[];
}

export interface ExpandMentionOptions {
  /** Worktree root; every token resolves inside it. */
  root: string;
  message: string;
  /** Mention paths the user explicitly confirmed despite the secret guard. */
  confirmedSecrets?: readonly string[];
  budgetTokens?: number;
}

interface RenderedFile {
  heading: string;
  body: string;
}

function tokenKey(token: MentionToken): string {
  const range = token.range === undefined ? '' : `:${token.range.start}-${token.range.end}`;
  return token.path + range;
}

function readLines(path: string): string[] {
  const buffer = readFileSync(path);
  if (buffer.includes(0)) throw new Error('binary file (NUL byte)');
  return buffer.toString('utf8').split(/\r?\n/);
}

/** Numbered lines, one-based and inclusive, clipped to the file. */
function numbered(lines: readonly string[], start: number, end: number): string {
  const first = Math.max(1, start);
  const last = Math.min(lines.length, end);
  if (first > last) return '';
  const width = String(last).length;
  const out: string[] = [];
  for (let line = first; line <= last; line += 1) {
    out.push(`${String(line).padStart(width, ' ')} | ${lines[line - 1] ?? ''}`);
  }
  return out.join('\n');
}

export function expandMentionFiles(options: ExpandMentionOptions): MentionExpansion {
  const budget = options.budgetTokens ?? MENTION_TOKEN_BUDGET;
  const confirmed = new Set(options.confirmedSecrets ?? []);
  const expansion: MentionExpansion = { text: '', included: [], refused: [], deferred: [] };
  const seen = new Set<string>();
  const files: RenderedFile[] = [];
  const pathOnly: RenderedFile[] = [];

  const render = (): string => {
    if (files.length === 0 && pathOnly.length === 0) return '';
    const blocks = [...files, ...pathOnly].map((entry) => `### ${entry.heading}\n${entry.body}`);
    return `${MENTIONED_FILES_HEADING}\n${blocks.join('\n\n')}`;
  };

  for (const token of parseMentionTokens(options.message)) {
    const key = tokenKey(token);
    if (seen.has(key)) continue;
    seen.add(key);

    if (isSecretShaped(token.path) && !confirmed.has(token.path)) {
      expansion.refused.push({ path: token.path, reason: 'secret-shaped file; confirm it explicitly' });
      pathOnly.push({ heading: token.path, body: 'Refused: secret-shaped file. Confirm it explicitly to include it.' });
      continue;
    }

    let target: string;
    try {
      target = resolveWithin(options.root, token.path);
      // resolveWithin is lexical; a symlink can still point outside the worktree.
      const realRoot = realpathSync(options.root);
      const realTarget = realpathSync(target);
      if (!isInside(realRoot, realTarget)) throw new Error('symlink escapes the worktree');
      target = realTarget;
      // The mention name can be an innocent alias for a secret, so the guard runs on
      // the resolved file as well as on the typed path.
      if (
        isSecretShaped(realTarget) &&
        !confirmed.has(token.path) &&
        !confirmed.has(basename(realTarget))
      ) {
        throw new Error('secret-shaped file; confirm it explicitly');
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'cannot resolve path';
      expansion.refused.push({ path: token.path, reason });
      pathOnly.push({ heading: token.path, body: `Refused: ${reason}.` });
      continue;
    }

    let stats;
    try {
      stats = statSync(target);
    } catch {
      expansion.refused.push({ path: token.path, reason: 'file not found' });
      pathOnly.push({ heading: token.path, body: 'Refused: file not found.' });
      continue;
    }
    if (token.folder || stats.isDirectory()) {
      pathOnly.push({ heading: `${token.path}/`, body: 'Open with read to list this folder.' });
      continue;
    }
    if (stats.size > MENTION_FILE_MAX_BYTES) {
      expansion.refused.push({ path: token.path, reason: 'larger than 256 KB' });
      pathOnly.push({ heading: token.path, body: 'Refused: larger than 256 KB. Open with read instead.' });
      continue;
    }

    let lines: string[];
    try {
      lines = readLines(target);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'cannot read file';
      expansion.refused.push({ path: token.path, reason });
      pathOnly.push({ heading: token.path, body: `Refused: ${reason}.` });
      continue;
    }

    const start = token.range?.start ?? 1;
    const end = token.range?.end ?? start + MENTION_LINE_LIMIT - 1;
    const body = numbered(lines, start, end);
    if (body.length === 0) {
      expansion.refused.push({ path: token.path, reason: 'range is past the end of the file' });
      pathOnly.push({ heading: `${token.path}:${start}-${end}`, body: 'Refused: range is past the end of the file.' });
      continue;
    }
    const heading = `${token.path}:${Math.max(1, start)}-${Math.min(lines.length, end)}`;
    files.push({ heading, body });
    if (estimateTokens(render()) > budget) {
      files.pop();
      expansion.deferred.push(token.path);
      pathOnly.push({ heading, body: 'Open with read instead: the mention budget is spent.' });
      continue;
    }
    expansion.included.push(token.path);
  }

  expansion.text = render();
  return expansion;
}
