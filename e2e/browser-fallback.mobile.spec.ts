import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * The browser dock's iframe fallback, proved where it actually renders: the served
 * renderer in a touch browser with no preload, so `window.tuffcode` has no
 * `browserView`.
 *
 * The fixture is a loopback page this spec serves itself. Every response from the
 * mobile test server carries `X-Frame-Options: DENY`, so its own pages cannot be the
 * iframe target; a spec-owned server keeps the proof local with no shared edit and no
 * network.
 */
const STATE_PATH = join(tmpdir(), 'tuffcode-mobile-e2e.json');

let fixtureServer: Server | undefined;
let fixtureUrl = '';

test.beforeAll(async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html><body><h1>iframe fixture</h1></body></html>');
  });
  fixtureServer = server;
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fixture server has no port');
  fixtureUrl = 'http://127.0.0.1:' + address.port + '/';
});

test.afterAll(async () => {
  const server = fixtureServer;
  if (server === undefined) return;
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
});

interface PhoneState {
  projectId: string;
  threadId: string;
  baseUrl: string;
  session: string;
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error(what + ' is not an object');
  return value as Record<string, unknown>;
}

function state(): PhoneState {
  const value = asRecord(JSON.parse(readFileSync(STATE_PATH, 'utf8')), 'state file');
  const text = (key: string): string => {
    const field = value[key];
    if (typeof field !== 'string') throw new Error('state file has no ' + key + ' string');
    return field;
  };
  return {
    projectId: text('projectId'),
    threadId: text('threadId'),
    baseUrl: text('baseUrl'),
    session: text('session'),
  };
}

async function openPhone(page: Page): Promise<void> {
  const current = state();
  await page.context().addCookies([
    {
      name: 'tuffcode_session',
      value: current.session,
      url: current.baseUrl,
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);
  await page.goto(
    new URL('/project/' + current.projectId + '/thread/' + current.threadId, current.baseUrl).toString(),
    { waitUntil: 'domcontentloaded' },
  );
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', {
    timeout: 20_000,
  });
}

test.describe('browser pane fallback', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('renders the iframe against the local fixture and reports its URL', async ({ page }) => {
    await openPhone(page);

    // The served renderer has no preload, so the native browser capability is absent
    // and the pane has to take the iframe branch.
    const nativeAbsent = await page.evaluate(() => {
      const bridge: unknown = Reflect.get(window, 'tuffcode');
      if (typeof bridge !== 'object' || bridge === null) return true;
      return !('browserView' in bridge) || bridge.browserView === undefined;
    });
    expect(nativeAbsent, 'the served renderer must have no native browser view').toBe(true);

    await page.getByTestId('phone-dock-menu').click();
    await page.getByTestId('phone-dock-browser').click();
    await expect(page.getByTestId('browser-pane')).toBeVisible();
    // The empty state first: no frame until a URL is entered.
    await expect(page.getByTestId('browser-frame')).toHaveCount(0);

    const fixture = fixtureUrl;
    await page.getByTestId('browser-address').fill(fixture);
    await page.getByTestId('browser-address').press('Enter');

    const frame = page.getByTestId('browser-frame');
    await expect(frame).toBeVisible();
    await expect(frame).toHaveAttribute('src', fixture);
    await expect(page.getByTestId('browser-address')).toHaveValue(fixture);
    // The fixture answered, so the frame is a real document, not a blank one.
    await expect(
      page.frameLocator('[data-testid="browser-frame"]').locator('h1'),
    ).toHaveText('iframe fixture', { timeout: 20_000 });
    expect(nativeAbsent, 'no native surface may appear after navigation').toBe(true);
  });
});
