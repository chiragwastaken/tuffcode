import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Logger } from '@tuffcode/shared';
import type { UtilityProcess } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readServerConnection,
  resolveServerEntry,
  ServerConnectionError,
  serverBuildCommand,
  stopServer,
  type RunningServer,
} from './server';

vi.mock('electron', () => ({
  utilityProcess: { fork: vi.fn() },
}));

const baseEntryOptions = {
  packaged: false,
  resourcesPath: join('C:', 'resources'),
  appPath: join('C:', 'repo', 'apps', 'desktop'),
};

describe('resolveServerEntry', () => {
  it('prefers TUFFCODE_SERVER_ENTRY over every other location', () => {
    expect(
      resolveServerEntry({
        ...baseEntryOptions,
        packaged: true,
        envEntry: 'D:/custom/server.js',
      }),
    ).toBe(resolve('D:/custom/server.js'));
  });

  it('ignores a blank TUFFCODE_SERVER_ENTRY', () => {
    expect(resolveServerEntry({ ...baseEntryOptions, envEntry: '   ' })).toBe(
      resolve(baseEntryOptions.appPath, '../../packages/server/dist/server.js'),
    );
  });

  it('uses the packaged resources directory when packaged', () => {
    expect(resolveServerEntry({ ...baseEntryOptions, packaged: true })).toBe(
      join('C:', 'resources', 'server', 'server.js'),
    );
  });

  it('falls back to the workspace server build during development', () => {
    expect(resolveServerEntry(baseEntryOptions)).toBe(
      resolve('C:/repo', 'packages', 'server', 'dist', 'server.js'),
    );
  });

  it('names the build command for the missing-entry dialog', () => {
    expect(serverBuildCommand()).toBe('pnpm --filter @tuffcode/server build');
  });
});

describe('readServerConnection', () => {
  const directories: string[] = [];

  function connectionFile(contents: string): string {
    const directory = mkdtempSync(join(tmpdir(), 'tuffcode-server-'));
    directories.push(directory);
    const filePath = join(directory, 'server.json');
    writeFileSync(filePath, contents, 'utf8');
    return filePath;
  }

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reads port and token from the server file', () => {
    const filePath = connectionFile(JSON.stringify({ port: 43111, token: 'secret-token' }));
    expect(readServerConnection(filePath, 43111)).toEqual({ port: 43111, token: 'secret-token' });
  });

  it('fails when the server file is missing', () => {
    const filePath = join(tmpdir(), 'tuffcode-missing-server.json');
    expect(() => readServerConnection(filePath)).toThrow(ServerConnectionError);
    expect(() => readServerConnection(filePath)).toThrow(/Could not read the server connection/);
  });

  it('fails when the server file is not valid JSON', () => {
    const filePath = connectionFile('{not json');
    expect(() => readServerConnection(filePath)).toThrow(/not valid JSON/);
  });

  it('fails when the token is missing', () => {
    const filePath = connectionFile(JSON.stringify({ port: 43111 }));
    expect(() => readServerConnection(filePath)).toThrow(/missing the bearer token/);
  });

  it('fails when the port does not match the ready message', () => {
    const filePath = connectionFile(JSON.stringify({ port: 43111, token: 'secret-token' }));
    expect(() => readServerConnection(filePath, 43112)).toThrow(/reported port 43112/);
  });
});

interface FakeChild {
  pid: number | undefined;
  postMessage: (message: unknown) => void;
  kill: () => boolean;
}

function createLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => createLogger(),
    flush: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
}

function runningServer(child: FakeChild, exited: Promise<number>): RunningServer {
  return { child: child as unknown as UtilityProcess, port: 43111, exited };
}

describe('stopServer', () => {
  it('awaits a graceful exit without signalling the process', async () => {
    const exited = Promise.withResolvers<number>();
    const child: FakeChild = {
      pid: 4244,
      postMessage: () => exited.resolve(0),
      kill: vi.fn(() => true),
    };
    const kill = vi.spyOn(process, 'kill');
    const logger = createLogger();

    await stopServer(runningServer(child, exited.promise), logger, 50);
    const killCalls = kill.mock.calls;
    kill.mockRestore();

    expect(killCalls).toEqual([]);
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith('server exited', { code: 0 });
  });

  it('SIGKILLs a server that ignores the terminate signal and logs why', async () => {
    const exited = Promise.withResolvers<number>();
    const child: FakeChild = {
      pid: 4242,
      postMessage: vi.fn(),
      // UtilityProcess.kill only sends SIGTERM, which the wedged server ignores.
      kill: vi.fn(() => true),
    };
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === 4242 && signal === 'SIGKILL') exited.resolve(137);
      return true;
    });
    const logger = createLogger();
    const started = Date.now();

    await stopServer(runningServer(child, exited.promise), logger, 50);
    const elapsed = Date.now() - started;
    const killCalls = kill.mock.calls;
    kill.mockRestore();

    expect(elapsed).toBeLessThan(1_000);
    expect(killCalls).toEqual([[4242, 'SIGKILL']]);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      'server shutdown timed out, sending SIGKILL',
      {
        timeoutMs: 50,
        pid: 4242,
      },
    );
    expect(vi.mocked(logger.info)).toHaveBeenCalledWith('server exited', { code: 137 });
  });

  it('settles within the budget even when the exit event never arrives', async () => {
    const never = new Promise<number>(() => undefined);
    const child: FakeChild = { pid: 4243, postMessage: vi.fn(), kill: vi.fn(() => true) };
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const logger = createLogger();
    const started = Date.now();

    await stopServer(runningServer(child, never), logger, 40);
    const elapsed = Date.now() - started;
    kill.mockRestore();

    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(1_000);
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith('server did not exit after SIGKILL', {
      timeoutMs: 40,
    });
  });
});
