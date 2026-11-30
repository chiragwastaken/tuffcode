import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerEvent, Thread } from '@tuffcode/contracts';
import type { Logger } from '@tuffcode/shared';
import type { IPty } from 'node-pty';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWarningLog } from '../diagnostics.js';
import { RpcError } from '../errors.js';
import { createEventBus } from '../events.js';
import { createTestContext, silentLogger, type TestContext } from '../test-support.js';
import { commandExists, resolveShell } from './shell.js';
import {
  parseSessionListing,
  TerminalService,
  terminalEnv,
  type TerminalDataEvent,
} from './service.js';

const NOW = '2026-11-24T00:00:00.000Z';
/**
 * Budget for one pty round trip. `node-pty` spawns the shell synchronously, and an
 * interactive `powershell.exe` loads its profile before it echoes input: measured 11.4 s
 * with a developer profile and 4.7 s with an empty one. At 20 s this test was one loaded
 * run away from a false failure, and it was seen failing at 20.8 s. The assertions below
 * check the round trip, not how long it takes.
 */
const ROUND_TRIP_TIMEOUT_MS = 60_000;

interface ThreadOptions {
  /** Folder threads have no branch; a worktree thread defaults to a tuffcode branch. */
  branch?: string | null;
  projectPath?: string;
}

