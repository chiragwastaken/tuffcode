import { directoryOf } from '../diff/diff-model';

/**
 * One-slot hand-off from the diff panel to the terminal panel: "open a terminal
 * at this file's directory". A slot keeps the request alive when the terminal
 * tab mounts after the menu action, without a global store.
 */

let pending: string | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function requestTerminalAt(path: string): void {
  pending = path;
  emit();
}

/** Consumes the pending path, if any. */
export function takeTerminalRequest(): string | null {
  const path = pending;
  pending = null;
  return path;
}

export function subscribeTerminalRequests(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type TerminalShellFamily = 'posix' | 'powershell' | 'cmd';

/**
 * The shell family the terminal resolves for this host. AppShell records the host
 * platform on the root element from the bootstrap, so a browser driving a remote server
 * quotes for the server's shell, not for the client's.
 */
function detectedShellFamily(): TerminalShellFamily {
  const platform =
    (typeof document === 'undefined' ? '' : (document.documentElement.dataset.platform ?? '')) ||
    (typeof navigator === 'undefined' ? '' : navigator.platform) ||
    '';
  return /^win/i.test(platform) ? 'powershell' : 'posix';
}

/**
 * A `cd` for the thread's shell. The server reports the family it resolved, because the
 * shell is user configured: `cmd.exe` treats single quotes literally, PowerShell doubles
 * a single quote, and a POSIX shell escapes it as `'\''`. All three keep `$`, a backtick,
 * `!` and spaces literal, so no character reaches the shell as syntax.
 */
export function terminalCdCommand(
  path: string,
  family: TerminalShellFamily = detectedShellFamily(),
): string {
  const directory = directoryOf(path);
  const target = directory === '' ? '.' : directory;
  const quoted =
    family === 'powershell'
      ? `'${target.replaceAll("'", "''")}'`
      : family === 'cmd'
        ? `"${target}"`
        : `'${target.replaceAll("'", "'\\''")}'`;
  return `cd ${quoted}\r`;
}