import { expect, test } from './fixtures';
import { openSettingsSection } from './helpers';

const PROVIDER_LABEL = { brave: 'Brave Search', exa: 'Exa' } as const;

/**
 * The provider select is bound to the settings draft, and picking a value saves it
 * immediately. The draft has to follow the click too, or the control snaps back to the
 * stored provider after the save and only shows the new one after a remount.
 */
test('keeps the search provider the select just saved', async ({ session, rpc }) => {
  const { page } = session;

  await openSettingsSection(page, 'Web search');

  const select = page.getByRole('combobox', { name: 'Search provider' });
  await expect(select).toBeVisible();

  // The temp home is not the only settings location on every platform, so pick the
  // provider the section is not already showing instead of assuming the default.
  const before = (await select.innerText()).trim();
  const target = before === PROVIDER_LABEL.exa ? 'brave' : 'exa';

  await select.click();
  await page.getByRole('option', { name: PROVIDER_LABEL[target] }).click();

  // The save disables the select, so this waits for the settings.set round-trip.
  await expect(select).toBeEnabled();
  await expect(select).toHaveText(PROVIDER_LABEL[target]);

  const stored = (await rpc.request('settings.get', {})) as { searchProvider: string };
  expect(stored.searchProvider).toBe(target);

  // A remount reads the stored value, which must match what the control showed.
  await page.reload();
  await expect(page.getByTestId('search-section')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Search provider' })).toHaveText(
    PROVIDER_LABEL[target],
  );
});
