import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import {
  addMockProvider,
  addProjectThroughUi,
  createThreadThroughSidebar,
  openDock,
  seedDefaultModel,
} from './helpers';

const DENY_BODY = 'DENY PAGE OK';
const PLAIN_BODY = 'Plain local page';

/**
 * The database lives in the XDG data dir on Linux, not under TUFFCODE_HOME. A per-file
 * temp dir keeps this spec independent of any other suite on the machine, and the app
 * env (built by the shared fixture from process.env) inherits it. Nothing shared is
 * edited. The same recipe reproduces a manual run.
 */
let xdgRoot = '';
let savedDataHome: string | undefined;
let savedConfigHome: string | undefined;

test.beforeAll(() => {
  xdgRoot = mkdtempSync(join(tmpdir(), 'tuffcode-browser-view-xdg-'));
  savedDataHome = process.env['XDG_DATA_HOME'];
  savedConfigHome = process.env['XDG_CONFIG_HOME'];
  process.env['XDG_DATA_HOME'] = join(xdgRoot, 'data');
  process.env['XDG_CONFIG_HOME'] = join(xdgRoot, 'config');
  mkdirSync(join(xdgRoot, 'data'), { recursive: true });
  mkdirSync(join(xdgRoot, 'config'), { recursive: true });
});

test.afterAll(() => {
  if (savedDataHome === undefined) delete process.env['XDG_DATA_HOME'];
  else process.env['XDG_DATA_HOME'] = savedDataHome;
  if (savedConfigHome === undefined) delete process.env['XDG_CONFIG_HOME'];
  else process.env['XDG_CONFIG_HOME'] = savedConfigHome;
  rmSync(xdgRoot, { recursive: true, force: true });
});

/** Two local pages: one refuses framing, one is ordinary. No network is used. */
async function startFixtureServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    if (request.url === '/deny') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
        'content-security-policy': "frame-ancestors 'none'",
      });
      response.end(
        `<!doctype html><html><head><title>Deny fixture</title></head><body><h1>${DENY_BODY}</h1></body></html>`,
      );
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<!doctype html><html><head><title>Plain fixture</title></head><body><h1>${PLAIN_BODY}</h1></body></html>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { server, port };
}

interface ViewSnapshot {
  url: string;
  text: string;
  bounds: { x: number; y: number; width: number; height: number };
  visible: boolean;
  devtools: boolean;
  png: string;
}

async function snapshot(app: ElectronApplication): Promise<ViewSnapshot | null> {
  return app.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window === undefined) return null;
    // Electron's View union does not expose webContents; this app attaches exactly one.
    const view = window.contentView.children.find((child) => 'webContents' in child) as
      | {
          webContents: {
            getURL(): string;
            isDevToolsOpened(): boolean;
            executeJavaScript(code: string): Promise<unknown>;
            capturePage(): Promise<{ toDataURL(): string }>;
            closeDevTools(): void;
          };
          getBounds(): { x: number; y: number; width: number; height: number };
          getVisible?(): boolean;
        }
      | undefined;
    if (view === undefined) return null;
    const contents = view.webContents;
    const text = await contents
      .executeJavaScript('document.body ? document.body.innerText : ""')
      .catch(() => '');
    const image = await contents.capturePage();
    const bounds = view.getBounds();
    return {
      url: contents.getURL(),
      text: typeof text === 'string' ? text : '',
      bounds,
      visible: view.getVisible?.() ?? bounds.width > 0,
      devtools: contents.isDevToolsOpened(),
      png: image.toDataURL(),
    };
  });
}

async function closeViewDevTools(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const view = window?.contentView.children.find((child) => 'webContents' in child) as
      | { webContents: { closeDevTools(): void } }
      | undefined;
    view?.webContents.closeDevTools();
  });
}

/** The pane's bridge surface, narrowed from the preload's unknown object. */
async function viewState(page: Page): Promise<{ visible: boolean; obscured: boolean } | null> {
  return page.evaluate(async () => {
    const holder = window as unknown as {
      tuffcode?: {
        browserView?: { getState(): Promise<{ visible: boolean; obscured: boolean } | null> };
      };
    };
    const bridge = holder.tuffcode?.browserView;
    return bridge === undefined ? null : bridge.getState();
  });
}

