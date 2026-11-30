import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResolveCommand, type CommandProbe } from './resolveCommand.js';

const roots: string[] = [];

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'tuffcode-resolve-'));
  roots.push(root);
  return root;
}

function touch(root: string, name: string): void {
  writeFileSync(join(root, name), '');
}

function listing(...lines: string[]): CommandProbe {
  return async () => lines.map((line) => `${line}\r\n`).join('');
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('createResolveCommand on win32', () => {
  it('prefers a listed .cmd over the extensionless npm shim that where lists first', async () => {
    const root = tempDir();
    touch(root, 'codex.cmd');
    const resolve = createResolveCommand({
      platform: 'win32',
      probe: listing(join(root, 'codex'), join(root, 'codex.cmd')),
    });

    await expect(resolve('codex')).resolves.toBe(join(root, 'codex.cmd'));
  });

  it('derives .cmd from an extensionless shim that exists beside it', async () => {
    const root = tempDir();
    touch(root, 'codex.cmd');
    const resolve = createResolveCommand({
      platform: 'win32',
      probe: listing(join(root, 'codex')),
    });

    await expect(resolve('codex')).resolves.toBe(join(root, 'codex.cmd'));
  });

  it('returns null when only an extensionless shim is listed and nothing beside it spawns', async () => {
    const root = tempDir();
    const resolve = createResolveCommand({
      platform: 'win32',
      probe: listing(join(root, 'codex')),
    });

    await expect(resolve('codex')).resolves.toBeNull();
  });

  it('prefers an .exe over a .cmd when both are listed', async () => {
    const root = tempDir();
    touch(root, 'codex.cmd');
    touch(root, 'codex.exe');
    const resolve = createResolveCommand({
      platform: 'win32',
      probe: listing(join(root, 'codex.cmd'), join(root, 'codex.exe')),
    });

    await expect(resolve('codex')).resolves.toBe(join(root, 'codex.exe'));
  });

  it('ignores a listed extension that PATHEXT does not spawn', async () => {
    const root = tempDir();
    const resolve = createResolveCommand({
      platform: 'win32',
      probe: listing(join(root, 'codex.ps1')),
    });

    await expect(resolve('codex')).resolves.toBeNull();
  });
});

describe('createResolveCommand on posix', () => {
  it('keeps which order and asks which, not where', async () => {
    const probe = vi.fn(async () => '/usr/local/bin/codex\n/usr/bin/codex\n');
    const resolve = createResolveCommand({ platform: 'linux', probe });

    await expect(resolve('codex')).resolves.toBe('/usr/local/bin/codex');
    expect(probe).toHaveBeenCalledWith('which', ['codex']);
  });

  it('caches a miss so the probe runs once per name', async () => {
    const probe = vi.fn(async () => '');
    const resolve = createResolveCommand({ platform: 'linux', probe, pathEnv: '' });

    await expect(resolve('missing')).resolves.toBeNull();
    await expect(resolve('missing')).resolves.toBeNull();
    // A posix miss costs `which` then `sh`; the cached null stops a second round.
    expect(probe).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledWith('which', ['missing']);
    expect(probe).toHaveBeenCalledWith('sh', ['-c', 'command -v "$1"', 'sh', 'missing']);
  });
});
