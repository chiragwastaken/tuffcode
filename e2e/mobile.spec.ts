import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { asRecord, base, createCode, desktop, served, state } from './mobile-state';

/**
 * Mobile shell proof: the served build the way a phone uses it. The server comes from
 * scripts/mobile-test-server.mjs, which seeds a project, a mock provider and a thread
 * and writes the bearer token to a state file. Nothing here registers the service
 * worker by hand: the app has to do it, which is the point of the test.
 */

/** The desktop socket uses `ws`, whose client accepts the bearer subprotocol. */
interface WsClient {
  on(event: 'message', listener: (data: unknown) => void): void;
  once(event: 'open', listener: () => void): void;
  once(event: 'error', listener: (error: unknown) => void): void;
  once(
    event: 'unexpected-response',
    listener: (request: unknown, response: { statusCode?: number }) => void,
  ): void;
  once(event: 'close', listener: (code: number) => void): void;
  off(event: 'message', listener: (data: unknown) => void): void;
  send(data: string): void;
  close(): void;
}

function desktopSocket(): WsClient {
  const load = createRequire(join(process.cwd(), 'packages/server/package.json'));
  const ws = load('ws') as { WebSocket: new (url: string, protocols: string[]) => WsClient };
  // The desktop talks to its own loopback listener; the remote one is what gets closed.
  return new ws.WebSocket('ws://127.0.0.1:' + state().port + '/ws', [
    'tuffcode.bearer.' + state().token,
  ]);
}

async function claimViaApi(code: string): Promise<{ status: number; cookie: string }> {
  const response = await fetch(served('/pair/claim'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, deviceName: 'API phone' }),
  });
  const cookie = /tuffcode_session=([0-9a-f]{64})/.exec(response.headers.get('set-cookie') ?? '');
  return { status: response.status, cookie: cookie?.[1] ?? '' };
}

/**
 * Moves the harness server clock past the pairing store's five minute lifetime plus
 * TUFFCODE_MOBILE_PAIR_TTL_MS (1000 ms by default), so the next claim of a live code
 * is rejected as expired. Test-only: the control lives on the mock provider's loopback
 * port, never on the served origin.
 */
async function expirePairingCode(): Promise<void> {
  const response = await fetch(state().controlUrl + '/__test/expire-pairing', { method: 'POST' });
  expect(response.status, 'the harness must accept the pairing clock control').toBe(200);
}

async function statusOf(page: Page): Promise<string> {
  return (await page.getByTestId('connection-status').getAttribute('data-status')) ?? 'missing';
}

async function pair(page: Page): Promise<void> {
  const code = await createCode();
  await page.goto(served('/pair?code=' + code), { waitUntil: 'domcontentloaded' });
  try {
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', {
      timeout: 20_000,
    });
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    throw new Error(
      'pairing did not open at ' + page.url() + ' with body: ' + text.slice(0, 400) + ' :: ' + String(error),
    );
  }
}

/** Opens the seeded thread by URL, the way a phone opens a saved link. */
async function openThread(page: Page): Promise<void> {
  await page.goto(served('/project/' + state().projectId + '/thread/' + state().threadId), {
    waitUntil: 'domcontentloaded',
  });
  try {
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', {
      timeout: 20_000,
    });
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    throw new Error(
      'deep link did not open at ' + page.url() + ' with body: ' + text.slice(0, 400) + ' :: ' + String(error),
    );
  }
}

/**
 * Opens the app with the harness's pre-seeded session. The pairing flow itself is
 * proven by the drive, reused-code and two-device tests; the claim endpoint allows ten
 * claims a minute per address, so the turn tests must not each spend one.
 */
async function openPaired(page: Page): Promise<void> {
  await page.context().addCookies([
    {
      name: 'tuffcode_session',
      value: state().session,
      url: base(),
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);
  await page.goto(served('/'), { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', {
    timeout: 20_000,
  });
}

test('serves the shell with a linked, valid manifest', async ({ page }) => {
  await page.goto(served('/'), { waitUntil: 'domcontentloaded' });
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(href, 'index.html must link the manifest').toBeTruthy();
  const raw: unknown = await (await fetch(new URL(href ?? '/', served('/')))).json();
  const manifest = asRecord(raw, 'manifest');
  expect(manifest['name']).toBe('Tuffcode');
  const icons = Array.isArray(manifest['icons']) ? manifest['icons'] : [];
  const sizes = icons.map((icon: unknown) =>
    typeof icon === 'object' && icon !== null && 'sizes' in icon ? String(icon.sizes) : '',
  );
  expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
});

test('pairs by typing the code when the link cannot be opened', async ({ page }) => {
  await page.goto(served('/'), { waitUntil: 'domcontentloaded' });
  const input = page.getByTestId('pairing-code-input');
  await expect(input, 'an unpaired served page must offer the code field').toBeVisible({
    timeout: 20_000,
  });

  const code = await createCode();
  // Typed the way a person reads it: lowercase, split in two with a hyphen.
  await input.fill(code.slice(0, 4).toLowerCase() + '-' + code.slice(4).toLowerCase());
  await page.getByTestId('pairing-submit').click();

  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', {
    timeout: 20_000,
  });
  // The claim replaces `/pair` with `/`; the router may then open a saved thread.
  expect(new URL(page.url()).pathname.startsWith('/pair')).toBe(false);
  await expect(page.getByTestId('app-shell')).toBeVisible();
});

