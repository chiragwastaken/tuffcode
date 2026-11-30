import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Newest mtime under a file or directory, including each directory's own mtime. A
 * deletion bumps only the parent directory, so file mtimes alone would miss a removed
 * source and leave a stale artifact in place.
 */
export function newestMtime(target) {
  const stat = statSync(target);
  if (stat.isFile()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.vite') continue;
    newest = Math.max(newest, newestMtime(join(target, entry.name)));
  }
  return newest;
}

/** True when any existing source is newer than the built artifact's mtime. */
export function isStale(built, sources) {
  return sources.some((source) => {
    try {
      return newestMtime(source) > built;
    } catch {
      return false;
    }
  });
}
