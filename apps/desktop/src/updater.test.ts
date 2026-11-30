import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Logger } from '@tuffcode/shared';
import type { ResolvedUpdateFileInfo, UpdateInfo } from 'electron-updater';
// The package root is mocked below; these deep imports keep the real provider logic
// available so the feed file name is pinned against electron-updater, not a copy.
import { Provider } from 'electron-updater/out/providers/Provider.js';
import { getChannelFilename } from 'electron-updater/out/util.js';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyUpdateChannel,
  checkNow,
  checkUpdatesOnStart,
  resolveUpdateChannel,
  setupUpdater,
  storedUpdateChannel,
  updateChannelFeed,
  updaterEnabled,
  type UpdateChannel,
} from './updater';

const appMock = vi.hoisted(() => {
  const handlers = new Map<string, () => void>();
  return {
    isPackaged: true,
    getVersion: vi.fn<() => string>(),
    releaseSingleInstanceLock: vi.fn<() => void>(),
    handlers,
    on: (event: string, handler: () => void): void => {
      handlers.set(event, handler);
    },
  };
});

const electronAutoUpdaterMock = vi.hoisted(() => {
  const handlers = new Map<string, () => void>();
  return {
    handlers,
    once: (event: string, handler: () => void): void => {
      handlers.set(event, handler);
    },
    emit: (event: string): void => {
      const handler = handlers.get(event);
      handlers.delete(event);
      handler?.();
    },
    clear: (): void => {
      handlers.clear();
    },
  };
});

const dialogMock = vi.hoisted(() => ({
  showMessageBox: vi.fn<() => Promise<{ response: number }>>(),
}));

vi.mock('electron', () => ({
  app: appMock,
  autoUpdater: electronAutoUpdaterMock,
  dialog: dialogMock,
}));

const updaterMock = vi.hoisted(() => {
  const handlers = new Map<string, (payload: unknown) => void>();
  let channel: string | null = null;
  return {
    handlers,
    autoUpdater: {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      autoRunAppAfterInstall: false,
      allowPrerelease: false,
      allowDowngrade: false,
      // AppUpdater's channel setter always turns allowDowngrade on. Mirroring that here
      // is what makes the stable branch in applyUpdateChannel observable: without the
      // explicit reset the flag stays true and the stable assertions fail.
      get channel(): string | null {
        return channel;
      },
      set channel(value: string | null) {
        channel = value;
        this.allowDowngrade = true;
      },
      on: (event: string, handler: (payload: unknown) => void): void => {
        handlers.set(event, handler);
      },
      checkForUpdates:
        vi.fn<
          () => Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string } } | null>
        >(),
      isUpdaterActive: vi.fn<() => boolean>(),
      setFeedURL: vi.fn<(options: { provider: string; url: string }) => void>(),
      quitAndInstall: vi.fn<(isSilent?: boolean, isForceRunAfter?: boolean) => void>(),
    },
  };
});

vi.mock('electron-updater', () => ({ default: { autoUpdater: updaterMock.autoUpdater } }));

interface LogCall {
  level: string;
  message: string;
  fields: Record<string, unknown> | undefined;
}

function createLogger(): { logger: Logger; calls: LogCall[] } {
  const calls: LogCall[] = [];
  const record =
    (level: string) =>
    (message: string, fields?: Record<string, unknown>): void => {
      calls.push({ level, message, fields });
    };
  const logger: Logger = {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    child: () => logger,
    flush: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  return { logger, calls };
}

function createWindow(destroyed = false): BrowserWindow {
  return { isDestroyed: () => destroyed } as unknown as BrowserWindow;
}

const tempDirs: string[] = [];

/** Mirrors the settings migration: one row per key with a JSON-encoded value. */
function settingsDb(rows: ReadonlyArray<readonly [string, string]>): string {
  const dir = mkdtempSync(join(tmpdir(), 'tuffcode-updater-'));
  tempDirs.push(dir);
  const file = join(dir, 'tuffcode.db');
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
  );
  const insert = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
  for (const [key, value] of rows) insert.run(key, value, new Date().toISOString());
  db.close();
  return file;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Mirrors the fpm target, which writes the package type into resources/package-type. */
function resourcesWithPackageType(type: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'tuffcode-resources-'));
  tempDirs.push(dir);
  writeFileSync(join(dir, 'package-type'), type);
  return dir;
}

