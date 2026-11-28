import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultGit } from '../plugins/install.js';
import { GitError, runGit } from './runGit.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tuffcode-git-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    if (descriptor !== undefined) Object.defineProperty(process, 'platform', descriptor);
  }
}

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => null,
    (error: unknown) => error,
  );
}

describe('git argv', () => {
  it('adds core.longpaths to runGit only on win32', async () => {
    const cwd = tempDir();
    const win32Args = ['-c', 'core.longpaths=true', 'status'];

    const native = await failureOf(() => runGit(['status'], cwd));
    expect(native).toBeInstanceOf(GitError);
    expect(native).toMatchObject({ args: process.platform === 'win32' ? win32Args : ['status'] });

    const flipped = await withPlatform(process.platform === 'win32' ? 'linux' : 'win32', () =>
      failureOf(() => runGit(['status'], cwd)),
    );
    expect(flipped).toBeInstanceOf(GitError);
    expect(flipped).toMatchObject({ args: process.platform === 'win32' ? ['status'] : win32Args });
  });

  it('adds core.longpaths to the plugin git runner only on win32', async () => {
    const cwd = tempDir();
    const win32Cmd = 'git -c core.longpaths=true status';

    const native = await failureOf(() => defaultGit()(['status'], cwd));
    expect(native).toMatchObject({ cmd: process.platform === 'win32' ? win32Cmd : 'git status' });

    const flipped = await withPlatform(process.platform === 'win32' ? 'linux' : 'win32', () =>
      failureOf(() => defaultGit()(['status'], cwd)),
    );
    expect(flipped).toMatchObject({ cmd: process.platform === 'win32' ? 'git status' : win32Cmd });
  });
});
