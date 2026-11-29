import { EventEmitter } from 'node:events';
import type { Logger } from '@tuffcode/shared';
import type { UtilityProcess } from 'electron';
import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  createShutdownController,
  handleSystemShutdown,
  installShutdownSignalHandlers,
  installShutdownSources,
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

function createSourceTargets(
  platform: NodeJS.Platform,
  options: { stop?: () => Promise<void> } = {},
) {
  const harness = createHarness(options);
  const processTarget = {
    on: vi.fn<(signal: NodeJS.Signals, listener: () => void) => unknown>(),
  };
  const powerMonitor = {
    on: vi.fn<(event: 'shutdown', listener: (event?: unknown) => void) => unknown>(),
  };
  const windowTarget = new EventEmitter();
  const windowOn = vi.spyOn(windowTarget, 'on');
  const logger = createLogger();
  const sources = installShutdownSources({
    platform,
    process: processTarget,
    powerMonitor,
    window: windowTarget,
    request: harness.controller.request,
    logger,
  });
  return { harness, processTarget, powerMonitor, windowTarget, windowOn, logger, sources };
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

describe('installShutdownSources', () => {
  it('registers a session end and no POSIX signal on win32', () => {
    const { processTarget, powerMonitor, windowOn, logger, sources } = createSourceTargets('win32');

    expect(processTarget.on).not.toHaveBeenCalled();
    expect(powerMonitor.on).not.toHaveBeenCalled();
    expect(windowOn.mock.calls.map(([event]) => event)).toEqual([
      'query-session-end',
      'session-end',
    ]);
    expect(sources).toEqual(['session-end']);
    expect(logger.info).toHaveBeenCalledWith('shutdown sources active', {
      platform: 'win32',
      sources: ['session-end'],
    });
  });

  it('drains once from a session end and does not double-quit when a window close follows', async () => {
    const stopped = Promise.withResolvers<void>();
    const { harness, windowTarget } = createSourceTargets('win32', {
      stop: () => stopped.promise,
    });

    const query = { preventDefault: vi.fn() };
    windowTarget.emit('query-session-end', query);
    expect(query.preventDefault).toHaveBeenCalledTimes(1);
    expect(harness.stopServer).toHaveBeenCalledExactlyOnceWith(harness.server);

    // Electron sends the final event as well; the controller is already draining.
    windowTarget.emit('session-end', {});
    windowTarget.emit('session-end', {});
    expect(harness.stopServer).toHaveBeenCalledTimes(1);
    expect(harness.quit).not.toHaveBeenCalled();

    // A window close while the drain runs is deferred, not a second teardown.
    expect(harness.controller.interceptQuit()).toBe(true);
    expect(harness.stopServer).toHaveBeenCalledTimes(1);

    stopped.resolve();
    await harness.quitCalled;

    expect(harness.calls).toEqual(['stopServer', 'quit']);
    expect(harness.quit).toHaveBeenCalledTimes(1);
  });

  it.each<NodeJS.Platform>(['linux', 'darwin'])(
    'keeps the signals and the powerMonitor shutdown on %s',
    (platform) => {
      const { harness, processTarget, powerMonitor, windowOn, logger, sources } =
        createSourceTargets(platform);

      expect(processTarget.on.mock.calls.map(([signal]) => signal)).toEqual([
        'SIGTERM',
        'SIGINT',
        'SIGHUP',
      ]);
      expect(powerMonitor.on).toHaveBeenCalledTimes(1);
      expect(windowOn).not.toHaveBeenCalled();
      expect(sources).toEqual(['SIGTERM', 'SIGINT', 'SIGHUP', 'powerMonitor:shutdown']);
      expect(logger.info).toHaveBeenCalledWith('shutdown sources active', {
        platform,
        sources: ['SIGTERM', 'SIGINT', 'SIGHUP', 'powerMonitor:shutdown'],
      });

      const event = { preventDefault: vi.fn() };
      powerMonitor.on.mock.calls[0]?.[1](event);
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(harness.stopServer).toHaveBeenCalledTimes(1);
    },
  );
});
