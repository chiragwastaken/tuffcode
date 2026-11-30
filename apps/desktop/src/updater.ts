import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { app, autoUpdater as electronAutoUpdater, dialog, type BrowserWindow } from 'electron';
// electron-updater is CommonJS; Node's ESM loader cannot see its named exports,
// so import the module object and destructure it at runtime.
import electronUpdater from 'electron-updater';
import { dbPath, type Logger } from '@tuffcode/shared';
import type { UpdateCheckOutcome } from './bridge';
import { isAppImageLaunch } from './instance-lock';

const { autoUpdater } = electronUpdater;

export const DISABLE_UPDATES_ENV = 'TUFFCODE_DISABLE_UPDATES';

/** Generic feed override used to test an N to N+1 update against a local server. */
export const UPDATE_URL_ENV = 'TUFFCODE_UPDATE_URL';

/** The release channel a build follows; mirrors the stored `updateChannel` setting. */
export type UpdateChannel = 'stable' | 'beta' | 'nightly';

/** electron-updater's name for the feed that carries published releases. */
const STABLE_FEED = 'latest';

/** Delay before the launch check so the window is usable while it runs. */
const LAUNCH_CHECK_DELAY_MS = 3000;

const DISABLED_DETAIL = 'Updates are disabled in this build.';
const BUSY_DETAIL = 'An update check is already in progress.';
/**
 * The Linux build that cannot replace itself is reported before the check by
 * updaterDisabledDetail, so reaching the null result below means the updater is inactive
 * for the one remaining reason: no app-update.yml in the packaged resources.
 */
const INACTIVE_CONFIG_DETAIL = 'This build cannot update itself: app-update.yml is missing.';

export interface UpdaterOptions {
  env?: Record<string, string | undefined>;
  packaged?: boolean;
  /** Platform to evaluate; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Electron resources directory that may hold `package-type`; defaults to `process.resourcesPath`. */
  resourcesPath?: string;
  /** Release channel; when omitted the stored setting is read from `dbFile`. */
  channel?: UpdateChannel;
  /** Settings database to read the channel from; defaults to the app's user data path. */
  dbFile?: string;
}

export interface SetupUpdaterOptions extends UpdaterOptions {
  getWindow?: () => BrowserWindow | null;
  checkOnStart?: boolean;
  /** Releases the single-instance lock when a committed AppImage install quits. */
  releaseLock?: () => void;
}

/**
 * The package type electron-builder writes to `resources/package-type` for fpm targets.
 * Returns null when the file is absent, which is the AppImage and Windows case.
 */
