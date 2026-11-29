import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

/**
 * Phone surface proof: a paired phone only sees controls the remote allowlist permits.
 * The server refuses the rest correctly, so this test is about the UI never offering a
 * control that would end in a permission error. It reads the same state file the mobile
 * suite's webServer writes and uses the pre-seeded session, so it does not spend a
 * pairing claim.
 */
const STATE_PATH = join(tmpdir(), 'tuffcode-mobile-e2e.json');

interface PhoneState {
  token: string;
  port: number;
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
    token: text('token'),
    port: Number(value['port']),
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

/** A permission error reaches the user as a sonner error toast. */
function errorToasts(page: Page) {
  return page.locator('[data-sonner-toast][data-type="error"]');
}

test.describe('phone surface', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('offers only controls the remote allowlist permits', async ({ page }) => {
    await openPhone(page);

    // providers.models is denied, so the model picker is not on screen.
    await expect(page.getByTestId('model-picker-trigger')).toHaveCount(0);

    await page.getByTestId('phone-dock-menu').click();
    await expect(page.getByTestId('phone-dock-activity')).toBeVisible();
    // Terminal, files and brain call denied methods, so the menu must not list them.
    for (const denied of ['terminal', 'files', 'brain']) {
      await expect(page.getByTestId('phone-dock-' + denied)).toHaveCount(0);
    }

    // Tap every remaining panel control. Activity is always offered; diff needs a
    // worktree, browser needs the capability and council needs a council thread.
    await page.keyboard.press('Escape');
    for (const tab of ['activity', 'diff', 'browser', 'council']) {
      await page.getByTestId('phone-dock-menu').click();
      const item = page.getByTestId('phone-dock-' + tab);
      if ((await item.count()) === 0) {
        await page.keyboard.press('Escape');
        continue;
      }
      await item.click();
      await expect(page.getByTestId('inspector')).toBeVisible();
      await expect(errorToasts(page), 'opening ' + tab + ' must not be refused').toHaveCount(0);
    }

    // Writes the allowlist denies must not be on screen at all.
    await expect(page.getByTestId('diff-save-checkpoint')).toHaveCount(0);
    await expect(page.getByText('Delete thread')).toHaveCount(0);
    await expect(page.getByText('Start council')).toHaveCount(0);
    for (const label of ['Commit', 'Push', 'Open PR']) {
      await expect(page.getByRole('button', { name: label, exact: true })).toHaveCount(0);
    }
    await expect(errorToasts(page)).toHaveCount(0);
  });
});