const enabledOptions = {
  env: {},
  packaged: true,
  platform: 'win32' as const,
  channel: 'stable' as const,
};

const appImageOptions = {
  env: { APPIMAGE: '/tmp/Tuffcode-0.3.3-x86_64.AppImage' },
  packaged: true,
  platform: 'linux' as const,
  channel: 'stable' as const,
};

function willQuit(): void {
  appMock.handlers.get('will-quit')?.();
}

beforeEach(() => {
  updaterMock.handlers.clear();
  appMock.handlers.clear();
  electronAutoUpdaterMock.clear();
  updaterMock.autoUpdater.autoDownload = false;
  updaterMock.autoUpdater.autoInstallOnAppQuit = false;
  // Reset the channel first: its setter turns allowDowngrade on, so the flags are
  // cleared after it to give every test the same starting state.
  updaterMock.autoUpdater.autoRunAppAfterInstall = false;
  updaterMock.autoUpdater.channel = null;
  updaterMock.autoUpdater.allowPrerelease = false;
  updaterMock.autoUpdater.allowDowngrade = false;
  updaterMock.autoUpdater.checkForUpdates.mockReset();
  updaterMock.autoUpdater.isUpdaterActive.mockReset();
  updaterMock.autoUpdater.isUpdaterActive.mockReturnValue(true);
  updaterMock.autoUpdater.setFeedURL.mockReset();
  updaterMock.autoUpdater.quitAndInstall.mockReset();
  appMock.getVersion.mockReset();
  appMock.getVersion.mockReturnValue('0.1.3');
  appMock.releaseSingleInstanceLock.mockReset();
  dialogMock.showMessageBox.mockReset();
  dialogMock.showMessageBox.mockResolvedValue({ response: 1 });
});

describe('updaterEnabled', () => {
  const appImageEnv = { APPIMAGE: '/tmp/Tuffcode.AppImage' };

  it('is on for a packaged Windows build with no opt-out flag', () => {
    expect(updaterEnabled({ env: {}, packaged: true, platform: 'win32' })).toBe(true);
  });

  it('is off for an unpackaged Windows build', () => {
    expect(updaterEnabled({ env: {}, packaged: false, platform: 'win32' })).toBe(false);
  });

  it('is off for a packaged Windows build with the opt-out flag', () => {
    expect(
      updaterEnabled({ env: { TUFFCODE_DISABLE_UPDATES: '1' }, packaged: true, platform: 'win32' }),
    ).toBe(false);
  });

  it('ignores any other value of the opt-out flag', () => {
    expect(
      updaterEnabled({ env: { TUFFCODE_DISABLE_UPDATES: '0' }, packaged: true, platform: 'win32' }),
    ).toBe(true);
  });

  it('is on for a packaged Linux AppImage', () => {
    expect(updaterEnabled({ env: appImageEnv, packaged: true, platform: 'linux' })).toBe(true);
  });

  it('is off for a packaged Linux AppImage with the opt-out flag', () => {
    expect(
      updaterEnabled({
        env: { ...appImageEnv, TUFFCODE_DISABLE_UPDATES: '1' },
        packaged: true,
        platform: 'linux',
      }),
    ).toBe(false);
  });

  it('is on for a packaged Linux deb', () => {
    expect(
      updaterEnabled({
        env: {},
        packaged: true,
        platform: 'linux',
        resourcesPath: resourcesWithPackageType('deb'),
      }),
    ).toBe(true);
  });

  it('trims the package type written by the fpm target', () => {
    expect(
      updaterEnabled({
        env: {},
        packaged: true,
        platform: 'linux',
        resourcesPath: resourcesWithPackageType('deb\n'),
      }),
    ).toBe(true);
  });

  it('is off for a packaged Linux deb with the opt-out flag', () => {
    expect(
      updaterEnabled({
        env: { TUFFCODE_DISABLE_UPDATES: '1' },
        packaged: true,
        platform: 'linux',
        resourcesPath: resourcesWithPackageType('deb'),
      }),
    ).toBe(false);
  });

  it('is off for a packaged Linux build that is neither an AppImage nor a deb', () => {
    expect(updaterEnabled({ env: {}, packaged: true, platform: 'linux' })).toBe(false);
  });

  it('is off for a packaged Linux build with neither marker and the opt-out flag', () => {
    expect(
      updaterEnabled({
        env: { TUFFCODE_DISABLE_UPDATES: '1' },
        packaged: true,
        platform: 'linux',
      }),
    ).toBe(false);
  });

  it('is off for a packaged Linux build whose package type is not deb', () => {
    expect(
      updaterEnabled({
        env: {},
        packaged: true,
        platform: 'linux',
        resourcesPath: resourcesWithPackageType('rpm'),
      }),
    ).toBe(false);
  });

  it('is off for an empty APPIMAGE value', () => {
    expect(updaterEnabled({ env: { APPIMAGE: '' }, packaged: true, platform: 'linux' })).toBe(false);
  });

  it('is off outside a packaged build even without the opt-out flag', () => {
    expect(updaterEnabled({ env: {}, packaged: false })).toBe(false);
  });

  it('does not let the feed override enable updates in a dev run', () => {
    expect(
      updaterEnabled({ env: { TUFFCODE_UPDATE_URL: 'http://127.0.0.1:8080' }, packaged: false }),
    ).toBe(false);
  });
});