test('does not offer a pairing form on the desktop loopback listener', async ({ page }) => {
  await page.goto(desktop('/'), { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Could not start the Tuffcode server bridge')).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByTestId('pairing-code-input')).toHaveCount(0);
});

test('pairs a phone, registers the worker and drives a turn', async ({ page }) => {
  await pair(page);
  // The app has to register the worker itself; nothing in this spec calls register.
  // A plain HTTP LAN address is not a secure context, so the worker is only expected
  // there when the origin qualifies (loopback or HTTPS, for example Tailscale).
  const secure = await page.evaluate(() => window.isSecureContext);
  if (secure) {
    await page.waitForFunction(
      async () => (await navigator.serviceWorker.getRegistrations()).length > 0,
      null,
      { timeout: 20_000 },
    );
  }
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await expect(page.getByTestId('thread-row').filter({ hasText: 'Remote chat' }).first()).toBeVisible();
  await openThread(page);
  const input = page.getByTestId('composer-input');
  await expect(input).toBeEnabled({ timeout: 20_000 });
  await input.fill('Say hello');
  await expect(input).toHaveValue('Say hello', { timeout: 5_000 });
  await page.getByTestId('composer-send').click();
  await expect(
    page.getByTestId('assistant-message').filter({ hasText: 'Hello from the mock provider.' }).last(),
  ).toBeVisible({ timeout: 30_000 });
});

test('stops a running turn from the phone', async ({ page }) => {
  await openPaired(page);
  await openThread(page);
  const input = page.getByTestId('composer-input');
  await expect(input).toBeEnabled({ timeout: 20_000 });
  await input.fill('SLOW please count');
  await expect(input).toHaveValue('SLOW please count', { timeout: 5_000 });
  await page.getByTestId('composer-send').click();
  const stop = page.getByRole('button', { name: 'Stop' });
  await expect(stop).toBeVisible({ timeout: 20_000 });
  await stop.click();
  await expect(page.getByTestId('composer-send')).toBeVisible({ timeout: 20_000 });
});

test('shows why a turn failed', async ({ page }) => {
  await openPaired(page);
  await openThread(page);
  const input = page.getByTestId('composer-input');
  await expect(input).toBeEnabled({ timeout: 20_000 });
  await input.fill('FAIL-TURN now');
  await page.getByTestId('composer-send').click();
  // The provider answers 500, the adapter gives up, and the turn ends with an error
  // reason instead of a silent spinner. The reason has to reach the phone.
  await expect(page.getByText('request failed with status 500')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('composer-send')).toBeVisible({ timeout: 20_000 });
});

test('keeps the turn alive when the phone allows a tool', async ({ page }) => {
  await openPaired(page);
  await openThread(page);
  const input = page.getByTestId('composer-input');
  await expect(input).toBeEnabled({ timeout: 20_000 });
  // Projects share one seeded thread and the timeline is virtualized, so other pending
  // cards can be mounted. Target the approval block that follows this test's own prompt.
  const prompt = 'run-bash allow ' + test.info().project.name;
  await input.fill(prompt);
  await page.getByTestId('composer-send').click();
  const promptRow = page.locator('[data-block-key]').filter({ hasText: prompt }).last();
  await expect(promptRow).toBeVisible({ timeout: 30_000 });
  const card = promptRow
    .locator("xpath=following-sibling::*[@data-block-key][.//*[@data-testid='approval-card']][1]")
    .getByTestId('approval-card');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await card.getByTestId('approval-allow').click();
  await expect(card).toContainText('Allowed');
  // The approval becomes a tool result and the turn keeps going, so the command's
  // output arrives and the composer is usable again.
  await expect(
    page.getByTestId('assistant-message').filter({ hasText: 'The command ran successfully.' }).last(),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('composer-send')).toBeVisible({ timeout: 20_000 });
});

test('keeps the turn alive when the phone denies a tool', async ({ page }) => {
  await openPaired(page);
  await openThread(page);
  const input = page.getByTestId('composer-input');
  await expect(input).toBeEnabled({ timeout: 20_000 });
  // Projects share one seeded thread and the timeline is virtualized, so other pending
  // cards can be mounted. Target the approval block that follows this test's own prompt.
  const prompt = 'run-bash now ' + test.info().project.name;
  await input.fill(prompt);
  await page.getByTestId('composer-send').click();
  const promptRow = page.locator('[data-block-key]').filter({ hasText: prompt }).last();
  await expect(promptRow).toBeVisible({ timeout: 30_000 });
  // The approval block is not always the immediate next block (a running tool group can
  // sit between), so take the nearest following block that holds an approval card.
  const card = promptRow
    .locator("xpath=following-sibling::*[@data-block-key][.//*[@data-testid='approval-card']][1]")
    .getByTestId('approval-card');
  await expect(card).toBeVisible({ timeout: 30_000 });
  await card.getByTestId('approval-deny').click();
  await expect(card).toContainText('Denied');
  // The denial becomes a tool result and the turn keeps going, so the next assistant
  // message arrives and the composer is usable again.
  await expect(
    page.getByTestId('assistant-message').filter({ hasText: 'The command was denied.' }).last(),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('composer-send')).toBeVisible({ timeout: 20_000 });
});

test('highlights a code block in a reply on the phone', async ({ page }) => {
  await openPaired(page);
  await openThread(page);
  const input = page.getByTestId('composer-input');
  await expect(input).toBeEnabled({ timeout: 20_000 });
  await input.fill('show-code please');
  await page.getByTestId('composer-send').click();
  // Shiki renders `pre.shiki`; the plain fallback is a bare `pre`. Its wasm needs
  // `wasm-unsafe-eval` in the served CSP, so this fails if the policy drops it.
  await expect(page.locator('pre.shiki')).toBeVisible({ timeout: 30_000 });
});

test('keeps the app shell when the network is gone', async ({ page, context }) => {
  await openPaired(page);
  const secure = await page.evaluate(() => window.isSecureContext);
  // A plain http LAN address is not a secure context, so no worker can serve the shell
  // there. The loopback and HTTPS runs are the ones that prove it.
  test.skip(!secure, 'a plain http LAN origin has no service worker to serve the shell');
  // Boot registers the worker and the activate step claims it. One controlled load is
  // what caches the hashed assets; the install step only knows the shell URLs.
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, {
    timeout: 20_000,
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', {
    timeout: 20_000,
  });
  await context.setOffline(true);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    // Offline the bridge cannot answer, so the cached bundle paints the app's own
    // "server unreachable" state. A browser error page has no such text, so this proves
    // the shell and its module came from Cache Storage, not from the network.
    await expect(page.getByText('Could not start the Tuffcode server bridge')).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    await context.setOffline(false);
  }
});

