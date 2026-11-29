import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './fixtures';
import {
  addMockProvider,
  addProjectThroughUi,
  createThreadThroughSidebar,
  expectAssistantText,
  openDock,
  seedDefaultModel,
  sendMessage,
  setPermissionMode,
} from './helpers';

let xdgRoot = '';
let savedDataHome: string | undefined;
let savedConfigHome: string | undefined;

test.beforeAll(() => {
  xdgRoot = mkdtempSync(join(tmpdir(), 'tuffcode-browser-interaction-xdg-'));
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

test('asks before a submit click and refuses while the user owns the page', async ({
  session,
  workspace,
  mock,
  rpc,
}) => {
  test.setTimeout(300_000);
  const { page, app } = session;
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      '<!doctype html><html><head><title>Form</title></head><body><form id="f"><button type="submit">Send</button><input type="password" aria-label="Password"></form><a href="#">More</a><script>document.getElementById("f").addEventListener("submit", function (event) { event.preventDefault(); window.__submitted = true; });</script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  process.env['TUFFCODE_E2E_FORM_URL'] = `http://127.0.0.1:${port}/form`;
  mkdirSync('.local/proof', { recursive: true });
  try {
    await addProjectThroughUi(session, workspace);
    await addMockProvider(page, mock);
    await seedDefaultModel(rpc);
    await createThreadThroughSidebar(page);
    await setPermissionMode(page, 'Full auto');
    await openDock(page, 'browser');

    // Turn 1: the mock navigates the page and takes a snapshot, filling the ref map.
    await sendMessage(page, 'browser-form-prepare');
    await expectAssistantText(page, 'Prepared.');

    // Turn 2: click the submit button; it must ask even in full auto.
    await sendMessage(page, 'browser-form-submit');
    const approval = page.getByTestId('approval-card').last();
    await expect(approval).toBeVisible({ timeout: 30_000 });
    await expect(approval).toContainText('browser');
    await page.screenshot({ path: '.local/proof/browser-interaction.png' });

    const submitted = async (): Promise<boolean | null> =>
      app.evaluate(async ({ webContents }) => {
        const page = webContents
          .getAllWebContents()
          .find((contents) => contents.getURL().includes('/form'));
        if (page === undefined) return null;
        return (await page.executeJavaScript('window.__submitted === true')) as boolean;
      });

    await page.getByTestId('approval-deny').last().click();
    await expectAssistantText(page, 'Submitted.');
    expect(await submitted()).toBe(false);

    // Allow it and the form submits.
    await sendMessage(page, 'browser-form-allow');
    const allowCard = page.getByTestId('approval-card').last();
    await expect(allowCard).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('approval-allow').last().click();
    await expectAssistantText(page, 'Submitted again.');
    expect(await submitted()).toBe(true);

    // A password field asks too.
    await sendMessage(page, 'browser-form-password');
    await expect(page.getByTestId('approval-card').last()).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('approval-deny').last().click();
    await expectAssistantText(page, 'Typed.');

    // A safe scroll in full auto runs without a new approval card.
    const cardsBefore = await page.getByTestId('approval-card').count();
    await sendMessage(page, 'browser-form-scroll');
    await expectAssistantText(page, 'Scrolled.');
    await expect(page.getByTestId('approval-card')).toHaveCount(cardsBefore);
  } finally {
    delete process.env['TUFFCODE_E2E_FORM_URL'];
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