describe('checkUpdatesOnStart', () => {
  it('defaults to true when the row is missing', () => {
    expect(checkUpdatesOnStart(settingsDb([]))).toBe(true);
  });

  it('honors a stored false', () => {
    expect(checkUpdatesOnStart(settingsDb([['checkUpdatesOnStart', 'false']]))).toBe(false);
  });

  it('honors a stored true', () => {
    expect(checkUpdatesOnStart(settingsDb([['checkUpdatesOnStart', 'true']]))).toBe(true);
  });

  it('defaults to true when the stored value is not valid JSON', () => {
    expect(checkUpdatesOnStart(settingsDb([['checkUpdatesOnStart', 'not json']]))).toBe(true);
  });

  it('defaults to true when the database cannot be opened', () => {
    expect(checkUpdatesOnStart(join(tmpdir(), 'tuffcode-updater-missing', 'tuffcode.db'))).toBe(
      true,
    );
  });
});

describe('storedUpdateChannel', () => {
  it('defaults to stable when the row is missing', () => {
    expect(storedUpdateChannel(settingsDb([]))).toBe('stable');
  });

  it('reads a stored beta channel', () => {
    expect(storedUpdateChannel(settingsDb([['updateChannel', '"beta"']]))).toBe('beta');
  });

  it('reads a stored nightly channel', () => {
    expect(storedUpdateChannel(settingsDb([['updateChannel', '"nightly"']]))).toBe('nightly');
  });

  it('reads a stored stable channel', () => {
    expect(storedUpdateChannel(settingsDb([['updateChannel', '"stable"']]))).toBe('stable');
  });

  it('defaults to stable for an unknown value', () => {
    expect(storedUpdateChannel(settingsDb([['updateChannel', '"canary"']]))).toBe('stable');
    expect(storedUpdateChannel(settingsDb([['updateChannel', 'not json']]))).toBe('stable');
  });

  it('defaults to stable when the database cannot be opened', () => {
    expect(storedUpdateChannel(join(tmpdir(), 'tuffcode-updater-missing', 'tuffcode.db'))).toBe(
      'stable',
    );
  });
});

describe('resolveUpdateChannel', () => {
  it('prefers the explicit option over the stored setting', () => {
    const dbFile = settingsDb([['updateChannel', '"beta"']]);

    expect(resolveUpdateChannel({ channel: 'stable', dbFile })).toBe('stable');
  });

  it('falls back to the stored setting', () => {
    const dbFile = settingsDb([['updateChannel', '"beta"']]);

    expect(resolveUpdateChannel({ dbFile })).toBe('beta');
  });
});

describe('updateChannelFeed', () => {
  it('maps each channel to a feed without reading a release tag', () => {
    // The producer publishes per-version semver tags whose prerelease identifier starts
    // with nightly, for example v0.3.3-nightly.20261129, and serves nightly.yml and
    // nightly-linux.yml. This mapping takes only the channel, so the tag shape cannot
    // change the feed; electron-updater's provider resolves the tag itself.
    expect(updateChannelFeed('stable')).toEqual({
      feed: 'latest',
      allowPrerelease: false,
      allowDowngrade: false,
    });
    expect(updateChannelFeed('beta')).toEqual({
      feed: 'beta',
      allowPrerelease: true,
      allowDowngrade: true,
    });
    expect(updateChannelFeed('nightly')).toEqual({
      feed: 'nightly',
      allowPrerelease: true,
      allowDowngrade: true,
    });
  });

  it('never returns a version-shaped feed name', () => {
    // A feed is a channel name; a release tag such as v0.3.3-nightly.20261129 must not
    // leak into it, which is what would happen if the mapping read a tag.
    for (const channel of ['stable', 'beta', 'nightly'] as const) {
      expect(updateChannelFeed(channel).feed).not.toMatch(/^v?\d/);
    }
  });
});

