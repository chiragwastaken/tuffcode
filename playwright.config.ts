import { execFileSync } from 'node:child_process';
import { defineConfig, devices } from '@playwright/test';

/**
 * Electron E2E: one worker because every test owns a real app instance, a temp
 * home/userData, and a local mock provider. The suite never reaches the network.
 * Each workspace is deleted on teardown, and TUFFCODE_USER_DATA gives every run its
 * own Electron single-instance lock, so two suites can run concurrently in separate
 * worktrees without either app instance quitting.
 *
 * The mobile projects drive a served browser build instead: the mobile server serves
 * `apps/web/dist` on `remote.port` (4310 by default) and a phone opens
 * `http://<bindHost>:4310`. TUFFCODE_MOBILE_URL overrides that address for a LAN or
 * Tailscale run.
 */
/** A free port, so two runs and a running desktop never collide on 4310. */
function freePort(): number {
  const script =
    'const s=require("node:net").createServer();' +
    's.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})';
  return Number(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }).trim());
}

const mobilePort = Number(process.env['TUFFCODE_MOBILE_PORT'] ?? freePort());
const mobileBaseUrl = process.env['TUFFCODE_MOBILE_URL'] ?? 'http://127.0.0.1:' + mobilePort;

/**
 * A run that names only a served-browser spec (mobile.spec.ts or android.spec.ts)
 * drives the web server, so it must not pay for the Electron build in global setup.
 * Every other invocation (the full suite, a single Electron spec, a --project filter)
 * still builds first, because those tests launch the packaged app.
 */
const specArguments = process.argv.slice(2).filter((argument) => argument.endsWith('.spec.ts'));
const servedBrowserRun =
  specArguments.length > 0 &&
  specArguments.every(
    (argument) => argument.includes('mobile.spec') || argument.includes('android.spec'),
  );

export default defineConfig({
  testDir: './e2e',
  ...(servedBrowserRun ? {} : { globalSetup: './e2e/global-setup.ts' }),
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  retries: 0,
  timeout: 120_000,
  // Every test drives a real Electron app on a shared machine, so a hover transition
  // or a pane remount can miss a 15s window while another build saturates the CPU.
  // The budget is global on purpose: no per-assertion weakening and no retries.
  expect: { timeout: 30_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: {
    command: 'node scripts/mobile-test-server.mjs',
    // A LAN or Tailscale run binds that address, so the readiness probe follows it.
    url: mobileBaseUrl + '/health',
    env: { ...process.env, TUFFCODE_MOBILE_PORT: String(mobilePort) },
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    {
      name: 'electron',
      testIgnore: /(mobile|android)\.spec\.ts$/,
    },
    {
      name: 'pixel-7',
      testMatch: /mobile\.spec\.ts$/,
      use: { ...devices['Pixel 7'], baseURL: mobileBaseUrl },
    },
    // The mandated Android range is 360 px to 430 px wide. Both ends run Chromium with
    // touch and a mobile viewport so the phone shell is proven across that span.
    {
      name: 'mobile-360',
      testMatch: /mobile\.spec\.ts$/,
      use: {
        browserName: 'chromium',
        viewport: { width: 360, height: 640 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 2,
        baseURL: mobileBaseUrl,
      },
    },
    {
      name: 'mobile-430',
      testMatch: /mobile\.spec\.ts$/,
      use: {
        browserName: 'chromium',
        viewport: { width: 430, height: 932 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 2,
        baseURL: mobileBaseUrl,
      },
    },
    {
      name: 'iphone-13',
      testMatch: /mobile\.spec\.ts$/,
      use: { ...devices['iPhone 13'], baseURL: mobileBaseUrl },
    },
    {
      // A real phone over adb. It skips with scripts/mobile-adb.mjs's message when no
      // device is attached, and never touches a local browser fixture.
      name: 'android',
      testMatch: /android\.spec\.ts$/,
    },
  ],
});
