import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  LOCK_RETRY_ATTEMPTS,
  LOCK_RETRY_DELAY_MS,
  LOCK_RETRY_WINDOW_MS,
  acquireSingleInstanceLock,
  isAppImageLaunch,
  isUpdaterRelaunch,
} from './instance-lock';
import { SHUTDOWN_TIMEOUT_MS } from './shutdown';

interface LockLogger {
  logger: { warn: Mock; error: Mock };
  warn: Mock;
  error: Mock;
}

function createLogger(): LockLogger {
  const warn = vi.fn();
  const error = vi.fn();
  return { logger: { warn, error }, warn, error };
}

describe('isUpdaterRelaunch', () => {
  it('reads the variable electron-updater sets on the AppImage it spawns', () => {
    expect(isUpdaterRelaunch({ APPIMAGE_SILENT_INSTALL: 'true' })).toBe(true);
  });

  it('is false for an ordinary launch', () => {
    expect(isUpdaterRelaunch({})).toBe(false);
    expect(isUpdaterRelaunch({ APPIMAGE_SILENT_INSTALL: '1' })).toBe(false);
  });
});

describe('isAppImageLaunch', () => {
  it('is true when APPIMAGE names the running file', () => {
    expect(isAppImageLaunch({ APPIMAGE: '/tmp/Tuffcode-0.3.3-x86_64.AppImage' })).toBe(true);
  });

  it('is false for a deb, NSIS or unpackaged launch', () => {
    expect(isAppImageLaunch({})).toBe(false);
    expect(isAppImageLaunch({ APPIMAGE: '  ' })).toBe(false);
  });
});

describe('retry window', () => {
  it('covers the whole server shutdown budget plus a margin', () => {
    expect(LOCK_RETRY_WINDOW_MS).toBeGreaterThan(SHUTDOWN_TIMEOUT_MS);
    expect((LOCK_RETRY_ATTEMPTS - 1) * LOCK_RETRY_DELAY_MS).toBe(LOCK_RETRY_WINDOW_MS);
  });
});

describe('acquireSingleInstanceLock', () => {
  it('retries for an updater relaunch and acquires the lock once the parent releases it', async () => {
    let calls = 0;
    const request = vi.fn(() => {
      calls += 1;
      return calls >= 3;
    });
    const sleep = vi.fn(async () => undefined);
    const { logger, warn, error } = createLogger();

    const acquired = await acquireSingleInstanceLock({
      request,
      updaterRelaunch: true,
      logger,
      sleep,
    });

    expect(acquired).toBe(true);
    expect(request).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(LOCK_RETRY_DELAY_MS);
    expect(warn).toHaveBeenNthCalledWith(1, 'single instance lock busy, retrying', {
      attempt: 1,
      attempts: LOCK_RETRY_ATTEMPTS,
    });
    expect(warn).toHaveBeenNthCalledWith(2, 'single instance lock busy, retrying', {
      attempt: 2,
      attempts: LOCK_RETRY_ATTEMPTS,
    });
    expect(error).not.toHaveBeenCalled();
  });

  it('acquires when the parent releases after the previous 1.75 s window', async () => {
    let elapsed = 0;
    const previousAttempts = 6;
    const previousWindowMs = (previousAttempts - 1) * LOCK_RETRY_DELAY_MS;
    const releaseAt = previousWindowMs + LOCK_RETRY_DELAY_MS;
    const request = vi.fn(() => elapsed >= releaseAt);
    const sleep = vi.fn(async (ms: number) => {
      elapsed += ms;
    });
    const { logger, error } = createLogger();

    const acquired = await acquireSingleInstanceLock({
      request,
      updaterRelaunch: true,
      logger,
      sleep,
    });

    expect(acquired).toBe(true);
    expect(elapsed).toBeGreaterThan(previousWindowMs);
    expect(elapsed).toBeLessThanOrEqual(LOCK_RETRY_WINDOW_MS);
    expect(request.mock.calls.length).toBeGreaterThan(previousAttempts);
    expect(error).not.toHaveBeenCalled();
  });

  it('gives up after the bounded retries and logs it for an updater relaunch', async () => {
    const request = vi.fn(() => false);
    const sleep = vi.fn(async () => undefined);
    const { logger, warn, error } = createLogger();

    const acquired = await acquireSingleInstanceLock({
      request,
      updaterRelaunch: true,
      logger,
      sleep,
    });

    expect(acquired).toBe(false);
    expect(request).toHaveBeenCalledTimes(LOCK_RETRY_ATTEMPTS);
    expect(sleep).toHaveBeenCalledTimes(LOCK_RETRY_ATTEMPTS - 1);
    expect(warn).toHaveBeenCalledTimes(LOCK_RETRY_ATTEMPTS - 1);
    expect(error).toHaveBeenCalledWith('gave up waiting for the single instance lock', {
      attempts: LOCK_RETRY_ATTEMPTS,
    });
  });

  it('does not retry for an ordinary second launch', async () => {
    const request = vi.fn(() => false);
    const sleep = vi.fn(async () => undefined);
    const { logger, warn, error } = createLogger();

    const acquired = await acquireSingleInstanceLock({
      request,
      updaterRelaunch: false,
      logger,
      sleep,
    });

    expect(acquired).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('takes the lock on the first attempt without logging', async () => {
    const request = vi.fn(() => true);
    const sleep = vi.fn(async () => undefined);
    const { logger, warn, error } = createLogger();

    const acquired = await acquireSingleInstanceLock({
      request,
      updaterRelaunch: true,
      logger,
      sleep,
    });

    expect(acquired).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
