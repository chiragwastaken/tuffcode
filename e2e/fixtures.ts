import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockOpenAI, type MockOpenAI } from './mock-openai';
import { connectRpc, type HarnessRpc } from './rpc';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/**
 * One budget for the launch and for the first window, because a window cannot exist
 * before the main process is ready: a smaller window budget only reports a slow runner
 * as a failed spec. A fixed 30s window budget expired on a loaded Windows runner while
 * the 60s launch budget succeeded and the app still had no window (#239).
 */
const STARTUP_TIMEOUT_MS = 60_000;

export interface E2EWorkspace {
  root: string;
  home: string;
  localAppData: string;
  appData: string;
  userData: string;
  xdgDataHome: string;
  xdgConfigHome: string;
  projectPath: string;
}

function stringEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

/**
 * A temp home, a temp app-data tree, and a real git repository. The app never sees
 * the developer's profile: TUFFCODE_HOME, LOCALAPPDATA, and TUFFCODE_USER_DATA are
 * redirected. `APPDATA` is redirected too, but Chromium ignores it for `userData`
 * (it uses the shell known-folder API), which is why `TUFFCODE_USER_DATA` exists.
 * On posix the XDG data and config roots move into the workspace as well, because
 * product code resolves logs, the database, worktrees and attachments from
 * `XDG_DATA_HOME` there, not from `LOCALAPPDATA`. USERPROFILE and HOME stay
 * untouched because Electron aborts when they move.
 */
export function createWorkspace(): E2EWorkspace {
  // A Windows runner reports TEMP in its 8.3 short form (`C:\Users\RUNNER~1\...`)
  // while the app stores the realpath, so the fixture hands out the canonical path
  // and every comparison against a stored path agrees on both platforms.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tuffcode-e2e-')));
  const home = join(root, 'home');
  const localAppData = join(root, 'localappdata');
  const appData = join(root, 'appdata');
  const userData = join(root, 'userdata');
  const xdgDataHome = join(root, 'xdg-data');
  const xdgConfigHome = join(root, 'xdg-config');
  const projectPath = join(root, 'project');
  for (const dir of [
    home,
    localAppData,
    appData,
    userData,
    xdgDataHome,
    xdgConfigHome,
    projectPath,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const git = (args: string[]): void => {
    execFileSync('git', args, { cwd: projectPath, stdio: 'ignore' });
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'e2e@example.test']);
  git(['config', 'user.name', 'Tuffcode E2E']);
  writeFileSync(join(projectPath, 'README.md'), '# e2e project\n');
  mkdirSync(join(projectPath, 'src'), { recursive: true });
  writeFileSync(join(projectPath, 'src', 'index.ts'), 'export const answer = 42;\n');
  git(['add', '.']);
  git(['commit', '-m', 'initial commit']);
  // A bare origin so the commit/push and Create PR paths can run end to end.
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '--bare', origin], { stdio: 'ignore' });
  git(['remote', 'add', 'origin', origin]);

  return {
    root,
    home,
    localAppData,
    appData,
    userData,
    xdgDataHome,
    xdgConfigHome,
    projectPath,
  };
}

export interface AppSession {
  app: ElectronApplication;
  page: Page;
  consoleErrors: string[];
  pageErrors: string[];
  close(): Promise<void>;
  relaunch(): Promise<void>;
}

/**
 * A force-killed Electron can leave its crashpad handler behind. A stale handler
 * makes the next launch abort with 0x80000003, so clear only the handlers that
 * point at this workspace's temp tree. Scoped to one workspace on purpose: a broad
 * `tuffcode-e2e-*` match would kill the handlers of a concurrent suite.
 */
function killOrphanCrashpad(root: string): void {
  if (process.platform !== 'win32') return;
  const script =
    'Get-CimInstance Win32_Process -Filter "Name=\'crashpad_handler.exe\'" | ' +
    `Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${root}') -ge 0 } | ` +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
  try {
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore',
      timeout: 15_000,
    });
  } catch {
    // Best effort: a missing handler is the normal case.
  }
}