function installedPackageType(options: UpdaterOptions): string | null {
  const resourcesPath = options.resourcesPath ?? process.resourcesPath;
  if (!resourcesPath) return null;
  try {
    return readFileSync(join(resourcesPath, 'package-type'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * The detail for a Linux build with no installer that can apply an update. It names the
 * build and the two formats that can update themselves, without claiming those artifacts
 * are published yet, so the row says what to do instead of reporting a feed failure.
 */
function unsupportedLinuxDetail(options: UpdaterOptions): string {
  const packageType = installedPackageType(options);
  const build = packageType === null ? 'This Linux build' : `This ${packageType} package`;
  return `${build} cannot update itself. To update, install a newer AppImage or deb when one is available.`;
}

/**
 * The reason a check cannot run, or null when it can. On Linux only an AppImage (APPIMAGE
 * set at launch) and a deb package have an updater that can install a downloaded update;
 * every other Linux package reports unavailable instead of surfacing a feed error.
 */
function updaterDisabledDetail(options: UpdaterOptions): string | null {
  const env = options.env ?? process.env;
  const packaged = options.packaged ?? app.isPackaged;
  if (!packaged || env[DISABLE_UPDATES_ENV] === '1') return DISABLED_DETAIL;
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') return null;
  if (env['APPIMAGE']) return null;
  if (installedPackageType(options) === 'deb') return null;
  return unsupportedLinuxDetail(options);
}

/**
 * Whether this build can check for and install updates. Packaged Windows builds do unless
 * TUFFCODE_DISABLE_UPDATES=1 opts out; on Linux the build must be an AppImage or a deb,
 * because those are the only formats with an installer that can apply an update.
 */
export function updaterEnabled(options: UpdaterOptions = {}): boolean {
  return updaterDisabledDetail(options) === null;
}

/**
 * Reads the stored `checkUpdatesOnStart` setting from the settings table. A missing row, a
 * missing table or an unreadable file keeps the launch check on, matching the contract default.
 */
export function checkUpdatesOnStart(dbFile: string): boolean {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('checkUpdatesOnStart');
    if (row === undefined) return true;
    const stored: unknown = JSON.parse(String(row['value']));
    return stored !== false;
  } catch {
    return true;
  } finally {
    db?.close();
  }
}

/**
 * Reads the stored `updateChannel` setting from the settings table. A missing row, a
 * missing table or an unreadable file keeps the contract default, stable.
 */
export function storedUpdateChannel(dbFile: string): UpdateChannel {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('updateChannel');
    if (row === undefined) return 'stable';
    const stored: unknown = JSON.parse(String(row['value']));
    return stored === 'beta' || stored === 'nightly' ? stored : 'stable';
  } catch {
    return 'stable';
  } finally {
    db?.close();
  }
}

/** The channel this check follows: the explicit option, else the stored setting. */
export function resolveUpdateChannel(options: UpdaterOptions = {}): UpdateChannel {
  return options.channel ?? storedUpdateChannel(options.dbFile ?? dbPath());
}

/** The electron-updater settings one channel maps to. */
export interface UpdateChannelFeed {
  /** Feed name; electron-updater appends the platform suffix (`-linux`, `-mac`). */
  feed: string;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
}

/**
 * The channel-to-feed mapping. It takes only the channel: electron-updater's GitHub
 * provider selects the release tag from the published releases, so no tag name can
 * change the feed. The nightly channel is one pinned semver prerelease per base version,
 * `v0.3.3-nightly`, whose assets are replaced on every merge; the provider reads the
 * version from `nightly.yml` inside that release rather than from the tag, so a fixed
 * tag still reports each new build.
 */
export function updateChannelFeed(channel: UpdateChannel): UpdateChannelFeed {
  return {
    feed: channel === 'stable' ? STABLE_FEED : channel,
    allowPrerelease: channel !== 'stable',
    allowDowngrade: channel !== 'stable',
  };
}

/**
 * Points electron-updater at the channel before a check. Stable reads the published
 * `latest` feed, refuses prereleases and refuses downgrades. Beta and nightly allow
 * both, so prerelease builds are offered alongside published ones; the channel name
 * becomes the feed file electron-updater fetches (`beta-linux.yml`, `nightly-linux.yml`
 * on Linux and `beta.yml`, `nightly.yml` on Windows).
 */
export function applyUpdateChannel(channel: UpdateChannel): void {
  const mapping = updateChannelFeed(channel);
  autoUpdater.allowPrerelease = mapping.allowPrerelease;
  autoUpdater.channel = mapping.feed;
  // The channel setter always turns allowDowngrade on, and electron-updater's own doc
  // says to set it explicitly afterwards. Without this line a stable client accepts a
  // lower version: "downgrade is allowed" in the packaged 0.3.3 log.
  autoUpdater.allowDowngrade = mapping.allowDowngrade;
}

/**
 * Points electron-updater at a generic feed before a check when TUFFCODE_UPDATE_URL is
 * set. The packaged guard lives in updaterEnabled, so the variable cannot enable updates
 * in a dev run; it only redirects a build that may already update.
 */
function applyFeedOverride(env: Record<string, string | undefined>): void {
  const url = env[UPDATE_URL_ENV]?.trim();
  if (url === undefined || url.length === 0) return;
  autoUpdater.setFeedURL({ provider: 'generic', url });
}

async function promptRestart(
  version: string,
  window: BrowserWindow | null,
  onInstallCommitted: (() => void) | null,
): Promise<void> {
  const options = {
    type: 'info' as const,
    title: 'Update ready',
    message: `Tuffcode ${version} is ready to install.`,
    detail:
      'Restart now to apply it and relaunch Tuffcode. If you choose Later, it installs when you quit.',
    buttons: ['Restart now', 'Later'],
    defaultId: 0,
    cancelId: 1,
  };
  const result =
    window === null || window.isDestroyed()
      ? await dialog.showMessageBox(options)
      : await dialog.showMessageBox(window, options);
  if (result.response === 0) {
    // BaseUpdater.quitAndInstall discards its isForceRunAfter argument unless isSilent
    // is true, and installs with autoRunAppAfterInstall instead. Set that flag
    // explicitly so the AppImage and deb updaters read true at install time.
    autoUpdater.autoRunAppAfterInstall = true;
    if (onInstallCommitted !== null) {
      // AppImageUpdater spawns the new binary inside quitAndInstall. This event fires
      // only when install() succeeded and the quit is committed; a failed install emits
      // nothing, so the lock stays held. The release itself waits for will-quit, after
      // the server has stopped, so a second launch during shutdown is still refused.
      electronAutoUpdater.once('before-quit-for-update', onInstallCommitted);
    }
    autoUpdater.quitAndInstall();
  }
}

/** Runs one update check and reports what happened. Never throws. */
export async function checkNow(options: UpdaterOptions = {}): Promise<UpdateCheckOutcome> {
  const checkedAt = new Date().toISOString();
  const disabledDetail = updaterDisabledDetail(options);
  if (disabledDetail !== null) {
    return { status: 'unavailable', version: null, detail: disabledDetail, checkedAt };
  }

  try {
    applyFeedOverride(options.env ?? process.env);
    const channel = resolveUpdateChannel(options);
    applyUpdateChannel(channel);
    const result = await autoUpdater.checkForUpdates();
    if (result === null) {
      // electron-updater resolves null both for an inactive updater and for a check
      // that is already running; only the second case is genuinely busy.
      const detail = autoUpdater.isUpdaterActive() ? BUSY_DETAIL : INACTIVE_CONFIG_DETAIL;
      return { status: 'unavailable', version: null, detail, checkedAt };
    }
    const version = result.updateInfo.version;
    const current = app.getVersion();
    // electron-updater decides availability itself. On a channel that refuses downgrades,
    // a lower feed version comes back with isUpdateAvailable false while updateInfo still
    // names it; reporting that as available would promise a download that never starts.
    if (result.isUpdateAvailable) {
      return {
        status: 'available',
        version,
        detail: `Tuffcode ${version} is available.`,
        checkedAt,
      };
    }
    if (version !== current) {
      return {
        status: 'current',
        version: current,
        detail:
          `Tuffcode ${current} is newer than the latest ${channel} release, ` +
          `${version}; no update is offered.`,
        checkedAt,
      };
    }
    return {
      status: 'current',
      version,
      detail: `Tuffcode ${current} is up to date.`,
      checkedAt,
    };
  } catch (error) {
    return {
      status: 'error',
      version: null,
      detail: error instanceof Error ? error.message : String(error),
      checkedAt,
    };
  }
}

/**
 * Wires electron-updater to download in the background, install on quit, and offer a
 * restart once the download lands. The launch check runs once, shortly after startup.
 */
export function setupUpdater(logger: Logger, options: SetupUpdaterOptions = {}): void {
  if (!updaterEnabled(options)) return;

  const releaseLock = options.releaseLock ?? (() => app.releaseSingleInstanceLock());
  const appImageInstall = isAppImageLaunch(options.env ?? process.env);
  let installCommitted = false;

  // AppImage is the only updater that spawns the new build before this process exits.
  // The deb relauncher and the NSIS installer wait for exit. Releasing earlier, or on
  // those paths, would let a second launch take the lock while this instance still runs.
  // will-quit fires after before-quit has stopped the server, so the lock is held for
  // the whole shutdown and only a successful install releases it.
  app.on('will-quit', () => {
    if (installCommitted) releaseLock();
  });

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  applyFeedOverride(options.env ?? process.env);
  // The channel must be set before the launch check reads the feed. A manual check
  // applies it again, so a settings change takes effect without a restart.
  applyUpdateChannel(resolveUpdateChannel(options));

  autoUpdater.on('error', (error: Error) => {
    logger.error('update check failed', { message: error.message });
  });
  autoUpdater.on('update-available', (info: { version: string }) => {
    logger.info('update available', { version: info.version });
  });
  autoUpdater.on('update-not-available', () => {
    logger.debug('no update available');
  });
  autoUpdater.on('update-downloaded', (info: { version: string }) => {
    logger.info('update downloaded', { version: info.version });
    const window = options.getWindow?.() ?? null;
    const onInstallCommitted = appImageInstall
      ? () => {
          installCommitted = true;
        }
      : null;
    void promptRestart(info.version, window, onInstallCommitted).catch((error: unknown) => {
      logger.error('update prompt failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  });

  if (options.checkOnStart === false) return;

  setTimeout(() => {
    void checkNow(options).then((outcome) => {
      logger.info('update check finished', {
        status: outcome.status,
        version: outcome.version,
        detail: outcome.detail,
      });
    });
  }, LAUNCH_CHECK_DELAY_MS);
}