describe('applyUpdateChannel', () => {
  it('clears prereleases and reads the latest feed on stable', () => {
    applyUpdateChannel('stable');

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(false);
    expect(updaterMock.autoUpdater.channel).toBe('latest');
    // electron-updater turns downgrades on with the channel; stable turns it back off.
    expect(updaterMock.autoUpdater.allowDowngrade).toBe(false);
  });

  it('disallows the downgrade the packaged 0.3.3 log reported', () => {
    // AppUpdater's channel setter turns the flag on, which is what the packaged 0.3.3 log
    // showed. Assigning the channel directly pins that ordering in the double, so the
    // stable branch in applyUpdateChannel is the only thing that can end it false.
    updaterMock.autoUpdater.channel = 'latest';
    expect(updaterMock.autoUpdater.allowDowngrade).toBe(true);

    applyUpdateChannel('stable');

    expect(updaterMock.autoUpdater.allowDowngrade).toBe(false);
  });

  it('allows prereleases and downgrades on the beta feed', () => {
    applyUpdateChannel('beta');

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(true);
    expect(updaterMock.autoUpdater.channel).toBe('beta');
    expect(updaterMock.autoUpdater.allowDowngrade).toBe(true);
  });

  it('allows prereleases and downgrades on the nightly feed', () => {
    applyUpdateChannel('nightly');

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(true);
    expect(updaterMock.autoUpdater.channel).toBe('nightly');
    expect(updaterMock.autoUpdater.allowDowngrade).toBe(true);
  });

  it('pins the feed file name per platform for every channel', () => {
    // The real provider class supplies electron-updater's platform suffix, so this
    // pins the library rule instead of a copy of it.
    class TestProvider extends Provider<UpdateInfo> {
      constructor(platform: 'linux' | 'win32') {
        super({ platform, isUseMultipleRangeRequest: false, executor: {} as never });
      }
      fileFor(channel: string): string {
        return getChannelFilename(this.getCustomChannelName(channel));
      }
      async getLatestVersion(): Promise<UpdateInfo> {
        throw new Error('unused');
      }
      resolveFiles(): ResolvedUpdateFileInfo[] {
        return [];
      }
    }
    const linux = new TestProvider('linux');
    const windows = new TestProvider('win32');
    const expected: Array<[UpdateChannel, string, string]> = [
      ['stable', 'latest-linux.yml', 'latest.yml'],
      ['beta', 'beta-linux.yml', 'beta.yml'],
      ['nightly', 'nightly-linux.yml', 'nightly.yml'],
    ];

    // Pin the architecture so an arm64 runner does not change the linux suffix.
    const previous = process.env['TEST_UPDATER_ARCH'];
    process.env['TEST_UPDATER_ARCH'] = 'x64';
    try {
      for (const [channel, linuxFile, windowsFile] of expected) {
        applyUpdateChannel(channel);
        const feed = updaterMock.autoUpdater.channel ?? '';
        expect(linux.fileFor(feed), `${channel} on linux`).toBe(linuxFile);
        expect(windows.fileFor(feed), `${channel} on windows`).toBe(windowsFile);
      }
    } finally {
      if (previous === undefined) delete process.env['TEST_UPDATER_ARCH'];
      else process.env['TEST_UPDATER_ARCH'] = previous;
    }
  });
});