/**
 * Deletes a workspace root, tolerating the short-lived locks Windows keeps after exit.
 * A pty or crashpad handle can outlive the app by a few hundred milliseconds, so
 * cleanup retries and then leaves the temp tree behind rather than failing a test
 * that already passed. Launch and assertion failures still propagate as before.
 */
async function removeWorkspace(root: string): Promise<void> {
  killOrphanCrashpad(root);
  const attempts = 6;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (error) {
      if (attempt === attempts) {
        console.warn(`[e2e] leaving temp workspace in place, cleanup failed: ${root}`);
        console.warn(error);
        return;
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 250);
      await promise;
    }
  }
}

/**
 * The Chromium sandbox needs an opt out only for root on Linux: images ship
 * `chrome-sandbox` root owned 0755 without the setuid bit, so Electron aborts before
 * the first window. An unprivileged Linux user keeps the sandbox, and no other
 * platform needs the switch.
 */
export function needsNoSandbox(platform: NodeJS.Platform, uid: number | undefined): boolean {
  return platform === 'linux' && uid === 0;
}

interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  consoleErrors: string[];
  pageErrors: string[];
}

/** A launch that never produced a window, as opposed to one the app failed on later. */
class NoWindowError extends Error {}

/** Kills a process and its children. A bare kill leaks children on Windows. */
function killProcessTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 15_000,
      });
      return;
    }
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/**
 * Keeps what the app itself printed, so a launch failure reports Electron's own words
 * instead of only a timeout. Attaching the listeners also keeps the pipes drained, so a
 * chatty child cannot block on a full pipe before it creates its window.
 */
function captureProcessOutput(app: ElectronApplication): () => string {
  const chunks: string[] = [];
  const keep = (chunk: Buffer | string): void => {
    chunks.push(chunk.toString());
    if (chunks.length > 400) chunks.splice(0, chunks.length - 400);
  };
  app.process().stdout?.on('data', keep);
  app.process().stderr?.on('data', keep);
  return () => chunks.join('').trim().slice(-4_000);
}

/**
 * The first page: waits for the window event and also polls `windows()`, because a page
 * created while Playwright was still attaching is not reported as a new event. A process
 * that exits without a window fails at once and carries its own output, instead of
 * sitting out the whole budget.
 */
async function firstWindow(app: ElectronApplication, output: () => string): Promise<Page> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  const failure = (detail: string): NoWindowError => {
    const captured = output();
    return new NoWindowError(
      `${detail}\napp output:\n${captured.length > 0 ? captured : '(empty)'}`,
    );
  };
  for (;;) {
    const [existing] = app.windows();
    if (existing !== undefined) return existing;
    const child = app.process();
    if (child.exitCode !== null || child.signalCode !== null) {
      const ended =
        child.exitCode !== null ? `code ${child.exitCode}` : `signal ${child.signalCode}`;
      throw failure(`the app exited with ${ended} before it produced a window`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw failure(`the app produced no window within ${STARTUP_TIMEOUT_MS}ms`);
    }
    try {
      return await app.waitForEvent('window', { timeout: Math.min(remaining, 2_000) });
    } catch {
      // No window yet: poll again, so a page created outside the listener still counts.
    }
  }
}

/**
 * Ends an app that never produced a window. Without this the stuck process outlives the
 * failed fixture, keeps its userData locked so the workspace cannot be deleted, and makes
 * the worker teardown wait 120s for it: that is the EPERM cleanup and the teardown
 * timeout reported next to the window timeout in #239.
 */
async function abandonApp(app: ElectronApplication): Promise<void> {
  const pid = app.process().pid;
  if (pid !== undefined) killProcessTree(pid);
  const closed = app.close().catch(() => undefined);
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, 5_000);
  timer.unref();
  await Promise.race([closed, promise]);
}

