import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { MOCK_WROTE_TEXT } from './mock-openai';

const BROKEN_FILE = 'broken.ts';
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/**
 * Puts the repo's own compiler into the temp project the way a real checkout has it:
 * `node_modules/.bin/tsc` is the first place the diagnostics fallback looks. The
 * wrapper execs the real TypeScript, so the run is a real `tsc --noEmit`, not a shim.
 * Both the wrapper and the tsconfig are committed so a thread worktree inherits them
 * and the working tree stays clean apart from the file under test.
 */
function installProjectCompiler(projectPath: string): void {
  const binDir = join(projectPath, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const repoBin = join(repoRoot, 'node_modules', '.bin', 'tsc.cmd');
    writeFileSync(join(binDir, 'tsc.cmd'), `@echo off\r\n"${repoBin}" %*\r\n`);
  } else {
    const repoBin = join(repoRoot, 'node_modules', '.bin', 'tsc');
    const wrapper = join(binDir, 'tsc');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${repoBin}" "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
  writeFileSync(
    join(projectPath, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
        },
        include: ['*.ts', 'src'],
      },
      null,
      2,
    ) + '\n',
  );
  execFileSync('git', ['add', '-A'], { cwd: projectPath, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fixture compiler'], {
    cwd: projectPath,
    stdio: 'ignore',
  });
}

/**
 * The whole diagnostics path with a real compiler: the mock asks the harness `write`
 * tool for a file with a type error, the tsc fallback reports TS2322, the coalesced
 * summary reaches the UI, and the second turn that fixes the file clears both
 * surfaces. Nothing here injects store state.
 */
test('shows tsc diagnostics in Activity and the Changes badge, then clears them', async ({
  session,
  workspace,
  mock,
  rpc,
}) => {
  const { page } = session;
  installProjectCompiler(workspace.projectPath);

  await addProjectThroughUi(session, workspace);
  await addMockProvider(page, mock);
  await seedDefaultModel(rpc);
  await createThreadThroughSidebar(page);
  await setPermissionMode(page, 'Full auto');

  await openDock(page, 'activity');
  await sendMessage(page, 'diagnostics-write');
  await expectAssistantText(page, MOCK_WROTE_TEXT);

  // The Problems section lists the file with the tsc source and one error.
  const problems = page.getByTestId('activity-problems');
  await expect(problems).toBeVisible();
  const row = problems.locator('div[title]').filter({ hasText: BROKEN_FILE });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('1E');
  await expect(row).toContainText('tsc');
  await expect(row).not.toContainText('typescript');

  // The same count is in the file header badge of the Changes panel.
  await openDock(page, 'diff');
  const panel = page.getByTestId('diff-panel');
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Refresh diff' }).click();
  const file = panel.getByTestId('diff-file').filter({ hasText: BROKEN_FILE });
  await expect(file).toBeVisible();
  await file.click();
  const badge = page.getByTestId('diff-diagnostics-badge');
  await expect(badge).toBeVisible();
  await expect(badge).toContainText('1E');

  await page.screenshot({ path: '.local/proof/lsp-ui-diagnostics.png' });

  // The fix turn must clear both surfaces; a stale summary fails here.
  await openDock(page, 'activity');
  await sendMessage(page, 'diagnostics-fix');
  await expectAssistantText(page, MOCK_WROTE_TEXT);
  await expect(page.getByTestId('activity-problems')).toHaveCount(0);

  await openDock(page, 'diff');
  await expect(page.getByTestId('diff-diagnostics-badge')).toHaveCount(0);
});
