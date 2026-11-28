import { readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

const LONG_PATH_PREFIX = '\\\\?\\';
const UNC_PREFIX = '\\\\';
const LONG_PATH_THRESHOLD = 248;

const isWindows = process.platform === 'win32';

/**
 * Normalize separators and dot segments. A `\\?\` prefix is preserved rather than
 * folded into the normalized body.
 */
export function normalizePath(input: string): string {
  if (input.length === 0) return input;
  let value = isWindows ? input.replace(/\//g, '\\') : input;
  const prefixed = isWindows && value.startsWith(LONG_PATH_PREFIX);
  if (prefixed) value = value.slice(LONG_PATH_PREFIX.length);
  const normalized = normalize(value);
  return prefixed ? `${LONG_PATH_PREFIX}${normalized}` : normalized;
}

/**
 * Add the Windows extended-length prefix (`\\?\`) when an absolute path is at least
 * 248 characters. Paths that are relative or already prefixed are returned normalized.
 */
export function toLongPath(input: string): string {
  const normalized = normalizePath(input);
  if (!isWindows || !isAbsolute(normalized) || normalized.startsWith(LONG_PATH_PREFIX)) {
    return normalized;
  }
  if (normalized.length < LONG_PATH_THRESHOLD) return normalized;
  if (normalized.startsWith(UNC_PREFIX)) {
    return `${LONG_PATH_PREFIX}UNC\\${normalized.slice(UNC_PREFIX.length)}`;
  }
  return `${LONG_PATH_PREFIX}${normalized}`;
}

/**
 * Resolves a path that may not exist yet to its real form. Symlinks are followed, so a
 * link inside a root that points elsewhere compares as its target, including a dangling
 * link whose target would be created outside. The nearest existing ancestor is resolved
 * with `realpath` and the missing tail is re-appended, which also folds Windows 8.3
 * aliases (`RUNNER~1`) onto the directory they name.
 */
function realPath(input: string): string {
  const resolved = resolve(normalizePath(input));
  const missing: string[] = [];
  const seen = new Set<string>();
  let current = resolved;
  for (;;) {
    const key = isWindows ? current.toLowerCase() : current;
    if (seen.has(key)) return resolved;
    seen.add(key);
    try {
      const real = realpathSync.native(current);
      return normalizePath(join(real, ...missing.toReversed()));
    } catch {
      const link = readLink(current);
      if (link !== null) {
        // `realpath` refuses dangling and cyclic links, so follow the link text itself.
        current = isAbsolute(link) ? normalizePath(link) : resolve(dirname(current), link);
        continue;
      }
      const parent = dirname(current);
      if (parent === current) return resolved;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** Link target text for `path`, or null when it is not a symbolic link or junction. */
function readLink(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

function canonical(input: string): string {
  const real = realPath(input);
  return isWindows ? real.toLowerCase() : real;
}

/**
 * True when `target` is `root` itself or a descendant of `root`. `..` segments are
 * resolved first and symlinks are followed, so an escaping relative path or a link that
 * points outside the root returns false. Case-insensitive on Windows.
 */
export function isInside(root: string, target: string): boolean {
  const base = canonical(root);
  const candidate = canonical(target);
  if (base === candidate) return true;
  const rel = relative(base, candidate);
  if (rel.length === 0) return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve `rel` against `root`, throwing when the result escapes the root. Used by
 * file tools that must never touch paths outside the worktree. Containment compares real
 * paths, so a symlink inside `root` that points outside is refused while one that
 * resolves back inside still works.
 */
export function resolveWithin(root: string, rel: string): string {
  const base = resolve(normalizePath(root));
  const candidate = resolve(base, normalizePath(rel));
  if (!isInside(base, candidate)) {
    throw new Error(`path escapes root: ${rel}`);
  }
  return candidate;
}
