import { spawn } from 'node:child_process';

/** The subset of a child process the tree helpers need. */
export interface ProcessTreeChild {
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): unknown;
}

/**
 * Spawn options that put the child in its own process group on posix, so the whole tree
 * can be signalled through `-pid`. Windows has no process groups; `taskkill /T` walks the
 * tree there instead.
 */
export function processTreeSpawnOptions(platform: NodeJS.Platform = process.platform): {
  detached: boolean;
} {
  return { detached: platform !== 'win32' };
}

/**
 * Signals a posix process group. A group whose processes already exited reports ESRCH;
 * any other failure still leaves the caller's direct signal as the fallback, so shutdown
 * paths never throw.
 */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: every process in the group has exited.
  }
}

function signalDirect(child: ProcessTreeChild, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // The child already exited.
  }
}

/** Windows tree kill: `taskkill /T /F`, with a direct signal only as a fallback. */
function killWindowsTree(pid: number | undefined, child: ProcessTreeChild | null): void {
  if (pid === undefined) {
    if (child !== null) signalDirect(child, 'SIGKILL');
    return;
  }
  try {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => {
      if (child !== null) signalDirect(child, 'SIGKILL');
    });
    killer.unref();
  } catch {
    if (child !== null) signalDirect(child, 'SIGKILL');
  }
}

/**
 * Kills a child and every process it started. A posix child must have been spawned with
 * `processTreeSpawnOptions()`, which makes it the leader of its own process group. A bare
 * pid is accepted for processes whose handle is owned elsewhere, such as a pty.
 */
export function killProcessTree(
  target: ProcessTreeChild | number,
  platform: NodeJS.Platform = process.platform,
): void {
  const pid = typeof target === 'number' ? target : target.pid;
  const child = typeof target === 'number' ? null : target;
  if (pid === undefined || pid <= 0) {
    if (child !== null) signalDirect(child, 'SIGKILL');
    return;
  }
  if (platform === 'win32') {
    killWindowsTree(pid, child);
    return;
  }
  signalGroup(pid, 'SIGKILL');
  if (child !== null) signalDirect(child, 'SIGKILL');
}

/**
 * Graceful first phase of a terminate: SIGTERM the whole group on posix, followed by
 * `killProcessTree` once the grace period ends. Windows has no graceful tree signal, so
 * the tree is killed outright there.
 */
export function terminateProcessTree(
  child: ProcessTreeChild,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') {
    killProcessTree(child, platform);
    return;
  }
  const pid = child.pid;
  if (pid !== undefined && pid > 0) signalGroup(pid, 'SIGTERM');
  signalDirect(child, 'SIGTERM');
}
