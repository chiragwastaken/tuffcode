import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerEvent } from '@tuffcode/contracts';
import { killProcessTree } from '@tuffcode/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEventBus, type EventBus } from '../events.js';
import { commandExists } from '../pty/shell.js';
import { createTestContext, type TestContext } from '../test-support.js';
import {
  createProviderLogins,
  type KillLoginTree,
  type LoginPty,
  type ProviderLogins,
  type SpawnLoginPty,
} from './login.js';

class FakePty implements LoginPty {
  readonly pid = 4242;
  killed = false;
  readonly dataListeners: ((data: string) => void)[] = [];
  readonly exitListeners: ((exitCode: number) => void)[] = [];

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
  }

  onExit(listener: (exitCode: number) => void): void {
    this.exitListeners.push(listener);
  }

  kill(): void {
    this.killed = true;
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }

  exit(exitCode: number): void {
    for (const listener of this.exitListeners) listener(exitCode);
  }
}

const hasCmd = process.platform === 'win32' && commandExists('cmd.exe');

// The pty group is reaped by the OS on the platform clock, so the cancel test polls the
// real pid; fake timers cannot drive another process.
function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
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

interface Spawned {
  file: string;
  args: string[] | string;
  env: Record<string, string>;
  pty: FakePty;
}

describe('provider login', () => {
  let ctx: TestContext;
  let bus: EventBus;
  let events: ServerEvent[];
  let spawned: Spawned[];
  let killed: number[];
  let logins: ProviderLogins;
  let previousToken: string | undefined;

  beforeEach(() => {
    ctx = createTestContext();
    bus = createEventBus();
    events = [];
    bus.subscribe((event) => events.push(event));
    spawned = [];
    killed = [];
    const spawnPty: SpawnLoginPty = (file, args, env) => {
      const pty = new FakePty();
      spawned.push({ file, args, env, pty });
      return pty;
    };
    const killTree: KillLoginTree = async (pid) => {
      killed.push(pid);
    };
    logins = createProviderLogins({
      repos: ctx.repos,
      bus,
      resolveCommand: async (name) => (name === 'claude' ? 'C:/tools/claude.exe' : null),
      spawnPty,
      killTree,
    });
    previousToken = process.env.TUFFCODE_TOKEN;
    process.env.TUFFCODE_TOKEN = 'server-token-must-not-leak';
  });

  afterEach(() => {
    if (previousToken === undefined) delete process.env.TUFFCODE_TOKEN;
    else process.env.TUFFCODE_TOKEN = previousToken;
    ctx.dispose();
  });

  it('streams CLI output and reports a successful exit', async () => {
    ctx.repos.providers.upsert({ id: 'prv_claude', kind: 'claude', label: 'Claude', config: {} });

    const { loginId } = await logins.start('prv_claude');
    expect(loginId).toMatch(/^login_[0-9a-f]{16}$/);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.file).toBe('C:/tools/claude.exe');
    expect(spawned[0]?.args).toEqual(['auth', 'login']);
    expect(spawned[0]?.env['TUFFCODE_TOKEN']).toBeUndefined();
    expect(spawned[0]?.env['TERM']).toBe('xterm-256color');

    spawned[0]?.pty.emitData('Visit https://claude.ai/oauth to sign in');
    expect(events).toEqual([
      {
        kind: 'event',
        type: 'provider.login.output',
        payload: {
          loginId,
          providerId: 'prv_claude',
          chunk: 'Visit https://claude.ai/oauth to sign in',
        },
      },
    ]);

    spawned[0]?.pty.exit(0);
    expect(events.at(-1)).toEqual({
      kind: 'event',
      type: 'provider.login.done',
      payload: { loginId, providerId: 'prv_claude', ok: true, detail: 'signed in' },
    });
    expect(killed).toEqual([]);
  });

  it('reports a failing exit without inventing success', async () => {
    ctx.repos.providers.upsert({ id: 'prv_claude', kind: 'claude', label: 'Claude', config: {} });
    const { loginId } = await logins.start('prv_claude');

    spawned[0]?.pty.exit(2);
    expect(events.at(-1)).toEqual({
      kind: 'event',
      type: 'provider.login.done',
      payload: { loginId, providerId: 'prv_claude', ok: false, detail: 'login exited with code 2' },
    });
  });

  it('cancels by killing the process tree and reports a cancelled exit', async () => {
    ctx.repos.providers.upsert({ id: 'prv_claude', kind: 'claude', label: 'Claude', config: {} });
    const { loginId } = await logins.start('prv_claude');

    await logins.cancel(loginId);
    expect(killed).toEqual([4242]);
    expect(spawned[0]?.pty.killed).toBe(true);

    spawned[0]?.pty.exit(1);
    expect(events.at(-1)).toEqual({
      kind: 'event',
      type: 'provider.login.done',
      payload: { loginId, providerId: 'prv_claude', ok: false, detail: 'cancelled' },
    });

    await expect(logins.cancel(loginId)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('runs the codex login flow and honours a configured command', async () => {
    ctx.repos.providers.upsert({
      id: 'prv_codex',
      kind: 'codex',
      label: 'Codex',
      config: { command: ['codex-work', '--profile', 'work'] },
    });
    const resolving = createProviderLogins({
      repos: ctx.repos,
      bus,
      resolveCommand: async (name) => (name === 'codex-work' ? 'C:/tools/codex.exe' : null),
      spawnPty: (file, args, env) => {
        const pty = new FakePty();
        spawned.push({ file, args, env, pty });
        return pty;
      },
      killTree: async () => undefined,
    });

    await resolving.start('prv_codex');
    expect(spawned[0]?.file).toBe('C:/tools/codex.exe');
    expect(spawned[0]?.args).toEqual(['login']);
  });

  it('rejects kinds without a login flow and unknown providers', async () => {
    ctx.repos.providers.upsert({ id: 'prv_acp', kind: 'acp', label: 'ACP', config: {} });
    ctx.repos.providers.upsert({
      id: 'prv_api',
      kind: 'openai-compatible',
      label: 'API',
      config: { baseUrl: 'https://api.example.com' },
    });
    ctx.repos.providers.upsert({
      id: 'prv_anthropic',
      kind: 'anthropic',
      label: 'Anthropic',
      config: { baseUrl: 'https://api.anthropic.com' },
    });

    await expect(logins.start('prv_acp')).rejects.toMatchObject({ code: 'bad-request' });
    await expect(logins.start('prv_api')).rejects.toMatchObject({ code: 'bad-request' });
    await expect(logins.start('prv_anthropic')).rejects.toMatchObject({ code: 'bad-request' });
    await expect(logins.start('prv_missing')).rejects.toMatchObject({ code: 'not-found' });
    expect(spawned).toEqual([]);
  });

  it.skipIf(!hasCmd)('streams a real batch shim through ComSpec', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tuffcode-login-'));
    const shim = join(dir, 'fake claude.cmd');
    writeFileSync(shim, '@echo off\r\necho Visit https://example.com/device\r\nexit /b 0\r\n');
    const real = createProviderLogins({
      repos: ctx.repos,
      bus,
      resolveCommand: async () => null,
    });
    try {
      ctx.repos.providers.upsert({
        id: 'prv_real',
        kind: 'claude',
        label: 'Claude',
        config: { pathToClaudeCodeExecutable: shim },
      });
      const { loginId } = await real.start('prv_real');
      await vi.waitFor(
        () => {
          expect(events.some((event) => event.type === 'provider.login.done')).toBe(true);
        },
        { timeout: 20_000, interval: 50 },
      );
      const output = events
        .flatMap((event) => (event.type === 'provider.login.output' ? [event.payload.chunk] : []))
        .join('');
      expect(output).toContain('Visit https://example.com/device');
      expect(events.at(-1)).toEqual({
        kind: 'event',
        type: 'provider.login.done',
        payload: { loginId, providerId: 'prv_real', ok: true, detail: 'signed in' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')(
    'cancel kills the pty process group by default',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'tuffcode-login-'));
      const pidFile = join(dir, 'pid');
      // A detached shell stands in for the pty: node-pty also makes the child a session
      // leader, so -pid is its process group.
      const shell = spawn(
        '/bin/sh',
        ['-c', `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; sleep 300`],
        { detached: true, stdio: 'ignore' },
      );
      let ptyKilled = false;
      const pty: LoginPty = {
        get pid() {
          return shell.pid ?? 0;
        },
        onData() {},
        onExit() {},
        kill() {
          ptyKilled = true;
        },
      };
      const real = createProviderLogins({
        repos: ctx.repos,
        bus,
        resolveCommand: async (name) => (name === 'claude' ? '/bin/true' : null),
        spawnPty: () => pty,
      });
      try {
        ctx.repos.providers.upsert({
          id: 'prv_real',
          kind: 'claude',
          label: 'Claude',
          config: {},
        });
        const { loginId } = await real.start('prv_real');
        const grandchild = await readPid(pidFile);
        await real.cancel(loginId);
        expect(ptyKilled).toBe(true);
        await expectGone(grandchild);
      } finally {
        killProcessTree(shell.pid ?? 0);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('rejects a subscription provider whose CLI is missing', async () => {
    ctx.repos.providers.upsert({ id: 'prv_codex', kind: 'codex', label: 'Codex', config: {} });
    await expect(logins.start('prv_codex')).rejects.toMatchObject({
      code: 'bad-request',
      message: expect.stringContaining('npm install -g @openai/codex'),
    });
    expect(spawned).toEqual([]);
  });
});