describe('checkNow', () => {
  it('reports unavailable without contacting the feed when updates are disabled', async () => {
    const outcome = await checkNow({ env: { TUFFCODE_DISABLE_UPDATES: '1' }, packaged: true });

    expect(outcome.status).toBe('unavailable');
    expect(outcome.version).toBeNull();
    expect(outcome.detail).toBe('Updates are disabled in this build.');
    expect(outcome.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('reports an available version when the feed is newer', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: '0.1.4' },
    });

    const outcome = await checkNow(enabledOptions);

    expect(outcome.status).toBe('available');
    expect(outcome.version).toBe('0.1.4');
    expect(outcome.detail).toBe('Tuffcode 0.1.4 is available.');
  });

  it('follows the stored beta channel before reading the feed', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: '0.2.0' },
    });
    const dbFile = settingsDb([['updateChannel', '"beta"']]);

    await checkNow({ env: {}, packaged: true, platform: 'win32', dbFile });

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(true);
    expect(updaterMock.autoUpdater.channel).toBe('beta');
    expect(updaterMock.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('follows the stored nightly channel before reading the feed', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: true,
      updateInfo: { version: '0.2.0-nightly.3' },
    });
    const dbFile = settingsDb([['updateChannel', '"nightly"']]);

    await checkNow({ env: {}, packaged: true, platform: 'win32', dbFile });

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(true);
    expect(updaterMock.autoUpdater.channel).toBe('nightly');
    expect(updaterMock.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('offers stable again after a nightly check', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });
    updaterMock.autoUpdater.allowPrerelease = true;
    updaterMock.autoUpdater.allowDowngrade = true;
    updaterMock.autoUpdater.channel = 'nightly';
    const dbFile = settingsDb([['updateChannel', '"stable"']]);

    await checkNow({ env: {}, packaged: true, platform: 'win32', dbFile });

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(false);
    expect(updaterMock.autoUpdater.allowDowngrade).toBe(false);
    expect(updaterMock.autoUpdater.channel).toBe('latest');
  });

  it('follows the stored stable channel before reading the feed', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });
    updaterMock.autoUpdater.allowPrerelease = true;
    updaterMock.autoUpdater.channel = 'beta';
    const dbFile = settingsDb([['updateChannel', '"stable"']]);

    await checkNow({ env: {}, packaged: true, platform: 'win32', dbFile });

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(false);
    expect(updaterMock.autoUpdater.channel).toBe('latest');
  });

  it('leaves the channel alone when updates are disabled', async () => {
    await checkNow({ env: { TUFFCODE_DISABLE_UPDATES: '1' }, packaged: true, channel: 'beta' });

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(false);
    expect(updaterMock.autoUpdater.channel).toBeNull();
  });

  it('reports current when the feed matches the running version', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });

    const outcome = await checkNow(enabledOptions);

    expect(outcome.status).toBe('current');
    expect(outcome.version).toBe('0.1.3');
    expect(outcome.detail).toBe('Tuffcode 0.1.3 is up to date.');
  });

  it('reports current and explains when stable refuses a nightly downgrade', async () => {
    // electron-updater returns isUpdateAvailable false for a lower version when the
    // channel refuses downgrades, but updateInfo still names that lower version.
    appMock.getVersion.mockReturnValue('0.3.4-nightly.20261128');
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.3.3' },
    });

    const outcome = await checkNow(enabledOptions);

    expect(outcome.status).toBe('current');
    expect(outcome.version).toBe('0.3.4-nightly.20261128');
    expect(outcome.detail).toBe(
      'Tuffcode 0.3.4-nightly.20261128 is newer than the latest stable release, ' +
        '0.3.3; no update is offered.',
    );
  });

  it('reports current and explains when stable refuses a beta downgrade', async () => {
    appMock.getVersion.mockReturnValue('0.3.4-beta.1');
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.3.3' },
    });

    const outcome = await checkNow(enabledOptions);

    expect(outcome.status).toBe('current');
    expect(outcome.detail).toBe(
      'Tuffcode 0.3.4-beta.1 is newer than the latest stable release, ' +
        '0.3.3; no update is offered.',
    );
  });

  it('reports unavailable when a check is already running', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue(null);

    const outcome = await checkNow(enabledOptions);

    expect(outcome.status).toBe('unavailable');
    expect(outcome.version).toBeNull();
    expect(outcome.detail).toBe('An update check is already in progress.');
  });

  it('reports unavailable and never touches the feed for a Linux build with no installer', async () => {
    const outcome = await checkNow({ env: {}, packaged: true, platform: 'linux' });

    expect(outcome.status).toBe('unavailable');
    expect(outcome.version).toBeNull();
    expect(outcome.detail).toBe(
      'This Linux build cannot update itself. To update, install a newer AppImage or deb when one is available.',
    );
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(updaterMock.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('names the missing update configuration when the updater is inactive elsewhere', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue(null);
    updaterMock.autoUpdater.isUpdaterActive.mockReturnValue(false);

    const outcome = await checkNow({ env: {}, packaged: true, platform: 'win32' });

    expect(outcome.status).toBe('unavailable');
    expect(outcome.detail).toBe('This build cannot update itself: app-update.yml is missing.');
  });

  it('names the missing update configuration when a Linux AppImage has no feed file', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue(null);
    updaterMock.autoUpdater.isUpdaterActive.mockReturnValue(false);

    const outcome = await checkNow({
      env: { APPIMAGE: '/tmp/Tuffcode.AppImage' },
      packaged: true,
      platform: 'linux',
    });

    expect(outcome.detail).toBe('This build cannot update itself: app-update.yml is missing.');
  });

  it('names the package type in the unavailable detail', async () => {
    const outcome = await checkNow({
      env: {},
      packaged: true,
      platform: 'linux',
      resourcesPath: resourcesWithPackageType('rpm'),
    });

    expect(outcome.status).toBe('unavailable');
    expect(outcome.detail).toBe(
      'This rpm package cannot update itself. To update, install a newer AppImage or deb when one is available.',
    );
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('reports the disabled detail and skips the feed for a Linux AppImage with the opt-out', async () => {
    const outcome = await checkNow({
      env: { APPIMAGE: '/tmp/Tuffcode.AppImage', TUFFCODE_DISABLE_UPDATES: '1' },
      packaged: true,
      platform: 'linux',
    });

    expect(outcome.status).toBe('unavailable');
    expect(outcome.detail).toBe('Updates are disabled in this build.');
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(updaterMock.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('checks for a Linux deb package', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: '0.1.3' } });

    const outcome = await checkNow({
      env: {},
      packaged: true,
      platform: 'linux',
      resourcesPath: resourcesWithPackageType('deb'),
      channel: 'stable',
    });

    expect(outcome.status).toBe('current');
    expect(updaterMock.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('checks for a Linux AppImage', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: '0.1.3' } });

    const outcome = await checkNow({
      env: { APPIMAGE: '/tmp/Tuffcode.AppImage' },
      packaged: true,
      platform: 'linux',
      channel: 'stable',
    });

    expect(outcome.status).toBe('current');
    expect(updaterMock.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('points a packaged build at the override feed before checking', async () => {
    const url = 'http://127.0.0.1:8080/updates';
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });

    await checkNow({
      env: { TUFFCODE_UPDATE_URL: url },
      packaged: true,
      platform: 'win32',
      channel: 'stable',
    });

    expect(updaterMock.autoUpdater.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url });
    const feedCall = updaterMock.autoUpdater.setFeedURL.mock.invocationCallOrder[0];
    const checkCall = updaterMock.autoUpdater.checkForUpdates.mock.invocationCallOrder[0];
    expect(feedCall).toBeDefined();
    expect(checkCall).toBeDefined();
    expect(feedCall ?? Number.MAX_SAFE_INTEGER).toBeLessThan(checkCall ?? -1);
  });

  it('leaves the GitHub feed alone when the override is unset', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });

    await checkNow(enabledOptions);

    expect(updaterMock.autoUpdater.setFeedURL).not.toHaveBeenCalled();
  });

  it('ignores an empty override', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });

    await checkNow({
      env: { TUFFCODE_UPDATE_URL: '  ' },
      packaged: true,
      platform: 'win32',
      channel: 'stable',
    });

    expect(updaterMock.autoUpdater.setFeedURL).not.toHaveBeenCalled();
  });

  it('does not redirect the feed when the build is not packaged', async () => {
    const outcome = await checkNow({
      env: { TUFFCODE_UPDATE_URL: 'http://127.0.0.1:8080' },
      packaged: false,
    });

    expect(outcome.status).toBe('unavailable');
    expect(updaterMock.autoUpdater.setFeedURL).not.toHaveBeenCalled();
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('reports the failure message when the feed throws', async () => {
    updaterMock.autoUpdater.checkForUpdates.mockRejectedValue(new Error('network down'));

    const outcome = await checkNow(enabledOptions);

    expect(outcome.status).toBe('error');
    expect(outcome.version).toBeNull();
    expect(outcome.detail).toBe('network down');
  });
});