test('reconnects after the network drops', async ({ page, context, browserName }) => {
  // WebKit's offline emulation does not stop traffic on an already open socket, so the
  // heartbeat has nothing to notice there. The missed-probe reset is covered by a fake
  // timer unit test in apps/web/src/rpc/client.test.ts.
  test.skip(browserName !== 'chromium', 'WebKit does not cut an open socket offline');
  await openPaired(page);
  await context.setOffline(true);
  // The heartbeat notices a silent socket within two intervals.
  await expect
    .poll(async () => statusOf(page), { timeout: 45_000 })
    .not.toBe('open');
  await context.setOffline(false);
  await expect
    .poll(async () => statusOf(page), { timeout: 45_000 })
    .toBe('open');
});

test('caps WebSocket reconnect attempts during a twenty second outage', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'WebKit does not cut an open socket offline');
  await openPaired(page);
  // The socket that carries the open connection was created before this listener, so
  // the count is only what the reconnect loop makes during the outage.
  let created = 0;
  page.on('websocket', () => {
    created += 1;
  });
  await context.setOffline(true);
  const outage = Promise.withResolvers<void>();
  setTimeout(outage.resolve, 20_000);
  await outage.promise;
  await context.setOffline(false);
  // Backoff is 500 ms, 1 s, 2 s, 4 s, 8 s, then 10 s. Even if the open socket dies at
  // once, twenty seconds allows five attempts and never a tight loop.
  expect(created, 'reconnect attempts must stay bounded while the network is gone').toBeLessThanOrEqual(
    5,
  );
  await expect.poll(async () => statusOf(page), { timeout: 45_000 }).toBe('open');
});

