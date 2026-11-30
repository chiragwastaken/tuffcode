import { normalizeMentionPath } from '../../../../../packages/shared/src/mentions';

/**
 * One file or folder the palette may offer. `lastUsedAt` is an epoch-ms timestamp from
 * the composer's recent-mention history; a candidate with no history sorts last.
 */
export interface MentionCandidate {
  path: string;
  lastUsedAt?: number;
}

/** The palette never shows more than this many rows. */
export const MENTION_RESULT_LIMIT = 8;

const BASENAME_PREFIX_WEIGHT = 4;
const SEGMENT_BOUNDARY_WEIGHT = 2;
const RECENCY_WEIGHT = 1;

/**
 * Ranks the palette rows for the text typed after `@`. Case is significant
 * (`core.ignorecase=false` here), so `app` never matches `App.ts`. The score weighs a
 * basename prefix over a segment-boundary match over any history at all; ties fall back
 * to the newest `lastUsedAt` and then to code-unit path order, which is identical on
 * every machine. Returns candidates with normalized `/` paths.
 */
export function rankMentionPaths(
  query: string,
  candidates: readonly MentionCandidate[],
): MentionCandidate[] {
  const folderQuery = query.endsWith('/');
  const needle = normalizeMentionPath(query).replace(/\/+$/, '');
  const ranked: { candidate: MentionCandidate; score: number }[] = [];

  for (const raw of candidates) {
    const path = normalizeMentionPath(raw.path);
    if (needle.length > 0) {
      if (folderQuery) {
        if (!path.startsWith(`${needle}/`)) continue;
      } else if (!path.includes(needle)) {
        continue;
      }
    }
    const candidate: MentionCandidate = {
      path,
      ...(raw.lastUsedAt === undefined ? {} : { lastUsedAt: raw.lastUsedAt }),
    };
    let score = 0;
    if (needle.length > 0) {
      const basenamePrefix = path.slice(path.lastIndexOf('/') + 1).startsWith(needle) ? 1 : 0;
      const boundary = path.startsWith(needle) || path.includes(`/${needle}`) ? 1 : 0;
      const recency = candidate.lastUsedAt === undefined ? 0 : 1;
      score =
        basenamePrefix * BASENAME_PREFIX_WEIGHT +
        boundary * SEGMENT_BOUNDARY_WEIGHT +
        recency * RECENCY_WEIGHT;
    }
    ranked.push({ candidate, score });
  }

  ranked.sort((left, right) => {
    if (left.score !== right.score) return right.score - left.score;
    const leftUsed = left.candidate.lastUsedAt ?? -1;
    const rightUsed = right.candidate.lastUsedAt ?? -1;
    if (leftUsed !== rightUsed) return rightUsed - leftUsed;
    if (left.candidate.path === right.candidate.path) return 0;
    return left.candidate.path < right.candidate.path ? -1 : 1;
  });

  return ranked.slice(0, MENTION_RESULT_LIMIT).map((entry) => entry.candidate);
}
