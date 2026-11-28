import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killProcessTree } from '@tuffcode/shared';
import { describe, expect, it } from 'vitest';
import { startAcpProcess, windowsShellInvocation } from './process.js';

const isWindows = process.platform === 'win32';

// Grandchildren are reaped by the OS on the platform clock, so these tests poll the real
// pid; fake timers cannot drive another process.
// The adapters package targets ES2023, so Promise.withResolvers is not in its lib.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function readPid(path: string): Promise<number> {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
      if (Number.isInteger(pid)) return pid;
    } catch {
      // The shell has not written the pid yet.
    }
    if (Date.now() >= deadline) throw new Error(`no pid written to ${path}`);
    await delay(25);
  }
}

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

describe('windowsShellInvocation', () => {
  it('runs npm .cmd shims through cmd /d /s /c', () => {
    expect(
      windowsShellInvocation('C:/Users/Hp/AppData/Roaming/npm/opencode.cmd', ['acp'], 'cmd.exe'),
    ).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', 'C:/Users/Hp/AppData/Roaming/npm/opencode.cmd acp'],
    });
  });

  it('quotes paths and arguments that contain spaces or metacharacters', () => {
    expect(
      windowsShellInvocation(
        'C:/Program Files/agy/agy.cmd',
        ['acp', '--name=a b', 'plain', 'a&b'],
        'cmd.exe',
      ),
    ).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', '"C:/Program Files/agy/agy.cmd" acp "--name=a b" plain "a&b"'],
    });
  });
});

describe('terminate', () => {
  it.runIf(!isWindows)('kills the agent and its background grandchild', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tuffcode-acp-'));
    const pidFile = join(dir, 'pid');
    const agent = startAcpProcess({
      command: '/bin/sh',
      args: ['-c', `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; sleep 300`],
      cwd: dir,
      env: {},
    });
    try {
      const grandchild = await readPid(pidFile);
      await agent.terminate();
      await expectGone(grandchild);
    } finally {
      killProcessTree(agent.child);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(!isWindows)(
    'kills a grandchild when the agent traps SIGTERM and exits normally',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'tuffcode-acp-'));
      const pidFile = join(dir, 'pid');
      // The agent exits 0 on SIGTERM while its grandchild ignores SIGTERM, so the group
      // SIGKILL escalation must not depend on the child still being alive. The inner
      // shell writes its pid only after installing the ignore, so the TERM cannot race it.
      const script =
        `trap 'exit 0' TERM; ` +
        `sh -c 'trap "" TERM; echo $$ > ${JSON.stringify(pidFile)}; exec sleep 300' & ` +
        `wait`;
      const agent = startAcpProcess({
        command: '/bin/sh',
        args: ['-c', script],
        cwd: dir,
        env: {},
      });
      try {
        const grandchild = await readPid(pidFile);
        expect(() => process.kill(grandchild, 0)).not.toThrow();
        await agent.terminate();
        expect(agent.child.exitCode).toBe(0);
        await expectGone(grandchild);
      } finally {
        killProcessTree(agent.child);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