test('shows signed out after a revoked session and stays there on reload', async ({ page }) => {
  // Pair a device for this test alone. The seeded session is shared by every
  // openPaired test, so revoking it here would break the rest of the run.
  await pair(page);
  const listed = await fetch(desktop('/remote/sessions'), {
    headers: { authorization: `Bearer ${state().token}` },
  });
  const body = asRecord(await listed.json(), 'session list');
  const sessions = Array.isArray(body['sessions']) ? body['sessions'] : [];
  const newest = sessions
    .map((session) => asRecord(session, 'session'))
    .find((session) => session['deviceName'] !== 'Seeded phone');
  if (newest === undefined) throw new Error('the paired session was not listed');
  const id = newest['id'];
  if (typeof id !== 'string') throw new Error('the paired session has no id');
  const revoked = await fetch(desktop('/remote/sessions/revoke'), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${state().token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ id }),
  });
  expect(await revoked.json()).toEqual({ revoked: 1 });

  // The socket drops, the client probes /bootstrap, and a 401 replaces the app.
  await expect(page.getByTestId('signed-out')).toBeVisible({ timeout: 20_000 });
  await expect(
    page.getByText('This device is no longer paired, open a new link from the desktop'),
  ).toBeVisible();

  // A reload must land on the same screen without dialing the socket at all.
  let created = 0;
  page.on('websocket', () => {
    created += 1;
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('signed-out')).toBeVisible({ timeout: 20_000 });
  const settle = Promise.withResolvers<void>();
  setTimeout(settle.resolve, 3_000);
  await settle.promise;
  expect(created, 'a signed-out page must not open a socket').toBe(0);
});

test('pairs a second device and revoke cuts only that one', async ({ browser }) => {
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const one = await first.newPage();
    const two = await second.newPage();
    // Both devices are paired by this test, so it never depends on the harness's shared
    // seeded session, which a revoked-session test can invalidate for the rest of a run.
    await pair(one);
    await pair(two);

    const listed = await fetch(desktop('/remote/sessions'), {
      headers: { authorization: `Bearer ${state().token}` },
    });
    const sessions = (await listed.json()) as { sessions: { id: string; connected: boolean }[] };
    const connected = sessions.sessions.filter((session) => session.connected);
    expect(connected).toHaveLength(2);
    // Revoked rows from earlier tests stay in the list, so the newest *connected*
    // session is the second device this test just paired.
    const newest = connected[0];
    if (newest === undefined) throw new Error('no paired sessions were listed');

    const revoked = await fetch(desktop('/remote/sessions/revoke'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${state().token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: newest.id }),
    });
    expect(await revoked.json()).toEqual({ revoked: 1 });
    await expect.poll(async () => statusOf(two), { timeout: 10_000 }).not.toBe('open');
    expect(await statusOf(one)).toBe('open');
  } finally {
    await first.close();
    await second.close();
  }
});

test('refuses a reused pairing code', async () => {
  const code = await createCode();
  expect((await claimViaApi(code)).status).toBe(201);
  expect((await claimViaApi(code)).status).toBe(401);
});