describe('setupUpdater', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('downloads in the background and installs on quit', () => {
    const { logger } = createLogger();
    setupUpdater(logger, enabledOptions);

    expect(updaterMock.autoUpdater.autoDownload).toBe(true);
    expect(updaterMock.autoUpdater.autoInstallOnAppQuit).toBe(true);
  });

  it('does nothing when updates are disabled', async () => {
    const { logger, calls } = createLogger();
    setupUpdater(logger, { env: { TUFFCODE_DISABLE_UPDATES: '1' }, packaged: true });

    await vi.advanceTimersByTimeAsync(5000);

    expect(updaterMock.autoUpdater.autoDownload).toBe(false);
    expect(updaterMock.handlers.size).toBe(0);
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('starts no feed check for a Linux build that cannot install updates', async () => {
    const { logger, calls } = createLogger();
    setupUpdater(logger, { env: {}, packaged: true, platform: 'linux' });

    await vi.advanceTimersByTimeAsync(5000);

    expect(updaterMock.autoUpdater.autoDownload).toBe(false);
    expect(updaterMock.handlers.size).toBe(0);
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(updaterMock.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('offers a restart once the download lands and installs on Restart now', async () => {
    const { logger } = createLogger();
    const window = createWindow();
    dialogMock.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(logger, { ...enabledOptions, getWindow: () => window });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);

    expect(dialogMock.showMessageBox).toHaveBeenCalledWith(window, {
      type: 'info',
      title: 'Update ready',
      message: 'Tuffcode 0.1.4 is ready to install.',
      detail:
        'Restart now to apply it and relaunch Tuffcode. If you choose Later, it installs when you quit.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    expect(updaterMock.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('does not release the lock before an AppImage install is committed', async () => {
    const { logger } = createLogger();
    const releaseLock = vi.fn();
    dialogMock.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(logger, { ...appImageOptions, getWindow: () => createWindow(), releaseLock });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);

    expect(updaterMock.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(releaseLock).not.toHaveBeenCalled();
  });

  it('releases the lock at will-quit after a committed AppImage install', async () => {
    const { logger } = createLogger();
    const releaseLock = vi.fn();
    dialogMock.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(logger, { ...appImageOptions, getWindow: () => createWindow(), releaseLock });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);
    electronAutoUpdaterMock.emit('before-quit-for-update');

    // The server is still stopping, so a second launch must still be refused.
    expect(releaseLock).not.toHaveBeenCalled();

    willQuit();

    expect(releaseLock).toHaveBeenCalledTimes(1);
    const installOrder = updaterMock.autoUpdater.quitAndInstall.mock.invocationCallOrder[0];
    const releaseOrder = releaseLock.mock.invocationCallOrder[0];
    expect(installOrder).toBeDefined();
    expect(releaseOrder).toBeDefined();
    expect(installOrder!).toBeLessThan(releaseOrder!);
  });

  it('does not release the lock on the deb path', async () => {
    const { logger } = createLogger();
    const releaseLock = vi.fn();
    dialogMock.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(logger, {
      env: {},
      packaged: true,
      platform: 'linux',
      resourcesPath: resourcesWithPackageType('deb'),
      channel: 'stable',
      getWindow: () => createWindow(),
      releaseLock,
    });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);
    electronAutoUpdaterMock.emit('before-quit-for-update');
    willQuit();

    expect(updaterMock.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(releaseLock).not.toHaveBeenCalled();
  });

  it('keeps the lock held when the install never commits', async () => {
    const { logger } = createLogger();
    const releaseLock = vi.fn();
    dialogMock.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(logger, { ...appImageOptions, getWindow: () => createWindow(), releaseLock });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);
    willQuit();

    expect(releaseLock).not.toHaveBeenCalled();
  });

  it('keeps the lock held on a normal quit', async () => {
    const { logger } = createLogger();
    const releaseLock = vi.fn();
    setupUpdater(logger, { ...appImageOptions, getWindow: () => createWindow(), releaseLock });

    willQuit();

    expect(releaseLock).not.toHaveBeenCalled();
  });

  it('does not release the lock when Later is chosen', async () => {
    const { logger } = createLogger();
    const releaseLock = vi.fn();
    dialogMock.showMessageBox.mockResolvedValue({ response: 1 });
    setupUpdater(logger, { ...appImageOptions, getWindow: () => createWindow(), releaseLock });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);
    electronAutoUpdaterMock.emit('before-quit-for-update');
    willQuit();

    expect(releaseLock).not.toHaveBeenCalled();
  });

  it('releases through the app when no callback is supplied', async () => {
    const { logger } = createLogger();
    dialogMock.showMessageBox.mockResolvedValue({ response: 0 });
    setupUpdater(logger, { ...appImageOptions, getWindow: () => createWindow() });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);
    electronAutoUpdaterMock.emit('before-quit-for-update');
    willQuit();

    expect(appMock.releaseSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  it('sets autoRunAppAfterInstall before the install call reads it', async () => {
    const { logger } = createLogger();
    dialogMock.showMessageBox.mockResolvedValue({ response: 0 });
    const seenAtInstall: boolean[] = [];
    updaterMock.autoUpdater.quitAndInstall.mockImplementation(() => {
      seenAtInstall.push(updaterMock.autoUpdater.autoRunAppAfterInstall);
    });
    setupUpdater(logger, { ...enabledOptions, getWindow: () => createWindow() });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);

    expect(seenAtInstall).toEqual([true]);
  });

  it('keeps the update for quit when Later is chosen', async () => {
    const { logger } = createLogger();
    setupUpdater(logger, { ...enabledOptions, getWindow: () => createWindow() });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);

    expect(dialogMock.showMessageBox).toHaveBeenCalledTimes(1);
    expect(updaterMock.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('shows the dialog without a parent when no window is available', async () => {
    const { logger } = createLogger();
    setupUpdater(logger, { ...enabledOptions, getWindow: () => createWindow(true) });

    updaterMock.handlers.get('update-downloaded')?.({ version: '0.1.4' });
    await vi.advanceTimersByTimeAsync(0);

    expect(dialogMock.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Update ready' }),
    );
  });

  it('skips the launch check when the setting is off but still prepares updates', async () => {
    const { logger } = createLogger();
    setupUpdater(logger, { ...enabledOptions, checkOnStart: false });

    await vi.advanceTimersByTimeAsync(5000);

    expect(updaterMock.autoUpdater.autoDownload).toBe(true);
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('checks once shortly after startup and logs the result', async () => {
    const { logger, calls } = createLogger();
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });
    setupUpdater(logger, enabledOptions);

    await vi.advanceTimersByTimeAsync(2999);
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(updaterMock.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(calls).toContainEqual({
      level: 'info',
      message: 'update check finished',
      fields: { status: 'current', version: '0.1.3', detail: 'Tuffcode 0.1.3 is up to date.' },
    });
  });

  it('applies the override feed before the launch check', async () => {
    const { logger } = createLogger();
    const url = 'http://127.0.0.1:8080/updates';
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });
    setupUpdater(logger, { ...enabledOptions, env: { TUFFCODE_UPDATE_URL: url } });

    expect(updaterMock.autoUpdater.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url });
    expect(updaterMock.autoUpdater.checkForUpdates).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3000);

    expect(updaterMock.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('sets the stored beta channel before the launch check runs', async () => {
    const { logger } = createLogger();
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });
    const dbFile = settingsDb([['updateChannel', '"beta"']]);
    setupUpdater(logger, { env: {}, packaged: true, platform: 'win32', dbFile });

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(true);
    expect(updaterMock.autoUpdater.channel).toBe('beta');

    await vi.advanceTimersByTimeAsync(3000);
    expect(updaterMock.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('sets the stored nightly channel before the launch check runs', () => {
    const { logger } = createLogger();
    const dbFile = settingsDb([['updateChannel', '"nightly"']]);
    setupUpdater(logger, { env: {}, packaged: true, platform: 'win32', dbFile });

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(true);
    expect(updaterMock.autoUpdater.channel).toBe('nightly');
  });

  it('sets the stable channel before the launch check runs', async () => {
    const { logger } = createLogger();
    updaterMock.autoUpdater.checkForUpdates.mockResolvedValue({
      isUpdateAvailable: false,
      updateInfo: { version: '0.1.3' },
    });
    const dbFile = settingsDb([['updateChannel', '"stable"']]);
    setupUpdater(logger, { env: {}, packaged: true, platform: 'win32', dbFile });

    expect(updaterMock.autoUpdater.allowPrerelease).toBe(false);
    expect(updaterMock.autoUpdater.channel).toBe('latest');
  });
});
