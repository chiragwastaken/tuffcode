import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  shell,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
} from 'electron';
import { dbPath, serverJsonPath, tuffcodeHome } from '@tuffcode/shared';
import {
  BOOTSTRAP_CHANNEL,
  CHECK_UPDATES_CHANNEL,
  KEEP_AWAKE_CHANNEL,
  MENU_ACTION_CHANNEL,
  NAVIGATE_ACTION_PREFIX,
  NOTIFY_CHANNEL,
  NOTIFY_TEST_CHANNEL,
  OPEN_EXTERNAL_CHANNEL,
  PICK_FILE_CHANNEL,
  PICK_FOLDER_CHANNEL,
  SET_THEME_CHANNEL,
  SYSTEM_THEME_CHANNEL,
  TRAY_STATE_CHANNEL,
  TRAY_STOP_ALL_CHANNEL,
  WINDOW_CLOSE_CHANNEL,
  WINDOW_MINIMIZE_CHANNEL,
  WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
  BROWSER_VIEW_BOUNDS_CHANNEL,
  BROWSER_VIEW_CLEAR_COOKIES_CHANNEL,
  BROWSER_VIEW_DECIDE_CHANNEL,
  BROWSER_VIEW_DENIED_CHANNEL,
  BROWSER_VIEW_DEVTOOLS_CHANNEL,
  BROWSER_VIEW_NAVIGATE_CHANNEL,
  BROWSER_VIEW_OBSCURED_CHANNEL,
  BROWSER_VIEW_APPROVAL_CHANNEL,
  BROWSER_VIEW_STATE_CHANNEL,
  attachBrowserBridge,
  attachSecretBridge,
  bootstrapWithLiveSecrets,
  createRetainer,
  deliverNotification,
  isExternalUrl,
  isTheme,
  parseBrowserDecision,
  parseBrowserPolicy,
  parseBrowserViewBounds,
  parseNotifyRequest,
  parsePickFileRequest,
  parseTrayReport,
  type BootstrapInfo,
  type BrowserHost,
  type BrowserPage,
  type BrowserPolicyState,
  type BrowserRequestEntry,
  type BrowserViewState,
  type NotificationDelivery,
  type NotificationShowOutcome,
  type NotifyTestResult,
  type SecretsStatus,
  type UpdateCheckOutcome,
} from './bridge';
import { createBrowserView, type BrowserViewHost } from './browser-view';
import { acquireSingleInstanceLock, isUpdaterRelaunch } from './instance-lock';
import { createMainLogger } from './logger';
import {
  cliInvocation,
  createSafeStorageCredentials,
  requiresNodeReExec,
  resolveCliEntry,
  runCliInProcess,
  shouldRunCliInProcess,
  spawnCli,
} from './cli';
import { createShutdownController, installShutdownSources } from './lifecycle';
import { createApplicationMenu, popupApplicationMenu } from './menu';
import { createSecretStore, type SecretStore } from './secrets';
import {
  readServerConnection,
  resolveServerEntry,
  serverBuildCommand,
  startServer,
  stopServer,
  type RunningServer,
} from './server';
import {
  applyThemeChrome,
  handleSystemThemeUpdate,
  readPersistedThemePreference,
  resolveTheme,
  windowChromeOptions,
  type ResolvedTheme,
} from './theme';
import { checkNow, checkUpdatesOnStart, setupUpdater } from './updater';
import { resolveUserDataPath } from './user-data';
import { EMPTY_TRAY_STATE, createTray, type TrayHandle, type TrayState } from './tray';

const currentDir = fileURLToPath(new URL('.', import.meta.url));
const logger = createMainLogger();

let mainWindow: BrowserWindow | null = null;
let browserHost: BrowserHost | null = null;
let browserViewHost: BrowserViewHost | null = null;
let server: RunningServer | null = null;
let bootstrap: BootstrapInfo | null = null;

let secretStore: SecretStore | null = null;

