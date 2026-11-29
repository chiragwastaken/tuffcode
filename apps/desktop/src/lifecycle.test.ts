import { EventEmitter } from 'node:events';
import type { Logger } from '@tuffcode/shared';
import type { UtilityProcess } from 'electron';
import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  createShutdownController,
  handleSystemShutdown,
  installShutdownSignalHandlers,
  type ShutdownController,
} from './lifecycle';
import type { RunningServer } from './server';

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

function createServer(port = 43111): RunningServer {
  return {
    child: {} as UtilityProcess,
    port,
    exited: Promise.resolve(0),
  };
}

interface Harness {
  calls: string[];
  server: RunningServer | null;
  stopServer: Mock<(server: RunningServer) => Promise<void>>;
  quit: Mock<() => void>;
  quitCalled: Promise<void>;
  controller: ShutdownController;
}

function createHarness(
  options: { server?: RunningServer | null; stop?: () => Promise<void> } = {},
): Harness {
  const calls: string[] = [];
  const server = options.server === undefined ? createServer() : options.server;
  const stopServer = vi.fn<(server: RunningServer) => Promise<void>>(() => {
    calls.push('stopServer');
    return options.stop?.() ?? Promise.resolve();
  });
  const quitCalled = Promise.withResolvers<void>();
  const quit = vi.fn<() => void>(() => {
    calls.push('quit');
    quitCalled.resolve();
  });
  const controller = createShutdownController({
    getServer: () => server,
    stopServer,
    quit,
    logger: createLogger(),
  });
  return { calls, server, stopServer, quit, quitCalled: quitCalled.promise, controller };
}

describe('createShutdownController', () => {
  it('routes a real SIGTERM event through the same stop-then-quit sequence', async () => {
    const target = new EventEmitter();
    const harness = createHarness();
    installShutdownSignalHandlers(target, harness.controller.request);

    expect(target.listenerCount('SIGTERM')).toBe(1);
    expect(target.listenerCount('SIGINT')).toBe(1);
    expect(target.listenerCount('SIGHUP')).toBe(1);

    target.emit('SIGTERM');
    await harness.quitCalled;

    expect(harness.calls).toEqual(['stopServer', 'quit']);
    expect(harness.stopServer).toHaveBeenCalledExactlyOnceWith(harness.server);
  });

  it('prevents the default powerMonitor shutdown and starts one drain', async () => {
    const event = { preventDefault: vi.fn() };
    const stopped = Promise.withResolvers<void>();
    const harness = createHarness({ stop: () => stopped.promise });

    handleSystemShutdown(harness.controller.request, event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(harness.stopServer).toHaveBeenCalledTimes(1);

    // A second system shutdown event must not start another teardown.
    handleSystemShutdown(harness.controller.request, event);
    expect(harness.stopServer).toHaveBeenCalledTimes(1);

    stopped.resolve();
    await harness.quitCalled;
    expect(harness.quit).toHaveBeenCalledTimes(1);
  });

  it('does not throw when powerMonitor passes no event', async () => {
    const harness = createHarness();

    expect(() => handleSystemShutdown(harness.controller.request)).not.toThrow();
    expect(() => handleSystemShutdown(harness.controller.request, {})).not.toThrow();
    expect(harness.stopServer).toHaveBeenCalledTimes(1);
    await harness.quitCalled;
  });

  it('runs the same stop-then-quit sequence for a signal and a window close', async () => {
    const fromSignal = createHarness();
    fromSignal.controller.request('SIGTERM');
    await fromSignal.quitCalled;

    const fromClose = createHarness();
    expect(fromClose.controller.interceptQuit()).toBe(true);
    await fromClose.quitCalled;

    expect(fromSignal.calls).toEqual(['stopServer', 'quit']);
    expect(fromClose.calls).toEqual(fromSignal.calls);
    expect(fromSignal.stopServer).toHaveBeenCalledExactlyOnceWith(fromSignal.server);
    expect(fromClose.stopServer).toHaveBeenCalledExactlyOnceWith(fromClose.server);
    expect(fromSignal.quit).toHaveBeenCalledTimes(1);
    expect(fromClose.quit).toHaveBeenCalledTimes(1);
  });

  it('does not start a second teardown when another signal arrives mid-drain', async () => {
    const stopped = Promise.withResolvers<void>();
    const harness = createHarness({ stop: () => stopped.promise });

    harness.controller.request('SIGTERM');
    harness.controller.request('SIGINT');
    harness.controller.request('SIGHUP');

    expect(harness.stopServer).toHaveBeenCalledTimes(1);
    expect(harness.quit).not.toHaveBeenCalled();
    expect(harness.controller.isShuttingDown()).toBe(true);

    stopped.resolve();
    await harness.quitCalled;

    expect(harness.stopServer).toHaveBeenCalledTimes(1);
    expect(harness.quit).toHaveBeenCalledTimes(1);

    // A late signal after the drain is done is a no-op too.
    harness.controller.request('SIGTERM');
    expect(harness.stopServer).toHaveBeenCalledTimes(1);
    expect(harness.quit).toHaveBeenCalledTimes(1);
  });

  it('defers a window close while a signal drain is running without stopping twice', async () => {
    const stopped = Promise.withResolvers<void>();
    const harness = createHarness({ stop: () => stopped.promise });

    harness.controller.request('SIGTERM');
    expect(harness.controller.interceptQuit()).toBe(true);
    expect(harness.stopServer).toHaveBeenCalledTimes(1);

    stopped.resolve();
    await harness.quitCalled;

    expect(harness.calls).toEqual(['stopServer', 'quit']);
  });

  it('lets the quit through when there is no server to drain', () => {
    const harness = createHarness({ server: null });
    expect(harness.controller.interceptQuit()).toBe(false);
    expect(harness.stopServer).not.toHaveBeenCalled();
    expect(harness.quit).not.toHaveBeenCalled();
  });

  it('quits after a failed drain instead of hanging', async () => {
    const harness = createHarness({ stop: () => Promise.reject(new Error('drain failed')) });

    harness.controller.request('SIGTERM');
    await harness.quitCalled;

    expect(harness.quit).toHaveBeenCalledTimes(1);
  });

  it('quits when the drain throws synchronously', async () => {
    const harness = createHarness({
      stop: () => {
        throw new Error('sync drain failure');
      },
    });

    harness.controller.request('SIGTERM');
    await harness.quitCalled;

    expect(harness.quit).toHaveBeenCalledTimes(1);
  });
});
