import {
  formatMention,
  normalizeMentionPath,
  type MentionRange,
} from '../../../../../packages/shared/src/mentions';
import type { RpcClient } from '../../rpc/client';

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

/** The `@query` the caret sits at, or null when the caret is not at the end of one. */
export interface MentionQuery {
  /** Index of the `@`. */
  start: number;
  /** Index just past the query, which is where the palette replaces text. */
  end: number;
  query: string;
}

const PATH_CHAR = /[A-Za-z0-9_./#\\-]/;

/**
 * Finds the mention being typed at `caret`. The same boundary rule as the shared
 * grammar applies, so an email address or a word-internal decorator never opens the
 * palette. The caret must be at the end of the typed path, because that is where the
 * palette replaces text; a caret inside a finished range leaves the palette closed.
 */
export function mentionQueryAt(value: string, caret: number): MentionQuery | null {
  const at = Math.max(0, Math.min(caret, value.length));
  const start = value.lastIndexOf('@', at - 1);
  if (start < 0) return null;
  if (start > 0 && !/[\s(]/.test(value[start - 1] ?? '')) return null;
  let end = start + 1;
  while (end < value.length && PATH_CHAR.test(value[end] ?? '')) end += 1;
  if (at !== end) return null;
  return { start, end, query: value.slice(start + 1, end) };
}

export interface MentionInsertion {
  text: string;
  caret: number;
}

/**
 * Replaces the typed `@query` with the canonical mention. A file or range is followed
 * by one space when the next character is not already whitespace; a folder keeps the
 * palette open on its children, so it gets no space.
 */
export function insertMention(
  value: string,
  trigger: MentionQuery,
  mention: { path: string; folder?: boolean; range?: MentionRange },
): MentionInsertion {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  const formatted = formatMention(mention);
  const separator = mention.folder === true || /^\s/.test(after) ? '' : ' ';
  const inserted = `${formatted}${separator}`;
  return { text: `${before}${inserted}${after}`, caret: before.length + inserted.length };
}

/** One palette row: a file, or a folder derived from the file paths. */
export interface MentionPaletteEntry extends MentionCandidate {
  folder: boolean;
}

/**
 * Every file plus every folder its path implies, with recent picks attached. Built once
 * per file list and query-independent, so typing only re-ranks.
 */
export function mentionCandidates(
  paths: readonly string[],
  recent: ReadonlyMap<string, number> = new Map(),
): MentionPaletteEntry[] {
  const entries = new Map<string, MentionPaletteEntry>();
  const add = (path: string, folder: boolean): void => {
    if (entries.has(path)) return;
    const lastUsedAt = recent.get(path);
    entries.set(path, {
      path,
      folder,
      ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
    });
  };
  for (const raw of paths) {
    const path = normalizeMentionPath(raw);
    if (path.length === 0) continue;
    add(path, false);
    let slash = path.indexOf('/');
    while (slash > 0) {
      add(path.slice(0, slash), true);
      slash = path.indexOf('/', slash + 1);
    }
  }
  return [...entries.values()];
}

/**
 * Ranks the palette for the typed query. `rankMentionPaths` is the only ordering
 * source; this maps its result back to the folder-marked rows without re-sorting.
 */
export function rankMentionPalette(
  query: string,
  candidates: readonly MentionPaletteEntry[],
): MentionPaletteEntry[] {
  const byPath = new Map(candidates.map((entry) => [entry.path, entry]));
  const ranked: MentionPaletteEntry[] = [];
  for (const candidate of rankMentionPaths(query, candidates)) {
    const entry = byPath.get(candidate.path);
    if (entry !== undefined) ranked.push(entry);
  }
  return ranked;
}

/** The file list the palette offers, plus whether the server capped it. */
export interface MentionFiles {
  paths: string[];
  truncated: boolean;
}

const filesCache = new Map<string, Promise<MentionFiles>>();

/** Reads a thread's file list once; every palette open in the session shares it. */
export function loadMentionFiles(
  rpc: Pick<RpcClient, 'request'>,
  threadId: string,
): Promise<MentionFiles> {
  const cached = filesCache.get(threadId);
  if (cached !== undefined) return cached;
  const pending = rpc.request('files.tree', { threadId }).then((result) => ({
    paths: result.paths,
    truncated: result.truncated,
  }));
  filesCache.set(threadId, pending);
  void pending.catch(() => filesCache.delete(threadId));
  return pending;
}

/** Where recent mention picks are kept; `localStorage` in the renderer, a fake in tests. */
export interface MentionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const RECENT_KEY = 'tuffcode.mentions.recent';
const RECENT_LIMIT = 32;

/** Picked mention paths and when they were picked, newest first is not implied here. */
export function readRecentMentions(
  storage: MentionStorage | undefined = globalThis.localStorage,
): Map<string, number> {
  if (storage === undefined) return new Map();
  try {
    const raw = storage.getItem(RECENT_KEY);
    if (raw === null) return new Map();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return new Map();
    const recent = new Map<string, number>();
    for (const [path, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value)) recent.set(path, value);
    }
    return recent;
  } catch {
    return new Map();
  }
}

/** Records one pick and returns the recent map trimmed to the newest entries. */
export function rememberMention(
  path: string,
  storage: MentionStorage | undefined = globalThis.localStorage,
  now: number = Date.now(),
): Map<string, number> {
  const recent = readRecentMentions(storage);
  recent.set(normalizeMentionPath(path), now);
  const trimmed = new Map(
    [...recent.entries()]
      .toSorted((left, right) => right[1] - left[1])
      .slice(0, RECENT_LIMIT),
  );
  if (storage !== undefined) {
    try {
      storage.setItem(RECENT_KEY, JSON.stringify(Object.fromEntries(trimmed)));
    } catch {
      // A full or blocked storage must not break the composer.
    }
  }
  return trimmed;
}