// One shutdown path for a window close, a POSIX signal and a logind shutdown.
const shutdown = createShutdownController({
  getServer: () => server,
  // The bridge drives pages for the server child, so it is torn down with it.
  stopServer: (running) => {
    browserViewHost?.dispose();
    browserViewHost = null;
    browserHost?.dispose();
    browserHost = null;
    return stopServer(running, logger);
  },
  quit: () => app.quit(),
  logger,
});

/** Set by before-quit so the window close is a real quit rather than a hide. */
let isQuitting = false;
let tray: TrayHandle | null = null;
/** Last report from the renderer; the neutral default keeps the menu populated. */
let trayState: TrayState = EMPTY_TRAY_STATE;
/** What the renderer asked for through `setKeepAwake`, before the hidden-window force. */
let requestedKeepAwake = false;

app.setName('Tuffcode');
// Linux associates the window with its .desktop entry through this name, which must
// match electron-builder's desktopName and land before `ready`.
if (process.platform === 'linux') app.setDesktopName('tuffcode.desktop');

// The single-instance lock is keyed on `userData`, so an override has to land before
// `requestSingleInstanceLock()` below. Tests and parallel worktrees set this to a temp
// directory to keep their locks and Chromium state apart.
const userDataPath = resolveUserDataPath();
if (userDataPath !== undefined) {
  mkdirSync(userDataPath, { recursive: true });
  app.setPath('userData', userDataPath);
}

function rendererIndexFile(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'web', 'index.html')
    : resolve(app.getAppPath(), '../web/dist/index.html');
}

/**
 * Linux window icon: the dev tree keeps the PNG in resources, and a packaged build may
 * carry a copy beside the app resources. Windows keeps using the ICO from packaging.
 */
function linuxWindowIcon(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  const candidates = [
    join(currentDir, '../../resources/icon.png'),
    join(process.resourcesPath, 'icon.png'),
  ];
  return candidates.find((path) => existsSync(path));
}

/**
 * The page the browser bridge (#151) drives: the same WebContentsView the dock shows,
 * so the agent and the user share one page and one partition.
 */
function createBrowserPage(): BrowserPage {
  const host = browserView();
  if (host === null) throw new Error('the browser view needs a window');
  return host.page();
}

/**
 * The dock's native view, created on first use. It paints above renderer content, so
 * the pane reports bounds and overlay state; main only applies them.
 */
const EMPTY_BROWSER_POLICY: BrowserPolicyState = {
  allowedOrigins: [],
  deniedOrigins: [],
  approvals: [],
};

/** Last policy read from the settings DB; kept when a read fails so a deny list is not lost. */
let lastBrowserPolicy: BrowserPolicyState = EMPTY_BROWSER_POLICY;

function readBrowserPolicy(): BrowserPolicyState | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath(), { readOnly: true });
    const row = db.prepare("SELECT value FROM settings WHERE key = 'browser'").get() as
      | { value?: unknown }
      | undefined;
    const raw = row?.value;
    if (typeof raw !== 'string') return EMPTY_BROWSER_POLICY;
    const stored: unknown = JSON.parse(raw);
    return parseBrowserPolicy(stored) ?? null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Read at decision time, so a settings change cannot leave the native view stale. */
function currentBrowserPolicy(): BrowserPolicyState {
  const next = readBrowserPolicy();
  if (next !== null) lastBrowserPolicy = next;
  return lastBrowserPolicy;
}

function browserView(): BrowserViewHost | null {
  if (mainWindow === null || mainWindow.isDestroyed()) return null;
  if (browserViewHost === null) {
    const window = mainWindow;
    browserViewHost = createBrowserView({
      window,
      logger,
      policy: currentBrowserPolicy,
      onDenied: (reason) => {
        if (!window.isDestroyed()) window.webContents.send(BROWSER_VIEW_DENIED_CHANNEL, reason);
      },
      onApproval: (request) => {
        if (!window.isDestroyed()) {
          window.webContents.send(BROWSER_VIEW_APPROVAL_CHANNEL, request);
        }
      },
    });
    window.once('closed', () => {
      browserViewHost?.dispose();
      browserViewHost = null;
    });
  }
  return browserViewHost;
}