function addThread(
  ctx: TestContext,
  id: string,
  worktreePath: string | null,
  options: ThreadOptions = {},
): Thread {
  ctx.repos.projects.add({
    id: `prj_${id}`,
    name: id,
    path: options.projectPath ?? join(ctx.env.root, `project-${id}`),
    defaultBranch: 'main',
    createdAt: NOW,
  });
  return ctx.repos.threads.create({
    id,
    projectId: `prj_${id}`,
    parentThreadId: null,
    title: id,
    providerId: 'prv_test',
    modelId: 'model-x',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'idle',
    worktreePath,
    branch: options.branch === undefined ? 'tuffcode/test' : options.branch,
    baseBranch: 'main',
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function errorCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof RpcError ? error.code : 'not-an-rpc-error';
  }
  return 'no-error';
}

const isWindows = process.platform === 'win32';
const hasPwsh = isWindows && commandExists('pwsh.exe');
const hasPowershell = isWindows && commandExists('powershell.exe');
const hasCmd = isWindows && commandExists('cmd.exe');
/** Configured shell for the settings test: cmd.exe on Windows, /bin/sh on POSIX. */
const configuredShell = isWindows ? 'cmd.exe' : '/bin/sh';
const hasConfiguredShell = commandExists(configuredShell);

if (isWindows && !hasPwsh && !hasCmd) {
  throw new Error('no shell available for the terminal tests; install pwsh.exe or cmd.exe');
}

/** True while `pid` exists and is not a zombie; `/proc` is absent on macOS. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2] !== 'Z';
  } catch {
    return true;
  }
}

async function waitForProcessGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  // The child is reaped by the OS, not by code on this clock, so fake timers cannot
  // observe it; poll the kernel at a short real interval instead.
  while (processAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`child process ${pid} survived terminal close`);
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 50);
    await promise;
  }
}

describe('TerminalService', () => {
  let ctx: TestContext;
  let service: TerminalService;
  let events: TerminalDataEvent[];
  const waiters = new Set<() => void>();

  beforeEach(() => {
    ctx = createTestContext();
    events = [];
    waiters.clear();
    service = new TerminalService({
      repos: ctx.repos,
      onData: (event) => {
        events.push(event);
        for (const waiter of waiters) waiter();
      },
      logger: silentLogger(),
      warnings: createWarningLog(),
    });
  });

  afterEach(async () => {
    await service.disposeAll();
    ctx.dispose();
  });

  function waitForToken(token: string): Promise<void> {
    const found = (): boolean => events.some((event) => event.data.includes(token));
    if (found()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiter = (): void => {
        if (!found()) return;
        waiters.delete(waiter);
        resolve();
      };
      waiters.add(waiter);
    });
  }

  function waitForOutput<T>(match: () => T | null): Promise<T> {
    const initial = match();
    if (initial !== null) return Promise.resolve(initial);
    return new Promise<T>((resolve) => {
      const waiter = (): void => {
        const found = match();
        if (found === null) return;
        waiters.delete(waiter);
        resolve(found);
      };
      waiters.add(waiter);
    });
  }

  it('rejects an unknown thread', () => {
    expect(errorCode(() => service.open('thr_missing', 80, 24))).toBe('not-found');
  });

  it('rejects a thread without a worktree', () => {
    addThread(ctx, 'thr_none', null);
    expect(errorCode(() => service.open('thr_none', 80, 24))).toBe('conflict');
  });

  it('rejects a worktree that is missing from disk', () => {
    addThread(ctx, 'thr_gone', join(ctx.env.root, 'gone'));
    expect(errorCode(() => service.open('thr_gone', 80, 24))).toBe('conflict');
  });

  it('rejects a worktree path that is not a directory', () => {
    const file = join(ctx.env.root, 'not-a-dir');
    writeFileSync(file, 'x');
    addThread(ctx, 'thr_file', file);
    expect(errorCode(() => service.open('thr_file', 80, 24))).toBe('conflict');
  });

  it('opens a folder thread at the project path when the stored path is gone', async () => {
    const projectPath = join(ctx.env.root, 'project-folder-gone');
    mkdirSync(projectPath, { recursive: true });
    addThread(ctx, 'thr_folder_gone', join(ctx.env.root, 'gone'), {
      branch: null,
      projectPath,
    });

    const { terminalId } = service.open('thr_folder_gone', 80, 24);
    expect(service.get(terminalId)?.cwd.toLowerCase()).toBe(projectPath.toLowerCase());
    await service.close(terminalId);
  });

  it('rejects a folder thread when the project path is missing too', () => {
    addThread(ctx, 'thr_folder_lost', join(ctx.env.root, 'gone'), { branch: null });
    expect(errorCode(() => service.open('thr_folder_lost', 80, 24))).toBe('conflict');
  });

  it('never drops a worktree thread into the project checkout', () => {
    const projectPath = join(ctx.env.root, 'project-wt-gone');
    mkdirSync(projectPath, { recursive: true });
    addThread(ctx, 'thr_wt_gone', join(ctx.env.root, 'gone-wt'), { projectPath });
    expect(errorCode(() => service.open('thr_wt_gone', 80, 24))).toBe('conflict');
  });

  it('pins TERM and strips the bearer token from the child environment', () => {
    const env = terminalEnv({
      PATH: 'C:\\bin',
      KEEP: 'yes',
      TUFFCODE_TOKEN: 'secret',
      Tuffcode_Token: 'also-secret',
    });
    expect(env.TERM).toBe('xterm-256color');
    expect(env.PATH).toBe('C:\\bin');
    expect(env.KEEP).toBe('yes');
    expect(env.TUFFCODE_TOKEN).toBeUndefined();
    expect(env.Tuffcode_Token).toBeUndefined();
  });

  it('treats a session column without the session id as unknown, not empty', () => {
    // Darwin's sess is a bare hex session pointer, and some ps formats print 0.
    expect(parseSessionListing('  1 7ff7c0a12340\n  2 7ff7c0a12340\n', 4242)).toBeNull();
    // An all-decimal pointer still is not the session id.
    expect(parseSessionListing('  1 123456789012\n  2 123456789012\n', 4242)).toBeNull();
    expect(parseSessionListing('  1      0\n  2      0\n', 4242)).toBeNull();
    expect(parseSessionListing('', 4242)).toBeNull();
    expect(parseSessionListing('  1      7\n  2      0\n', 4242)).toBeNull();
    expect(parseSessionListing('  1      7\n  2      7\n', 7)).toEqual([1, 2]);
  });

  it('rejects input, resize, and close for an unknown terminal', async () => {
    expect(errorCode(() => service.input('term_missing', 'ls\r'))).toBe('not-found');
    expect(errorCode(() => service.resize('term_missing', 100, 40))).toBe('not-found');
    await expect(service.close('term_missing')).rejects.toMatchObject({ code: 'not-found' });
    expect(service.get('term_missing')).toBeUndefined();
  });

  it('loads the pty backend on first open, after thread validation', () => {
    let loads = 0;
    const lazy = new TerminalService({
      repos: ctx.repos,
      onData: () => undefined,
      loadPty: () => {
        loads += 1;
        throw new Error('cannot load node-pty');
      },
      logger: silentLogger(),
      warnings: createWarningLog(),
    });
    expect(loads).toBe(0);
    expect(errorCode(() => lazy.open('thr_missing', 80, 24))).toBe('not-found');
    expect(loads).toBe(0);

    const worktree = join(ctx.env.root, 'wt-lazy-pty');
    mkdirSync(worktree, { recursive: true });
    addThread(ctx, 'thr_lazy_pty', worktree);
    expect(errorCode(() => lazy.open('thr_lazy_pty', 80, 24))).toBe('internal');
    expect(loads).toBe(1);
  });

  it('degrades with one warning and a recoverable error when the pty backend cannot load', () => {
    const warnings: string[] = [];
    const broken = new TerminalService({
      repos: ctx.repos,
      onData: () => undefined,
      loadPty: () => {
        throw new Error('cannot load node-pty');
      },
      onWarning: (message) => warnings.push(message),
      logger: silentLogger(),
      warnings: createWarningLog(),
    });
    const worktree = join(ctx.env.root, 'wt-broken-pty');
    mkdirSync(worktree, { recursive: true });
    addThread(ctx, 'thr_broken_pty', worktree);

    expect(errorCode(() => broken.open('thr_broken_pty', 80, 24))).toBe('internal');
    expect(() => broken.open('thr_broken_pty', 80, 24)).toThrow(RpcError);
    expect(() => broken.open('thr_broken_pty', 80, 24)).toThrow(
      /pty backend unavailable: cannot load node-pty/,
    );
    expect(warnings).toEqual(['pty backend unavailable: cannot load node-pty']);
    expect(broken.size).toBe(0);
  });

  it.runIf(hasConfiguredShell)('honors settings.shell over the fallback order', async () => {
    const worktree = join(ctx.env.root, 'wt-settings');
    mkdirSync(worktree, { recursive: true });
    addThread(ctx, 'thr_settings', worktree);
    ctx.repos.settings.patch({ shell: configuredShell });

    const { terminalId } = service.open('thr_settings', 80, 24);
    expect(service.get(terminalId)?.shell).toBe(configuredShell);
    await service.close(terminalId);
    expect(service.get(terminalId)).toBeUndefined();
    expect(service.size).toBe(0);
  });

  it.runIf(process.platform === 'win32')(
    'surfaces an asynchronous spawn failure as a terminal notice',
    async () => {
      const worktree = join(ctx.env.root, 'wt-bad-shell');
      mkdirSync(worktree, { recursive: true });
      addThread(ctx, 'thr_bad_shell', worktree);
      const fake = join(ctx.env.root, 'not-a-shell.txt');
      writeFileSync(fake, 'not executable');
      ctx.repos.settings.patch({ shell: fake });

      const { terminalId } = service.open('thr_bad_shell', 80, 24);
      await waitForToken('shell exited before producing output');
      const notice = events.find((event) => event.data.includes('shell exited'));
      expect(notice?.terminalId).toBe(terminalId);
      expect(notice?.threadId).toBe('thr_bad_shell');
      expect(service.get(terminalId)).toBeUndefined();
    },
    ROUND_TRIP_TIMEOUT_MS,
  );

  async function roundTrip(threadId: string, expectedShell: string): Promise<void> {
    const worktree = join(ctx.env.root, `wt-${threadId}`);
    mkdirSync(worktree, { recursive: true });
    const thread = addThread(ctx, threadId, worktree);

    const { terminalId } = service.open(thread.id, 100, 30);
    const info = service.get(terminalId);
    expect(info?.threadId).toBe(thread.id);
    expect(info?.shell).toBe(expectedShell);
    expect(info?.cwd.toLowerCase()).toBe(worktree.toLowerCase());
    expect(service.size).toBe(1);

    const token = `tuffcode-pty-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    service.input(terminalId, `echo ${token}\r`);
    await waitForToken(token);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.terminalId === terminalId)).toBe(true);
    expect(events.every((event) => event.threadId === thread.id)).toBe(true);

    // POSIX additionally proves the xterm contract and that a background child (the
    // shape of a dev server) does not outlive the tab. The Windows round trip keeps its
    // original assertions; taskkill covers the tree there.
    let childPid: number | null = null;
    if (!isWindows) {
      const termToken = `tuffcode-term-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      service.input(terminalId, `echo ${termToken}-$TERM\r`);
      await waitForToken(`${termToken}-xterm-256color`);

      const childToken = `tuffcode-child-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      service.input(
        terminalId,
        `sh -c 'echo ${childToken}=$$; exec sleep 300' & echo ${childToken}-job-$!\r`,
      );
      const match = await waitForOutput(() => {
        const joined = events.map((event) => event.data).join('');
        return new RegExp(`${childToken}-job-(\\d+)`).exec(joined);
      });
      childPid = Number(match[1]);
      expect(processAlive(childPid)).toBe(true);
    }

    service.resize(terminalId, 120, 40);
    await service.close(terminalId);
    expect(service.get(terminalId)).toBeUndefined();
    expect(service.size).toBe(0);
    if (childPid !== null) {
      try {
        await waitForProcessGone(childPid);
      } finally {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Already gone, which is the expected outcome.
        }
      }
    }
  }

  it.skipIf(!hasPwsh)(
    'round-trips a token through pwsh',
    async () => {
      await roundTrip('thr_pwsh', 'pwsh.exe');
    },
    ROUND_TRIP_TIMEOUT_MS,
  );

  it.runIf(!hasPwsh && hasPowershell)(
    'round-trips a token through the resolved fallback shell',
    async () => {
      await roundTrip('thr_fallback', 'powershell.exe');
    },
    ROUND_TRIP_TIMEOUT_MS,
  );

  it.runIf(!isWindows)(
    'round-trips a token through the resolved POSIX shell',
    async () => {
      await roundTrip('thr_posix', resolveShell(null));
    },
    ROUND_TRIP_TIMEOUT_MS,
  );

  it.runIf(!isWindows)(
    'kills a background job when the shell ignores the hangup',
    async () => {
      const worktree = join(ctx.env.root, 'wt-session-kill');
      mkdirSync(worktree, { recursive: true });
      addThread(ctx, 'thr_session_kill', worktree);
      // A shell that survives SIGHUP and puts its job in its own process group,
      // the shape of a dev server. Neither the shell pid nor its group holds the
      // whole tree: only the pty's session does, so close must sweep the session.
      const shell = join(ctx.env.root, 'hup-ignoring-shell');
      writeFileSync(
        shell,
        "#!/bin/sh\nset -m\ntrap '' HUP\nsleep 300 &\necho child=$!\nwhile :; do sleep 0.1; done\n",
      );
      chmodSync(shell, 0o755);
      ctx.repos.settings.patch({ shell });

      const { terminalId } = service.open('thr_session_kill', 80, 24);
      const match = await waitForOutput(() => {
        const joined = events.map((event) => event.data).join('');
        return /child=(\d+)/.exec(joined);
      });
      const childPid = Number(match[1]);
      expect(processAlive(childPid)).toBe(true);

      await service.close(terminalId);
      try {
        await waitForProcessGone(childPid);
      } finally {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Already gone, which is the expected outcome.
        }
      }
    },
    ROUND_TRIP_TIMEOUT_MS,
  );

  it(
    'records an unconfirmed close in the diagnostics log without a server event',
    async () => {
      const worktree = join(ctx.env.root, 'wt-no-exit');
      mkdirSync(worktree, { recursive: true });
      addThread(ctx, 'thr_no_exit', worktree);
      const logged: Array<{ message: string; fields?: Record<string, unknown> }> = [];
      const logger: Logger = {
        ...silentLogger(),
        warn: (message, fields) => {
          logged.push({ message, fields });
        },
      };
      const warnings = createWarningLog();
      // The server's wiring: a `server.warning` on the bus is the only way a frame
      // reaches a socket, and it is also what feeds this log. The close path must
      // land in the log without touching the bus, or a paired phone would get it.
      const bus = createEventBus();
      const busEvents: ServerEvent[] = [];
      bus.subscribe((event) => {
        busEvents.push(event);
        if (event.type === 'server.warning') warnings.push(event.payload.message);
      });
      // A pty that never emits onExit and whose pid cannot be signalled: the exit
      // wait has to time out and the close has to report instead of throwing.
      const pid = 2_147_483_647;
      const stuck = {
        pid,
        onData: () => undefined,
        onExit: () => undefined,
        write: () => undefined,
        resize: () => undefined,
        kill: () => undefined,
      } as unknown as IPty;
      const local = new TerminalService({
        repos: ctx.repos,
        onData: () => undefined,
        logger,
        warnings,
        spawnPty: () => stuck,
      });

      const { terminalId } = local.open('thr_no_exit', 80, 24);
      await expect(local.close(terminalId)).resolves.toBe(false);
      expect(local.size).toBe(0);
      expect(logged).toHaveLength(1);
      expect(logged[0]?.fields).toMatchObject({
        terminalId,
        pid,
        sessionId: isWindows ? null : pid,
      });
      expect(busEvents).toEqual([]);
      expect(warnings.list()).toHaveLength(1);
      expect(warnings.list()[0]).toContain(String(pid));

      // Control: the observer and the server's log wiring are live, so the empty
      // event list above is an absence, not a broken subscription.
      bus.emit({ kind: 'event', type: 'server.warning', payload: { message: 'control' } });
      expect(busEvents).toHaveLength(1);
      expect(warnings.list()).toHaveLength(2);
    },
    ROUND_TRIP_TIMEOUT_MS,
  );
});