test('hosts the browser dock in a native view', async ({ session, workspace, mock, rpc }) => {
  test.setTimeout(180_000);
  const { page, app } = session;
  const fixture = await startFixtureServer();
  mkdirSync('.local/proof', { recursive: true });
  try {
    await addProjectThroughUi(session, workspace);
    await addMockProvider(page, mock);
    await seedDefaultModel(rpc);
    await createThreadThroughSidebar(page);

    await openDock(page, 'browser');
    await expect(page.getByTestId('browser-pane')).toBeVisible();

    // A page that refuses framing still renders, and its text is readable.
    const denyUrl = `http://127.0.0.1:${fixture.port}/deny`;
    await page.getByTestId('browser-address').fill(denyUrl);
    await page.getByTestId('browser-address').press('Enter');
    await expect(page.getByTestId('browser-view-surface')).toBeVisible();
    await expect(page.getByTestId('browser-frame')).toHaveCount(0);
    await expect.poll(async () => (await snapshot(app))?.url ?? '', { timeout: 30_000 }).toContain(denyUrl);
    const denied = await snapshot(app);
    expect(denied?.text).toContain(DENY_BODY);
    writeFileSync('.local/proof/browser-deny.png', Buffer.from(denied?.png.split(',')[1] ?? '', 'base64'));

    // Bounds follow the pane in DIPs, before and after a window resize.
    const surface = await page.getByTestId('browser-view-surface').boundingBox();
    const before = await snapshot(app);
    expect(Math.abs((surface?.x ?? 0) - (before?.bounds.x ?? 0))).toBeLessThanOrEqual(2);
    expect(Math.abs((surface?.width ?? 0) - (before?.bounds.width ?? 0))).toBeLessThanOrEqual(2);
    expect(before?.visible).toBe(true);

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1300, 900);
    });
    await page.waitForTimeout(500);
    const surfaceAfter = await page.getByTestId('browser-view-surface').boundingBox();
    const after = await snapshot(app);
    expect(Math.abs((surfaceAfter?.x ?? 0) - (after?.bounds.x ?? 0))).toBeLessThanOrEqual(2);
    expect(Math.abs((surfaceAfter?.width ?? 0) - (after?.bounds.width ?? 0))).toBeLessThanOrEqual(2);
    expect(after?.bounds.x).not.toBe(before?.bounds.x);

    // An ordinary local page renders and is readable.
    const plainUrl = `http://127.0.0.1:${fixture.port}/plain`;
    await page.getByTestId('browser-address').fill(plainUrl);
    await page.getByTestId('browser-address').press('Enter');
    await expect.poll(async () => (await snapshot(app))?.url ?? '', { timeout: 30_000 }).toContain(plainUrl);
    const plain = await snapshot(app);
    expect(plain?.text).toContain(PLAIN_BODY);
    writeFileSync('.local/proof/browser-plain.png', Buffer.from(plain?.png.split(',')[1] ?? '', 'base64'));

    // DevTools opens for the view, not the renderer.
    await page.getByTestId('browser-devtools').click();
    await expect.poll(async () => (await snapshot(app))?.devtools ?? false, { timeout: 15_000 }).toBe(true);
    await closeViewDevTools(app);

    // An overlay hides the native view: the command palette paints over the dock.
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('command-palette')).toBeVisible();
    const obscured = await viewState(page);
    expect(obscured?.obscured).toBe(true);
    expect(obscured?.visible).toBe(false);
    await page.screenshot({ path: '.local/proof/browser-overlay.png' });

    await page.keyboard.press('Escape');
    await expect
      .poll(async () => (await viewState(page))?.visible ?? false, { timeout: 15_000 })
      .toBe(true);

    // window.open is denied and the pane shows the reason.
    await app.evaluate(async ({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const view = window?.contentView.children.find((child) => 'webContents' in child) as
        | { webContents: { executeJavaScript(code: string): Promise<unknown> } }
        | undefined;
      await view?.webContents.executeJavaScript('window.open("https://example.com")').catch(() => undefined);
    });
    await expect(page.getByTestId('browser-denied')).toBeVisible();
    await expect(page.getByTestId('browser-denied')).toContainText('window.open');

  } finally {
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
  }
});