async function launchOnce(workspace: E2EWorkspace): Promise<LaunchedApp> {
  killOrphanCrashpad(workspace.root);
  const sandboxArgs = needsNoSandbox(process.platform, process.getuid?.())
    ? ['--no-sandbox', '--disable-setuid-sandbox']
    : [];
  const xdgEnv: Record<string, string> =
    process.platform === 'win32'
      ? {}
      : {
          XDG_DATA_HOME: workspace.xdgDataHome,
          XDG_CONFIG_HOME: workspace.xdgConfigHome,
        };
  const app = await electron.launch({
    // Software rendering only: GPU init is flaky on Windows builders and no test
    // asserts pixels. The renderer sandbox stays enabled except for root on Linux,
    // which cannot use the setuid helper and would abort before the first window.
    args: [...sandboxArgs, '--disable-gpu', 'apps/desktop'],
    cwd: repoRoot,
    env: {
      ...stringEnv(process.env),
      TUFFCODE_HOME: workspace.home,
      LOCALAPPDATA: workspace.localAppData,
      APPDATA: workspace.appData,
      TUFFCODE_USER_DATA: workspace.userData,
      // Git localizes its stderr and the specs assert English fragments plus the hint
      // line, so pin the child locale instead of inheriting the developer's.
      LC_ALL: 'C',
      LANG: 'C',
      ...xdgEnv,
    },
    timeout: STARTUP_TIMEOUT_MS,
  });

  const output = captureProcessOutput(app);
  let page: Page;
  try {
    page = await firstWindow(app, output);
  } catch (error) {
    await abandonApp(app);
    throw error;
  }
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.waitForLoadState('domcontentloaded');
  // Set a roomy window so the inspector column and pane assertions have space.
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window) window.setSize(1440, 900);
  });
  await expect(page.getByTestId('app-shell')).toBeVisible();
  return { app, page, consoleErrors, pageErrors };
}

/**
 * A windowless launch is relaunched once on Windows, because that stall happens before
 * any spec code runs and is documented as intermittent on loaded runners (#239). Every
 * assertion in the spec still runs afterwards, and the relaunch is announced in the log
 * instead of staying silent, so a real startup regression is still visible.
 */
async function launchWithRetry(workspace: E2EWorkspace): Promise<LaunchedApp> {
  try {
    return await launchOnce(workspace);
  } catch (error) {
    if (process.platform !== 'win32' || !(error instanceof NoWindowError)) throw error;
    console.warn('[e2e] the app produced no window, relaunching it once');
    console.warn(error.message);
    return await launchOnce(workspace);
  }
}

export async function launchApp(workspace: E2EWorkspace): Promise<AppSession> {
  const first = await launchWithRetry(workspace);
  const session: AppSession = {
    app: first.app,
    page: first.page,
    consoleErrors: first.consoleErrors,
    pageErrors: first.pageErrors,
    close: async () => {
      await session.app.close();
    },
    relaunch: async () => {
      await session.app.close();
      const next = await launchWithRetry(workspace);
      session.app = next.app;
      session.page = next.page;
      session.consoleErrors.length = 0;
      session.pageErrors.length = 0;
      session.consoleErrors.push(...next.consoleErrors);
      session.pageErrors.push(...next.pageErrors);
    },
  };
  return session;
}

/**
 * Replaces the native folder picker with a fixed answer. The Add project flow calls
 * the real IPC handler and dialog module, only the OS dialog itself is stubbed.
 */
export async function stubFolderDialog(app: ElectronApplication, folder: string): Promise<void> {
  await app.evaluate(async ({ dialog }, target) => {
    Object.assign(dialog, {
      showOpenDialog: async () => ({ canceled: false, filePaths: [target] }),
    });
  }, folder);
}

export interface Fixtures {
  workspace: E2EWorkspace;
  mock: MockOpenAI;
  session: AppSession;
  rpc: HarnessRpc;
}

export const test = base.extend<Fixtures>({
  // oxlint-disable-next-line no-empty-pattern -- Playwright fixtures require destructuring.
  workspace: async ({}, use) => {
    const workspace = createWorkspace();
    await use(workspace);
    await removeWorkspace(workspace.root);
  },
  // oxlint-disable-next-line no-empty-pattern -- Playwright fixtures require destructuring.
  mock: async ({}, use) => {
    const mock = await startMockOpenAI();
    await use(mock);
    await mock.close();
  },
  session: async ({ workspace }, use) => {
    const session = await launchApp(workspace);
    await use(session);
    await session.close().catch(() => undefined);
  },
  rpc: async ({ workspace }, use) => {
    const rpc = await connectRpc(workspace.home);
    await use(rpc);
    rpc.close();
  },
});

export { expect };
