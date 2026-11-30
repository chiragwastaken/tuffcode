import { spawn, type ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { killProcessTree, processTreeSpawnOptions, terminateProcessTree } from '@tuffcode/shared';

const isWindows = process.platform === 'win32';

// Reaping happens on the platform clock in another process, so fake timers cannot drive
// it; poll the real pid instead of guessing a fixed sleep.
// The shared package targets ES2023, so Promise.withResolvers is not in its lib.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Resolves once the pid is gone; a zombie is reaped by init quickly, so this polls. */
async function expectGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(`process ${String(pid)} is still alive`);
    await delay(25);
  }
}

function shellPid(command: string): { child: ChildProcess; pid: Promise<number> } {
  const child = spawn('/bin/sh', ['-c', command], {
    ...processTreeSpawnOptions(),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const pid = new Promise<number>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      const value = Number.parseInt(chunk.toString().trim(), 10);
      if (Number.isInteger(value)) resolve(value);
    });
    child.once('error', reject);
  });
  return { child, pid };
}

describe('processTreeSpawnOptions', () => {
  it('detaches on posix so the child leads its own process group', () => {
    expect(processTreeSpawnOptions('linux')).toEqual({ detached: true });
    expect(processTreeSpawnOptions('darwin')).toEqual({ detached: true });
  });

  it('leaves win32 to taskkill', () => {
    expect(processTreeSpawnOptions('win32')).toEqual({ detached: false });
  });
});

describe('killProcessTree', () => {
  it('signals the process group and then the child on posix', () => {
    const kill = vi.fn();
    const groupKill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      killProcessTree({ pid: 4321, kill }, 'linux');
      expect(groupKill).toHaveBeenCalledWith(-4321, 'SIGKILL');
    } finally {
      groupKill.mockRestore();
    }
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('tolerates ESRCH from a group that already exited', () => {
    const kill = vi.fn();
    const groupKill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    try {
      expect(() => killProcessTree({ pid: 4321, kill }, 'linux')).not.toThrow();
    } finally {
      groupKill.mockRestore();
    }
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('signals the child directly when there is no pid', () => {
    const kill = vi.fn();
    killProcessTree({ kill }, 'linux');
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('accepts a bare pid for a process owned elsewhere', () => {
    const groupKill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      killProcessTree(4321, 'linux');
      expect(groupKill).toHaveBeenCalledWith(-4321, 'SIGKILL');
    } finally {
      groupKill.mockRestore();
    }
  });

  it.runIf(!isWindows)('kills a shell and its background grandchild through the group', async () => {
    const { child, pid } = shellPid('sleep 300 & echo $!; wait');
    const grandchild = await pid;
    try {
      killProcessTree(child);
      await expectGone(grandchild);
    } finally {
      killProcessTree(child);
    }
  });
});

describe('terminateProcessTree', () => {
  it('sends SIGTERM to the group and the child on posix', () => {
    const kill = vi.fn();
    const groupKill = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      terminateProcessTree({ pid: 4321, kill }, 'linux');
      expect(groupKill).toHaveBeenCalledWith(-4321, 'SIGTERM');
    } finally {
      groupKill.mockRestore();
    }
    expect(kill).toHaveBeenCalledWith('SIGTERM');
  });
});