/** Only the app's own renderer may move or hide the native view. */
function isTrustedBrowserSender(sender: Electron.WebContents): boolean {
  const window = mainWindow;
  return window !== null && !window.isDestroyed() && sender === window.webContents;
}

function createWindow(theme: ResolvedTheme): BrowserWindow {
  const { backgroundColor, titleBarOverlay } = windowChromeOptions(theme);
  const icon = linuxWindowIcon();
  const window = new BrowserWindow({
    width: 1100,
    height: 780,
    minWidth: 400,
    minHeight: 360,
    backgroundColor,
    ...(icon === undefined ? {} : { icon }),
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay,
    // A frameless Linux window cannot show a native menu bar, so keep it hidden and
    // serve the menu through the Alt popup below.
    autoHideMenuBar: process.platform === 'linux',
    webPreferences: {
      preload: join(currentDir, '../preload/preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  window.once('ready-to-show', () => {
    window.show();
  });
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });
  // With the setting on, the close button hides the window and the server keeps running.
  // Explicit Quit sets `isQuitting` in before-quit, so it is never intercepted.
  window.on('close', (event) => {
    logger.info('window close requested', { isQuitting, keepInTray: trayState.keepInTray });
    if (isQuitting || !trayState.keepInTray) return;
    event.preventDefault();
    window.hide();
    refreshKeepAwake();
  });
  window.on('show', refreshKeepAwake);
  window.on('hide', refreshKeepAwake);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault();
  });

  if (process.platform === 'linux') {
    // Electron cannot render a menu bar in a frameless window, so a lone Alt opens the
    // application menu as a popup below the title strip. A chord such as Alt+Tab does
    // not open it.
    let altChord = false;
    window.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'Alt') {
        if (input.type === 'keyDown') altChord = false;
        if (input.type === 'keyUp' && !altChord) {
          event.preventDefault();
          popupApplicationMenu(window);
        }
        return;
      }
      if (input.alt) altChord = true;
    });
  }

  return window;
}

/** One blocker for the whole app while any agent runs and the user asked for it. */
let keepAwakeId: number | null = null;

function setKeepAwake(on: boolean): void {
  if (on && keepAwakeId === null) {
    keepAwakeId = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!on && keepAwakeId !== null) {
    if (powerSaveBlocker.isStarted(keepAwakeId)) powerSaveBlocker.stop(keepAwakeId);
    keepAwakeId = null;
  }
}

/**
 * An OS theme flip repaints the native chrome and tells the renderer to re-resolve its
 * palette, but only while the stored preference is `system`: an explicit dark or light
 * choice is the user's and must not move. `themeSource` is re-asserted because the
 * renderer sends a base scheme, which would otherwise pin the OS resolution.
 */
function handleSystemThemeChange(): void {
  const preference = readPersistedThemePreference(dbPath());
  if (preference !== 'system') return;
  nativeTheme.themeSource = 'system';
  const resolved = handleSystemThemeUpdate(preference, nativeTheme);
  const window = mainWindow;
  if (resolved === null || window === null || window.isDestroyed()) return;
  applyThemeChrome(window, resolved);
  window.webContents.send(SYSTEM_THEME_CHANNEL, resolved);
}

/**
 * The renderer's keep-awake request, plus a forced blocker while a turn runs and the
 * window is hidden: a long run must not be suspended just because the UI is in the tray.
 */
function refreshKeepAwake(): void {
  const window = mainWindow;
  const hidden = window !== null && !window.isDestroyed() && !window.isVisible();
  const forced = hidden && trayState.runningThreadIds.length > 0;
  setKeepAwake(requestedKeepAwake || forced);
}

/** Shows a hidden, minimized or unfocused window; tray Open and a second launch use it. */
function showMainWindow(): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  // `restore()` is harmless when the window is not minimized, and it de-iconifies a
  // window the WM minimized outside Electron's own state.
  window.restore();
  window.show();
  window.focus();
  refreshKeepAwake();
}

