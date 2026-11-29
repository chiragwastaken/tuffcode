import { statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import { RpcError } from '../errors.js';

export type ShellExists = (command: string) => boolean;

/** Windows fallback order from spec section 14, used after `settings.shell`. */
export const WINDOWS_FALLBACK_SHELLS: readonly string[] = ['pwsh.exe', 'powershell.exe', 'cmd.exe'];

/** POSIX fallback order, used after `settings.shell` and `$SHELL`. */
export const POSIX_FALLBACK_SHELLS: readonly string[] = ['/bin/bash', '/bin/sh', '/bin/zsh'];

/** Fallback order for the current platform, used after `settings.shell`. */
export const FALLBACK_SHELLS: readonly string[] =
  process.platform === 'win32' ? WINDOWS_FALLBACK_SHELLS : POSIX_FALLBACK_SHELLS;

/** The quoting family of a resolved shell; the renderer needs it to build `cd`. */
export type ShellFamily = 'posix' | 'powershell' | 'cmd';

/** Classifies a resolved shell path by the quoting rules its `cd` needs. */
export function shellFamily(shell: string): ShellFamily {
  const name = (shell.split(/[\\/]/).at(-1) ?? '').toLowerCase();
  if (name === 'cmd' || name === 'cmd.exe') return 'cmd';
  if (name === 'pwsh' || name === 'pwsh.exe' || name === 'powershell' || name === 'powershell.exe') {
    return 'powershell';
  }
  return 'posix';
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function pathEntries(): string[] {
  const value = process.env.PATH ?? process.env.Path ?? '';
  return value.split(delimiter).filter((entry) => entry.length > 0);
}

/**
 * True when `command` is an absolute path to a file or resolves to one on `PATH`.
 * Windows tries `PATHEXT` extensions for extensionless names, matching `where.exe`.
 */
export function commandExists(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  if (isAbsolute(trimmed)) return isFile(trimmed);
  const extensions =
    process.platform === 'win32' && extname(trimmed).length === 0
      ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext.length > 0)
      : [];
  for (const dir of pathEntries()) {
    if (isFile(join(dir, trimmed))) return true;
    for (const extension of extensions) {
      if (isFile(join(dir, `${trimmed}${extension}`))) return true;
    }
  }
  return false;
}

/**
 * Every shell candidate in priority order, repeats included: `settings.shell` when
 * configured, then `$SHELL` on POSIX, then the platform fallbacks. `resolveShell`
 * dedupes this list for probing but renders this exact order in its error, so a
 * configured shell that repeats a fallback keeps the historical Windows message.
 */
export function rawShellCandidates(
  settingsShell: string | null,
  envShell: string | null | undefined = process.env.SHELL,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const candidates: string[] = [];
  const configured = settingsShell?.trim() ?? '';
  if (configured.length > 0) candidates.push(configured);
  const fromEnv = platform === 'win32' ? '' : (envShell?.trim() ?? '');
  if (fromEnv.length > 0) candidates.push(fromEnv);
  candidates.push(...(platform === 'win32' ? WINDOWS_FALLBACK_SHELLS : POSIX_FALLBACK_SHELLS));
  return candidates;
}

/** Ordered shell candidates for `platform`, deduplicated so each shell is probed once. */
export function shellCandidates(
  settingsShell: string | null,
  envShell: string | null | undefined = process.env.SHELL,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const candidates = rawShellCandidates(settingsShell, envShell, platform);
  return candidates.filter((candidate, index) => candidates.indexOf(candidate) === index);
}

/**
 * Resolves the shell for a new pty: `settings.shell` when it exists, then `$SHELL`
 * on POSIX, then the platform fallback list. A configured shell that is not
 * installed falls through to the defaults instead of failing the open.
 */
export function resolveShell(
  settingsShell: string | null,
  shellExists: ShellExists = commandExists,
  envShell: string | null | undefined = process.env.SHELL,
): string {
  const candidates = shellCandidates(settingsShell, envShell);
  for (const candidate of candidates) {
    if (shellExists(candidate)) return candidate;
  }
  const tried = rawShellCandidates(settingsShell, envShell, process.platform);
  throw new RpcError('internal', `no usable shell found (tried ${tried.join(', ')})`);
}