test('rejects a pairing code after the test TTL expires', async ({ page }) => {
  const code = await createCode();
  // The harness gives a code a test-only TTL. The control moves the server clock past
  // the pairing store's five minute lifetime plus TUFFCODE_MOBILE_PAIR_TTL_MS, so this
  // code is already expired by the time the phone claims it.
  await expirePairingCode();
  await page.goto(served('/pair?code=' + code), { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Pairing failed', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('HTTP 401')).toBeVisible();
});

test('disabling remote access cuts every paired device', async ({ browser }) => {
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const one = await first.newPage();
    const two = await second.newPage();
    // Pair both devices here instead of reusing the seeded session: a revoked-session
    // test elsewhere in the run must not be able to kill the cookie this test opens.
    await pair(one);
    await pair(two);

    const socket = desktopSocket();
    await new Promise<void>((ready, fail) => {
      const timer = setTimeout(() => fail(new Error('the desktop socket did not open')), 10_000);
      socket.once('open', () => {
        clearTimeout(timer);
        ready();
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        fail(error);
      });
      socket.once('unexpected-response', (_request, response) => {
        clearTimeout(timer);
        fail(new Error('upgrade answered HTTP ' + String(response.statusCode)));
      });
      socket.once('close', (code) => {
        clearTimeout(timer);
        fail(new Error('socket closed before open with code ' + code));
      });
    });
    const request = (id: string, method: string, params: unknown): Promise<Record<string, unknown>> => {
      const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
      const onMessage = (data: unknown): void => {
        const frame = JSON.parse(String(data)) as { id?: string };
        if (frame.id !== id) return;
        clearTimeout(timer);
        socket.off('message', onMessage);
        resolve(frame as Record<string, unknown>);
      };
      const timer = setTimeout(() => {
        socket.off('message', onMessage);
        reject(new Error('no reply to ' + method));
      }, 5_000);
      socket.on('message', onMessage);
      socket.send(JSON.stringify({ id, method, params }));
      return promise;
    };
    const settings = await request('get', 'settings.get', {});
    const result = settings['result'];
    if (typeof result !== 'object' || result === null || !('remote' in result)) {
      throw new Error('settings.get did not return the remote block');
    }
    const remote = result.remote;
    if (typeof remote !== 'object' || remote === null) throw new Error('remote is not an object');
    const saved = await request('set', 'settings.set', {
      patch: { remote: { ...remote, enabled: false } },
    });
    expect(saved['ok']).toBe(true);

    await expect.poll(async () => statusOf(one), { timeout: 10_000 }).not.toBe('open');
    await expect.poll(async () => statusOf(two), { timeout: 10_000 }).not.toBe('open');
    await expect(fetch(served('/health'))).rejects.toThrow();

    // Every mobile project in one invocation shares this server, so turn remote access
    // back on for the projects that run after this one. The persisted settings may hold
    // the default port, so restore the address the harness actually bound.
    const publicUrl = new URL(state().baseUrl);
    const restored = await request('restore', 'settings.set', {
      patch: {
        remote: {
          ...remote,
          enabled: true,
          bindHost: publicUrl.hostname,
          port: state().remotePort,
          publicUrl: state().baseUrl,
        },
      },
    });
    expect(restored['ok']).toBe(true);
    await expect
      .poll(
        async () => {
          try {
            return (await fetch(served('/health'))).status;
          } catch {
            return 0;
          }
        },
        { timeout: 10_000 },
      )
      .toBe(200);
    socket.close();
  } finally {
    await first.close();
    await second.close();
  }
});

/**
 * The topbar status control has to stay reachable at phone widths: a 44 by 44 target,
 * beside the dock button, opening the state sheet with a Reconnect that rebuilds the
 * socket in place.
 */
async function assertConnectionControl(page: Page, context: BrowserContext): Promise<void> {
  await openPaired(page);
  await openThread(page);
  const trigger = page.getByTestId('connection-status');
  await expect(trigger).toBeVisible();
  const box = await trigger.boundingBox();
  expect(box?.width ?? 0, 'the status control must be at least 44 px wide').toBeGreaterThanOrEqual(44);
  expect(box?.height ?? 0, 'the status control must be at least 44 px tall').toBeGreaterThanOrEqual(44);
  const dock = page.getByTestId('phone-dock-menu');
  await expect(dock).toBeVisible();
  const dockBox = await dock.boundingBox();
  if (box !== null && dockBox !== null) {
    const separated = box.x + box.width <= dockBox.x || dockBox.x + dockBox.width <= box.x;
    expect(separated, 'the status control must not overlap the dock button').toBe(true);
  }

  await trigger.click();
  await expect(page.getByTestId('connection-popover')).toBeVisible();
  await expect(page.getByTestId('connection-port')).not.toHaveText('unknown');
  await expect(page.getByTestId('connection-version')).not.toHaveText('unknown');

  // Drop the network, wait for the state to leave open, restore it, then let the
  // Reconnect action rebuild the socket without a page reload.
  await context.setOffline(true);
  await expect.poll(async () => statusOf(page), { timeout: 30_000 }).not.toBe('open');
  await context.setOffline(false);
  if (!(await page.getByTestId('connection-popover').isVisible())) await trigger.click();
  await page.getByTestId('connection-reconnect').click();
  await expect.poll(async () => statusOf(page), { timeout: 20_000 }).toBe('open');
}

test.describe('phone connection state at 360 px', () => {
  test.use({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });

  test('shows the state and reconnects from the topbar', async ({ page, context }) => {
    await assertConnectionControl(page, context);
  });
});

test.describe('phone connection state at 430 px', () => {
  test.use({ viewport: { width: 430, height: 932 }, hasTouch: true, isMobile: true });

  test('shows the state and reconnects from the topbar', async ({ page, context }) => {
    await assertConnectionControl(page, context);
  });
});
