import { _android, expect, test, type AndroidDevice, type BrowserContext } from '@playwright/test';
import {
  MIN_CHROME_MAJOR,
  addReverse,
  androidProjectDecision,
  detectDevice,
  removeReverse,
} from '../scripts/mobile-adb.mjs';
import { createCode, desktop, state } from './mobile-state';

/**
 * Real-device proof. The phone's Chrome is driven through Playwright's Android
 * connection, which talks to the adb server; the app itself is reached over an
 * `adb reverse` tunnel so the phone's loopback hits the same test server the other
 * mobile projects use. Detection and the reverse command come from
 * scripts/mobile-adb.mjs, so this project refuses with the CLI's own message.
 *
 * No secret is needed: the temporary test server writes its bearer token to the state
 * file, exactly as the emulated mobile project reads it. No APK is installed. The only
 * device state touched is the temporary `chrome-command-line` file Playwright writes
 * and removes, and the only desktop change is the one the pairing flow makes.
 */
const serial = process.env['TUFFCODE_ANDROID_SERIAL'];
const detection = detectDevice(serial === undefined ? {} : { serial });
const decision = androidProjectDecision(detection);

if (!decision.skip && !detection.ok) {
  // A phone is attached but the harness cannot use it. That is a failure, not a skip.
  throw new Error(detection.message);
}

if (decision.skip) {
  // The list reporter prints skipped tests without their reason, so the reason is
  // printed once here and attached to the test as a skip annotation as well.
  process.stdout.write('[android] skipped: ' + decision.reason + '\n');
}

test.describe('android device over adb', () => {
  test.skip(decision.skip, decision.reason);
  test.describe.configure({ mode: 'serial' });

  test('pairs a real phone and proves the six pairing assertions', async () => {
    test.setTimeout(300_000);
    const device = detection.device;
    if (device === null) throw new Error(detection.message);
    const chrome = detection.chrome;
    if (chrome === null || !chrome.present) {
      throw new Error(
        'The attached device has no com.android.chrome package, so its Chrome cannot open the pairing link.',
      );
    }
    const chromeMajor = Number((chrome.version ?? '').split('.')[0]);
    if (Number.isFinite(chromeMajor) && chromeMajor > 0 && chromeMajor < MIN_CHROME_MAJOR) {
      throw new Error(
        'Chrome ' +
          String(chrome.version) +
          ' is older than ' +
          String(MIN_CHROME_MAJOR) +
          ', which Playwright Android needs.',
      );
    }

    const port = state().remotePort;
    const phoneBase = 'http://127.0.0.1:' + port;
    addReverse(device.serial, port);
    let android: AndroidDevice | undefined;
    let context: BrowserContext | undefined;
    try {
      const attached = await _android.devices();
      android = attached.find((candidate) => candidate.serial() === device.serial);
      if (android === undefined) {
        throw new Error(
          'Playwright saw ' + String(attached.length) + ' adb device(s) but not ' + device.serial,
        );
      }
      context = await android.launchBrowser({ baseURL: phoneBase });
      const page = context.pages()[0] ?? (await context.newPage());
      const input = page.getByTestId('composer-input');

      await test.step('assertion 1: the pairing link opens in the phone Chrome', async () => {
        const code = await createCode();
        await page.goto(phoneBase + '/pair?code=' + code, { waitUntil: 'domcontentloaded' });
        // Claiming the code replaces /pair with / so the router never sees the route.
        await expect(page).toHaveURL(phoneBase + '/', { timeout: 30_000 });
      });

      await test.step('assertion 2: the code was claimed and the phone holds a session', async () => {
        await expect
          .poll(
            async () => {
              const response = await fetch(desktop('/remote/sessions'), {
                headers: { authorization: 'Bearer ' + state().token },
              });
              if (response.status !== 200) return -1;
              const body = (await response.json()) as {
                sessions: { deviceName: string; connected: boolean }[];
              };
              return body.sessions.filter(
                (session) => session.connected && session.deviceName.startsWith('Phone browser ('),
              ).length;
            },
            { timeout: 30_000 },
          )
          .toBe(1);
      });

      await test.step('assertion 3: the workspace loads', async () => {
        const showSidebar = page.getByRole('button', { name: 'Show sidebar' });
        if (await showSidebar.isVisible()) await showSidebar.click();
        await expect(
          page.getByTestId('thread-row').filter({ hasText: 'Remote chat' }).first(),
        ).toBeVisible({ timeout: 30_000 });
        await page.goto(
          phoneBase + '/project/' + state().projectId + '/thread/' + state().threadId,
          { waitUntil: 'domcontentloaded' },
        );
        await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'open', {
          timeout: 30_000,
        });
        await expect(input).toBeEnabled({ timeout: 30_000 });
      });

      await test.step('assertion 4: a prompt is sent and the reply streams', async () => {
        await input.fill('SLOW please count');
        await expect(input).toHaveValue('SLOW please count', { timeout: 5_000 });
        await page.getByTestId('composer-send').click();
        const reply = page.getByTestId('assistant-message').last();
        await expect(reply).toContainText('Counting:', { timeout: 60_000 });
        await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible({
          timeout: 20_000,
        });
        const before = (await reply.innerText()).length;
        // The mock sends 40 chunks 120 ms apart, so this window must contain new text
        // while the turn is still running. It asserts growth, not a fixed length.
        await page.waitForTimeout(500);
        const after = (await reply.innerText()).length;
        expect(after, 'the reply text must grow while the turn is streaming').toBeGreaterThan(
          before,
        );
        await expect(page.getByTestId('composer-send')).toBeVisible({ timeout: 60_000 });
      });

      await test.step('assertion 5: a permission card is approved', async () => {
        await input.fill('run-bash now');
        await page.getByTestId('composer-send').click();
        const card = page.getByTestId('approval-card');
        await expect(card).toBeVisible({ timeout: 60_000 });
        await page.getByTestId('approval-allow').click();
        await expect(card).toContainText('Allowed', { timeout: 30_000 });
        await expect(
          page
            .getByTestId('assistant-message')
            .filter({ hasText: 'The command ran successfully.' })
            .last(),
        ).toBeVisible({ timeout: 60_000 });
      });

      await test.step('assertion 6: Stop ends the running turn', async () => {
        await input.fill('SLOW please count');
        await page.getByTestId('composer-send').click();
        const stop = page.getByRole('button', { name: 'Stop' });
        await expect(stop).toBeVisible({ timeout: 30_000 });
        await stop.click();
        await expect(page.getByTestId('composer-send')).toBeVisible({ timeout: 30_000 });
        await expect(stop).toBeHidden({ timeout: 30_000 });
      });
    } finally {
      await context?.close().catch(() => {});
      await android?.close().catch(() => {});
      removeReverse(device.serial, port);
    }
  });
});
