import type { Logger } from '@tuffcode/shared';
import { SHUTDOWN_TIMEOUT_MS } from './shutdown';

/**
 * Set by electron-updater's AppImageUpdater on the binary it spawns after an install
 * (`electron-updater/out/AppImageUpdater.js`), so the child can tell that it is the
 * relaunch of a running instance rather than an ordinary second launch.
 */
export const UPDATER_RELAUNCH_ENV = 'APPIMAGE_SILENT_INSTALL';

export const LOCK_RETRY_DELAY_MS = 350;

/** Room past the shutdown budget so the last attempt lands after will-quit. */
const LOCK_RETRY_MARGIN_MS = 250;

/** Attempts needed to cover a full server shutdown plus the margin. */
export const LOCK_RETRY_ATTEMPTS =
  Math.ceil((SHUTDOWN_TIMEOUT_MS + LOCK_RETRY_MARGIN_MS) / LOCK_RETRY_DELAY_MS) + 1;

/** Time the attempts span, from the first failure to the last attempt. */
export const LOCK_RETRY_WINDOW_MS = (LOCK_RETRY_ATTEMPTS - 1) * LOCK_RETRY_DELAY_MS;

export function isUpdaterRelaunch(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[UPDATER_RELAUNCH_ENV] === 'true';
}

/**
 * True when this process is the AppImage an update is replacing. The deb relauncher and
 * the NSIS installer wait for this process to exit, so only the AppImage path needs the
 * lock released before the process exits.
 */
export function isAppImageLaunch(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = env['APPIMAGE'];
  return path !== undefined && path.trim().length > 0;
}

export interface AcquireSingleInstanceLockOptions {
  request: () => boolean;
  /** True only for the process electron-updater spawned to replace this one. */
  updaterRelaunch: boolean;
  logger: Pick<Logger, 'warn' | 'error'>;
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Takes the single-instance lock, retrying only for an updater relaunch. The old
 * process may still be shutting down after it spawns the new binary, and its lock
 * survives until it exits or calls `releaseSingleInstanceLock`.
 *
 * An ordinary second launch tries once and returns false, so it still exits
 * immediately. The retry is bounded so a stuck parent cannot leave two instances
 * running.
 */
export async function acquireSingleInstanceLock(
  options: AcquireSingleInstanceLockOptions,
): Promise<boolean> {
  const attempts = options.updaterRelaunch ? (options.attempts ?? LOCK_RETRY_ATTEMPTS) : 1;
  const delayMs = options.delayMs ?? LOCK_RETRY_DELAY_MS;
  const sleep =
    options.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.request()) return true;
    if (attempt === attempts) break;
    options.logger.warn('single instance lock busy, retrying', { attempt, attempts });
    await sleep(delayMs);
  }

  if (options.updaterRelaunch) {
    options.logger.error('gave up waiting for the single instance lock', { attempts });
  }
  return false;
}
