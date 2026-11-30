import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname } from 'node:path';

export type ResolveCommand = (name: string) => Promise<string | null>;

/** Runs `where`/`which` and returns stdout. Injected in tests. */
export type CommandProbe = (file: string, args: string[]) => Promise<string>;

export interface ResolveCommandOptions {
  platform?: NodeJS.Platform;
  probe?: CommandProbe;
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

/**
 * Locates an executable on PATH through `where` on Windows and `which` elsewhere.
 * Results, hits and misses alike, are cached per name so a turn never spawns the
 * lookup twice.
 */
export function createResolveCommand(options: ResolveCommandOptions = {}): ResolveCommand {
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? defaultProbe;
  const cache = new Map<string, string | null>();

  return async (name) => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;
    let resolved: string | null = null;
    try {
      const output = await probe(platform === 'win32' ? 'where' : 'which', [name]);
      resolved = platform === 'win32' ? windowsExecutable(output) : firstLine(output);
    } catch {
      resolved = null;
    }
    cache.set(name, resolved);
    return resolved;
  };
}