/** A notification click restores the window and lets the renderer route itself. */
function focusForNotification(route: string | undefined): void {
  showMainWindow();
  const window = mainWindow;
  if (window === null || window.isDestroyed() || route === undefined) return;
  window.webContents.send(MENU_ACTION_CHANNEL, `${NAVIGATE_ACTION_PREFIX}${route}`);
}

/** The PNG the tray uses: the desktop resource, then the web icons in dev and packaged. */
function trayIconPath(): string | null {
  const candidates = [
    join(currentDir, '../../resources/icon.png'),
    resolve(app.getAppPath(), '../web/public/icons/icon-192.png'),
    join(process.resourcesPath, 'web', 'icons', 'icon-192.png'),
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}

/**
 * Creates a fresh pairing code through the same endpoint the settings screen uses and
 * puts its URL on the clipboard. The tray never carries the URL itself.
 */
async function copyPairingLink(): Promise<void> {
  const info = bootstrap;
  if (info === null) return;
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/pair/create`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${info.token}`,
        'content-type': 'application/json',
      },
    });
    if (!response.ok) throw new Error(`pair/create answered HTTP ${response.status}`);
    const payload: unknown = await response.json();
    const url =
      typeof payload === 'object' && payload !== null ? Reflect.get(payload, 'url') : undefined;
    if (typeof url !== 'string' || url.length === 0) {
      throw new Error('pair/create returned no url');
    }
    clipboard.writeText(url);
  } catch (error) {
    logger.warn('copy pairing link failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

function setupTray(): void {
  const icon = trayIconPath();
  if (icon === null) {
    logger.warn('tray icon not found');
    return;
  }
  try {
    tray = createTray({
      icon,
      initial: trayState,
      open: showMainWindow,
      copyPairingLink: () => void copyPairingLink(),
      stopAllRuns: (threadIds) => {
        const window = mainWindow;
        if (window === null || window.isDestroyed()) return;
        window.webContents.send(TRAY_STOP_ALL_CHANNEL, [...threadIds]);
      },
      quit: () => app.quit(),
    });
  } catch (error) {
    logger.warn('tray unavailable', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Electron drops a notification's click handler when the JS object is collected. */
const MAX_LIVE_NOTIFICATIONS = 20;
const NOTIFICATION_SHOW_TIMEOUT_MS = 5_000;
const liveNotifications = createRetainer<Notification>(MAX_LIVE_NOTIFICATIONS);

const notificationDelivery: NotificationDelivery = {
  isSupported: () => Notification.isSupported(),
  show: (options, route) => {
    const notification = new Notification(options);
    const id = liveNotifications.retain(notification);
    const { promise, resolve } = Promise.withResolvers<NotificationShowOutcome>();
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (outcome: NotificationShowOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    timer = setTimeout(() => {
      settle({ shown: false, error: 'the notification daemon did not answer' });
    }, NOTIFICATION_SHOW_TIMEOUT_MS);

    notification.on('show', () => settle({ shown: true }));
    notification.on('failed', (_event, error) => {
      liveNotifications.release(id);
      // Electron logs the libnotify detail itself and passes an empty string here.
      settle({
        shown: false,
        error: error.length > 0 ? error : 'the notification daemon did not show it',
      });
    });
    notification.on('click', () => {
      liveNotifications.release(id);
      focusForNotification(route);
    });
    notification.on('close', () => liveNotifications.release(id));
    notification.show();
    return promise;
  },
};

function windowFromEvent(event: IpcMainInvokeEvent): BrowserWindow | null {
  const window = BrowserWindow.fromWebContents(event.sender);
  return window === null || window.isDestroyed() ? null : window;
}

function registerIpcHandlers(): void {
  ipcMain.handle(BOOTSTRAP_CHANNEL, (): BootstrapInfo => {
    if (bootstrap === null) throw new Error('The Tuffcode server is not ready yet.');
    // Live status: the write path re-checks on every request, so the banner must too.
    return bootstrapWithLiveSecrets(bootstrap, secretStore?.status() ?? null);
  });

  ipcMain.handle(CHECK_UPDATES_CHANNEL, (): Promise<UpdateCheckOutcome> => checkNow());

  ipcMain.on(BROWSER_VIEW_NAVIGATE_CHANNEL, (event, raw: unknown) => {
    if (!isTrustedBrowserSender(event.sender)) return;
    if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return;
    // The pane's URL bar is the user typing the origin, so a private address is allowed.
    void browserView()
      ?.navigateAsUser(raw)
      .catch(() => undefined);
  });

  ipcMain.on(BROWSER_VIEW_DECIDE_CHANNEL, (event, raw: unknown) => {
    if (!isTrustedBrowserSender(event.sender)) return;
    const decision = parseBrowserDecision(raw);
    if (decision === null) return;
    void browserView()
      ?.decideApproval(decision.origin, decision.decision, decision.remember)
      .catch(() => undefined);
  });

  ipcMain.handle(BROWSER_VIEW_CLEAR_COOKIES_CHANNEL, async (event): Promise<void> => {
    if (!isTrustedBrowserSender(event.sender)) return;
    await browserView()?.clearCookies();
  });

  ipcMain.on(BROWSER_VIEW_BOUNDS_CHANNEL, (event, raw: unknown) => {
    if (!isTrustedBrowserSender(event.sender)) return;
    const bounds = parseBrowserViewBounds(raw);
    if (bounds === null) return;
    browserView()?.setBounds(bounds);
  });

  ipcMain.on(BROWSER_VIEW_OBSCURED_CHANNEL, (event, raw: unknown) => {
    if (!isTrustedBrowserSender(event.sender)) return;
    browserView()?.setObscured(raw === true);
  });

  ipcMain.on(BROWSER_VIEW_DEVTOOLS_CHANNEL, (event) => {
    if (!isTrustedBrowserSender(event.sender)) return;
    browserView()?.openDevTools();
  });

  ipcMain.handle(BROWSER_VIEW_STATE_CHANNEL, (event): BrowserViewState | null => {
    if (!isTrustedBrowserSender(event.sender)) return null;
    return browserView()?.state() ?? null;
  });

  ipcMain.handle(PICK_FOLDER_CHANNEL, async (event): Promise<string | null> => {
    const options: OpenDialogOptions = {
      title: 'Add project',
      properties: ['openDirectory', 'createDirectory'],
    };
    const parent = BrowserWindow.fromWebContents(event.sender);
    const result =
      parent === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(parent, options);
    const [folder] = result.filePaths;
    return result.canceled || folder === undefined ? null : folder;
  });

  ipcMain.handle(PICK_FILE_CHANNEL, async (event, raw: unknown): Promise<string | null> => {
    const request = parsePickFileRequest(raw);
    if (request === null) return null;
    const options: OpenDialogOptions = {
      title: request.title ?? 'Choose a file',
      properties: ['openFile'],
      filters: [{ name: request.extensions.join(', '), extensions: request.extensions }],
    };
    const parent = BrowserWindow.fromWebContents(event.sender);
    const result =
      parent === null
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(parent, options);
    const [file] = result.filePaths;
    return result.canceled || file === undefined ? null : file;
  });

  ipcMain.on(NOTIFY_CHANNEL, (_event, raw: unknown) => {
    const request = parseNotifyRequest(raw);
    if (request === null) return;
    void deliverNotification(request, notificationDelivery).then((result) => {
      if (result.error !== undefined) {
        logger.warn('notification failed', { reason: result.error });
      }
    });
  });

  // Invoked by the Settings test button so the renderer can report what happened.
  ipcMain.handle(NOTIFY_TEST_CHANNEL, async (_event, raw: unknown): Promise<NotifyTestResult> => {
    const request = parseNotifyRequest(raw);
    if (request === null) {
      return {
        supported: Notification.isSupported(),
        shown: false,
        error: 'The notification request was rejected.',
      };
    }
    const result = await deliverNotification(request, notificationDelivery);
    if (result.error !== undefined) {
      logger.warn('test notification failed', { reason: result.error });
    }
    return result;
  });

  ipcMain.on(KEEP_AWAKE_CHANNEL, (_event, on: unknown) => {
    requestedKeepAwake = on === true;
    refreshKeepAwake();
  });

  ipcMain.on(TRAY_STATE_CHANNEL, (_event, raw: unknown) => {
    const report = parseTrayReport(raw);
    if (report === null) return;
    trayState = report;
    tray?.update(report);
    refreshKeepAwake();
  });

  ipcMain.on(OPEN_EXTERNAL_CHANNEL, (_event, url: unknown) => {
    if (!isExternalUrl(url)) return;
    void shell.openExternal(url).catch((error: unknown) => {
      logger.warn('open external failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
    });
  });

  ipcMain.on(SET_THEME_CHANNEL, (event, theme: unknown) => {
    if (!isTheme(theme)) return;
    // The renderer sends the base scheme it just applied, but the stored preference
    // decides whether the OS keeps control of `themeSource`. The payload still paints
    // the immediate chrome, so a settings write that has not reached the database yet
    // cannot paint the previous preference.
    const preference = readPersistedThemePreference(dbPath());
    nativeTheme.themeSource = preference;
    const base: ResolvedTheme =
      theme === 'system' ? resolveTheme('system', nativeTheme.shouldUseDarkColors) : theme;
    const resolved: ResolvedTheme =
      preference === 'system' ? resolveTheme('system', nativeTheme.shouldUseDarkColors) : base;
    const target =
      BrowserWindow.getFocusedWindow() ?? BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    if (target === null || target.isDestroyed()) return;
    applyThemeChrome(target, resolved);
  });

  // Caption controls for the frameless window; each handler resolves after the window
  // transition so the renderer can keep the button disabled meanwhile.
  ipcMain.handle(WINDOW_MINIMIZE_CHANNEL, (event): void => {
    windowFromEvent(event)?.minimize();
  });

  ipcMain.handle(WINDOW_TOGGLE_MAXIMIZE_CHANNEL, (event): void => {
    const target = windowFromEvent(event);
    if (target === null) return;
    if (target.isMaximized()) target.unmaximize();
    else target.maximize();
  });

  ipcMain.handle(WINDOW_CLOSE_CHANNEL, (event): void => {
    windowFromEvent(event)?.close();
  });
}

async function loadRenderer(window: BrowserWindow, port: number): Promise<void> {
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl !== undefined && devUrl.length > 0) {
    const url = new URL(devUrl);
    url.searchParams.set('port', String(port));
    await window.loadURL(url.toString());
    return;
  }

  const indexHtml = rendererIndexFile();
  if (!existsSync(indexHtml)) {
    throw new Error(`The renderer build is missing at ${indexHtml}. Run the desktop build first.`);
  }
  await window.loadFile(indexHtml, { query: { port: String(port) } });
}

function showStartupError(title: string, detail: string): void {
  logger.error('startup failed', { title, detail });
  dialog.showErrorBox(title, detail);
}

async function startServerProcess(): Promise<RunningServer | null> {
  const entry = resolveServerEntry({
    envEntry: process.env['TUFFCODE_SERVER_ENTRY'],
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  });

  if (!existsSync(entry)) {
    showStartupError(
      'Tuffcode server not found',
      `The server bundle is missing at ${entry}.\n\nBuild it first:\n  ${serverBuildCommand()}`,
    );
    return null;
  }

  try {
    return await startServer({
      entry,
      env: {
        ...process.env,
        TUFFCODE_HOME: tuffcodeHome(),
        TUFFCODE_APP_VERSION: app.getVersion(),
      },
      logger,
    });
  } catch (error) {
    showStartupError(
      'Tuffcode could not start',
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

function readBootstrap(port: number, secrets: SecretsStatus): BootstrapInfo | null {
  try {
    const connection = readServerConnection(serverJsonPath(), port);
    return {
      port: connection.port,
      token: connection.token,
      version: app.getVersion(),
      platform: process.platform,
      home: tuffcodeHome(),
      secrets,
    };
  } catch (error) {
    showStartupError(
      'Tuffcode could not read the server connection',
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

let lockReleased = false;

/** Releases the lock once, at will-quit, so an updater-spawned build can take it. */
function releaseLockForInstall(): void {
  if (lockReleased) return;
  lockReleased = true;
  app.releaseSingleInstanceLock();
  logger.info('released the single instance lock for the update install');
}

async function bootstrapApplication(): Promise<void> {
  logger.info('starting main process', { version: app.getVersion(), packaged: app.isPackaged });
  app.setAppUserModelId('net.tuffcode.app');

  registerIpcHandlers();
  nativeTheme.on('updated', handleSystemThemeChange);

  // The utility process boots slower than the window (it parses the server bundle,
  // opens the database and runs the migrations), so it starts first and the window is
  // built while it boots. startServerProcess never rejects: it reports a failure by
  // returning null, which the await below turns into the usual error dialog.
  const starting = startServerProcess();

  const preference = readPersistedThemePreference(dbPath());
  nativeTheme.themeSource = preference;
  const window = createWindow(resolveTheme(preference, nativeTheme.shouldUseDarkColors));
  mainWindow = window;
  createApplicationMenu(window);
  setupTray();

  // Register after ready, because Electron installs its own POSIX handlers during
  // startup, and with the window in hand, because Windows delivers a logoff or restart
  // as a window session end. The installer registers only what this platform can
  // deliver and logs the list once.
  installShutdownSources({
    platform: process.platform,
    process,
    powerMonitor,
    window,
    request: shutdown.request,
    logger,
  });

  const running = await starting;
  if (running === null) {
    app.quit();
    return;
  }
  server = running;
  const store = createSecretStore();
  secretStore = store;
  attachSecretBridge(running.child, store, logger);
  browserHost = attachBrowserBridge(running.child, {
    createPage: createBrowserPage,
    notify: (message) => {
      // Electron's utilityProcess message port has no targetOrigin; the rule targets window.postMessage.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      running.child.postMessage(message);
    },
    logger,
  });
  // Recorded once at startup, and again on every refused request, so a bug report has
  // the backend that Electron actually selected. No key value is ever logged.
  const secrets = store.status();
  logger.info('secret storage status', {
    mode: secrets.mode,
    backend: secrets.backend,
    encryptionAvailable: secrets.encryptionAvailable,
  });

  const info = readBootstrap(running.port, secrets);
  if (info === null) {
    server = null;
    await stopServer(running, logger).catch(() => undefined);
    app.quit();
    return;
  }
  bootstrap = info;

  try {
    await loadRenderer(window, running.port);
  } catch (error) {
    showStartupError(
      'Tuffcode could not load its interface',
      error instanceof Error ? error.message : String(error),
    );
    app.quit();
    return;
  }

  void running.exited.then((code) => {
    if (shutdown.isShuttingDown()) return;
    logger.warn('server exited unexpectedly', { code });
  });

  setupUpdater(logger, {
    getWindow: () => mainWindow,
    checkOnStart: checkUpdatesOnStart(dbPath()),
    releaseLock: releaseLockForInstall,
  });
  logger.info('main process ready', { port: running.port });
}

/**
 * `tuffcode connect` and `tuffcode serve` answer before any window or server process
 * exists. `connect` runs in this process so safeStorage can seal the session
 * credential, except on a headless Linux host where Electron cannot start; `serve`
 * always runs as plain Node so it works headless and outlives the desktop lifecycle.
 * All of them use the same `packages/server/dist/cli.js` bundle.
 */
async function runCliMode(argv: readonly string[]): Promise<void> {
  const entry = resolveCliEntry({
    envEntry: process.env['TUFFCODE_CLI_ENTRY'],
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  });
  if (!existsSync(entry)) {
    process.stderr.write(
      `error: the CLI bundle is missing at ${entry}.\nBuild it first:\n  ${serverBuildCommand()}\n`,
    );
    await flushAndExit(1);
    return;
  }
  // Electron's event loop cannot start without a display, so a displayless Linux host
  // replaces this process with the same binary running as Node before the loop begins.
  if (requiresNodeReExec(process.platform, process.env)) {
    reExecAsNode(entry, argv);
    return;
  }
  // Chromium's own logging would otherwise interleave with the JSON document a
  // script consumes; the CLI reports its own errors.
  app.commandLine.appendSwitch('log-level', '3');
  const io = {
    stdout: (text: string): void => {
      process.stdout.write(text);
    },
    stderr: (text: string): void => {
      process.stderr.write(text);
    },
  };

  if (argv[0] === 'serve' || !shouldRunCliInProcess(argv[0], process.platform, process.env)) {
    const child = spawnCli({ entry, argv, env: process.env });
    let interruptions = 0;
    const onInterrupt = (): void => {
      interruptions += 1;
      // The child is in the same console group, so the first Ctrl+C reaches it. A
      // second one forces the exit if the signal did not land.
      if (interruptions > 1) child.kill();
    };
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onInterrupt);
    try {
      await flushAndExit(await child.exited);
    } finally {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onInterrupt);
    }
    return;
  }

  // safeStorage requires the app to be ready, and this mode never opens a window.
  await app.whenReady();
  const code = await runCliInProcess({
    entry,
    argv,
    io,
    credentials: createSafeStorageCredentials(),
  });
  await flushAndExit(code);
}

/** `app.exit` is immediate, so a piped JSON document must reach the OS first. */
async function flushAndExit(code: number): Promise<void> {
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
  app.exit(code);
}

function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  const { promise, resolve: settle } = Promise.withResolvers<void>();
  try {
    stream.write('', () => settle());
  } catch {
    settle();
  }
  return promise;
}

/**
 * Replaces this Electron process with the same binary running the CLI bundle as Node.
 * execve keeps the caller's streams and turns the CLI's exit code into the process exit
 * code, and it happens before Electron's event loop, which cannot start without a
 * display. It never returns on success.
 */
function reExecAsNode(entry: string, argv: readonly string[]): void {
  try {
    process.execve?.(process.execPath, [process.execPath, entry, ...argv], {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
    });
  } catch (error) {
    process.stderr.write(
      `error: the CLI cannot start without a display: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    app.exit(1);
    return;
  }
  process.stderr.write('error: the CLI cannot start without a display on this runtime.\n');
  app.exit(1);
}

async function startApplication(): Promise<void> {
  const hasSingleInstanceLock = await acquireSingleInstanceLock({
    request: () => app.requestSingleInstanceLock(),
    updaterRelaunch: isUpdaterRelaunch(),
    logger,
  });

  if (!hasSingleInstanceLock) {
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    // A hidden tray window still holds the lock, so a second launch reopens it instead
    // of starting a second server.
    showMainWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return;
    // With keep-in-tray on, the close button only hides the window; the tray owns the
    // app lifecycle and Quit is the only path that ends the server.
    if (trayState.keepInTray) return;
    app.quit();
  });

  app.on('before-quit', (event) => {
    // Explicit Quit always stops the server, from the tray, a hidden window or the menu.
    // The shared controller owns the drain; this flag only stops the close handler
    // from hiding the window on the way out.
    isQuitting = true;
    if (shutdown.interceptQuit()) event.preventDefault();
  });

  app.on('will-quit', () => {
    // The OS theme listener outlives the window, so it is detached before the process
    // goes away rather than firing into a torn-down nativeTheme.
    nativeTheme.removeListener('updated', handleSystemThemeChange);
    tray?.destroy();
    tray = null;
  });

  try {
    await app.whenReady();
    await bootstrapApplication();
  } catch (error: unknown) {
    showStartupError(
      'Tuffcode could not start',
      error instanceof Error ? error.message : String(error),
    );
    app.quit();
  }
}

const cliArgv = cliInvocation(process.argv, app.isPackaged);

if (cliArgv !== undefined) {
  void runCliMode(cliArgv).catch(async (error: unknown) => {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    await flushAndExit(1);
  });
} else {
  void startApplication();
}
