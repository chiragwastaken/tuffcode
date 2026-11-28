import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, extname, join } from 'node:path';

export type ResolveCommand = (name: string) => Promise<string | null>;

/** Runs `where`/`which`/`sh` and returns stdout. Injected in tests. */
export type CommandProbe = (file: string, args: string[]) => Promise<string>;

export interface ResolveCommandOptions {
  platform?: NodeJS.Platform;
  probe?: CommandProbe;
  /** PATH used by the final scan; defaults to the process PATH. */
  pathEnv?: string;
}

function defaultProbe(file: string, args: string[]): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(file, args, { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
    if (error) reject(error);
    else resolve(stdout);
  });
  return promise;
}

/** Suffixes `where` may list, or that a shim may sit beside, in preference order. */
const WINDOWS_SUFFIXES = ['.exe', '.com', '.cmd', '.bat'] as const;

function outputLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function firstLine(output: string): string | null {
  return outputLines(output)[0] ?? null;
}

/**
 * Picks a spawnable Windows entry from `where` output. `where` lists the extensionless
 * npm shim before `codex.cmd`, and CreateProcess appends only `.exe` to an extensionless
 * path, so the shim dies on spawn. Prefer a listed `.exe` (then `.com`, `.cmd`, `.bat`);
 * for an extensionless entry derive `<shim><suffix>` and accept it only when it exists.
 * Nothing spawnable means null rather than a path that cannot start.
 */
function windowsExecutable(output: string): string | null {
  const listed = outputLines(output);
  const bySuffix = new Map<string, string>();
  const extensionless: string[] = [];
  for (const entry of listed) {
    const extension = extname(entry).toLowerCase();
    if (extension.length === 0) {
      extensionless.push(entry);
      continue;
    }
    if ((WINDOWS_SUFFIXES as readonly string[]).includes(extension) && !bySuffix.has(extension)) {
      bySuffix.set(extension, entry);
    }
  }
  for (const suffix of WINDOWS_SUFFIXES) {
    const direct = bySuffix.get(suffix);
    if (direct !== undefined) return direct;
  }
  for (const base of extensionless) {
    for (const suffix of WINDOWS_SUFFIXES) {
      if (existsSync(`${base}${suffix}`)) return `${base}${suffix}`;
    }
  }
  return null;
}

/** Last resort when neither `which` nor `sh` can answer: look for an executable on PATH. */
function scanPath(name: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not executable or not here; keep looking
    }
  }
  return null;
}

/**
 * Locates an executable on PATH. Windows uses `where`; posix tries `which`, then
 * `sh -c 'command -v "$1"'`, then a PATH scan, because minimal images ship without
 * `which`. Results, hits and misses alike, are cached per name so a turn never spawns
 * the lookup twice.
 */
export function createResolveCommand(options: ResolveCommandOptions = {}): ResolveCommand {
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? defaultProbe;
  const pathEnv = options.pathEnv ?? process.env['PATH'] ?? process.env['Path'] ?? '';
  const cache = new Map<string, string | null>();

  return async (name) => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;
    let resolved: string | null = null;
    const attempts: ReadonlyArray<readonly [string, string[]]> =
      platform === 'win32'
        ? [['where', [name]]]
        : [
            ['which', [name]],
            ['sh', ['-c', 'command -v "$1"', 'sh', name]],
          ];
    for (const [file, args] of attempts) {
      try {
        const output = await probe(file, args);
        resolved = platform === 'win32' ? windowsExecutable(output) : firstLine(output);
      } catch {
        resolved = null;
      }
      if (resolved !== null) break;
    }
    if (resolved === null && platform !== 'win32') resolved = scanPath(name, pathEnv);
    cache.set(name, resolved);
    return resolved;
  };
}
