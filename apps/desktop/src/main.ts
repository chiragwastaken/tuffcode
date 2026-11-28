import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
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
  WINDOW_CLOSE_CHANNEL,
  WINDOW_MINIMIZE_CHANNEL,
  WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
  attachSecretBridge,
  createRetainer,
  deliverNotification,
  isExternalUrl,
  isTheme,
  parseNotifyRequest,
  parsePickFileRequest,
  type BootstrapInfo,
  type NotificationDelivery,
  type NotificationShowOutcome,
  type NotifyTestResult,
  type UpdateCheckOutcome,
} from './bridge';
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
import { createApplicationMenu } from './menu';
import { createSecretStore, type SecretStatus } from './secrets';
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
  readPersistedTheme,
  resolveTheme,
  windowChromeOptions,
  type ResolvedTheme,
} from './theme';
import { checkNow, checkUpdatesOnStart, setupUpdater } from './updater';
import { resolveUserDataPath } from './user-data';

const currentDir = fileURLToPath(new URL('.', import.meta.url));
const logger = createMainLogger();

let mainWindow: BrowserWindow | null = null;
let server: RunningServer | null = null;
let bootstrap: BootstrapInfo | null = null;
let isQuitting = false;
let shuttingDownServer: RunningServer | null = null;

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
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault();
  });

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

/** A notification click restores the window and lets the renderer route itself. */
function focusForNotification(route: string | undefined): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  // `restore()` is harmless when the window is not minimized, and it de-iconifies a
  // window the WM minimized outside Electron's own state.
  window.restore();
  window.show();
  window.focus();
  if (route !== undefined) {
    window.webContents.send(MENU_ACTION_CHANNEL, `${NAVIGATE_ACTION_PREFIX}${route}`);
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
    return bootstrap;
  });

  ipcMain.handle(CHECK_UPDATES_CHANNEL, (): Promise<UpdateCheckOutcome> => checkNow());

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
    setKeepAwake(on === true);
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
    // `shouldUseDarkColors` follows `themeSource`, so ask for `system` before resolving.
    nativeTheme.themeSource = theme;
    const resolved = resolveTheme(theme, nativeTheme.shouldUseDarkColors);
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

function readBootstrap(port: number, secrets: SecretStatus): BootstrapInfo | null {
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

async function bootstrapApplication(): Promise<void> {
  logger.info('starting main process', { version: app.getVersion(), packaged: app.isPackaged });
  app.setAppUserModelId('net.tuffcode.app');

  registerIpcHandlers();

  // The utility process boots slower than the window (it parses the server bundle,
  // opens the database and runs the migrations), so it starts first and the window is
  // built while it boots. startServerProcess never rejects: it reports a failure by
  // returning null, which the await below turns into the usual error dialog.
  const starting = startServerProcess();

  const window = createWindow(readPersistedTheme(dbPath()));
  mainWindow = window;
  createApplicationMenu(window);

  const running = await starting;
  if (running === null) {
    app.quit();
    return;
  }
  server = running;
  const secretStore = createSecretStore();
  attachSecretBridge(running.child, secretStore, logger);

  const info = readBootstrap(running.port, secretStore.status());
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
    if (isQuitting) return;
    logger.warn('server exited unexpectedly', { code });
  });

  setupUpdater(logger, {
    getWindow: () => mainWindow,
    checkOnStart: checkUpdatesOnStart(dbPath()),
  });
  logger.info('main process ready', { port: running.port });
}

/**
/**
 * Stops the server once and then quits. Signals and a logind shutdown use the same path
 * as `before-quit`. A second request skips the wait: it force-kills the utility process
 * and exits immediately so a stuck shutdown cannot hang the app.
 */
function shutdown(): void {
  if (isQuitting) {
    shuttingDownServer?.child.kill();
    app.exit(0);
    return;
  }
  isQuitting = true;
  const running = server;
  server = null;
  shuttingDownServer = running;
  if (running === null) {
    app.quit();
    return;
  }
  void stopServer(running, logger)
    .catch((error: unknown) => {
      logger.warn('server shutdown failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      shuttingDownServer = null;
      app.quit();
    });
}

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

const cliArgv = cliInvocation(process.argv, app.isPackaged);

if (cliArgv !== undefined) {
  void runCliMode(cliArgv).catch(async (error: unknown) => {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    await flushAndExit(1);
  });
} else {
  const hasSingleInstanceLock = app.requestSingleInstanceLock();

  if (!hasSingleInstanceLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (mainWindow === null) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    });

    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });

    app.on('before-quit', (event) => {
      if (isQuitting || server === null) return;
      event.preventDefault();
      shutdown();
    });

    void app
      .whenReady()
      .then(() => {
        // Electron installs its own POSIX handlers for these signals during startup, and
        // they only post a quit. Register after ready so the drain below runs and a second
        // signal can exit at once instead of waiting on the first shutdown.
        for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
          process.on(signal, () => {
            logger.info('received signal, shutting down', { signal });
            shutdown();
          });
        }
        // Electron on Linux reports a system shutdown only through powerMonitor.
        powerMonitor.on('shutdown', () => {
          logger.info('system shutdown requested');
          shutdown();
        });
        return bootstrapApplication();
      })
      .catch((error: unknown) => {
        showStartupError(
          'Tuffcode could not start',
          error instanceof Error ? error.message : String(error),
        );
        app.quit();
      });
  }
}
