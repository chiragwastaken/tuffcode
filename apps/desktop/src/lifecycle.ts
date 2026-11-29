import type { Logger } from '@tuffcode/shared';
import type { RunningServer } from './server';

export interface ShutdownControllerDeps {
  /** The server that is running right now, if any. */
  getServer: () => RunningServer | null;
  /** Drains the server and resolves once it has exited or the budget expired. */
  stopServer: (server: RunningServer) => Promise<void>;
  /** Electron's `app.quit`. It re-enters `interceptQuit` on the way out. */
  quit: () => void;
  logger: Logger;
}

export interface ShutdownController {
  /**
   * Called from `before-quit`. Returns true when the caller must cancel the quit so the
   * server can drain first. While a drain is in progress every quit is cancelled until
   * the drain finishes and calls `quit` itself, so a window close cannot cut it short.
   */
  interceptQuit: () => boolean;
  /** A POSIX signal or a logind shutdown. Idempotent: later calls are ignored. */
  request: (source: string) => void;
  /** True from the first request until the drain has finished. */
  isShuttingDown: () => boolean;
}

/** The POSIX signals that must quit the app instead of orphaning the utility process. */
export const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

export interface SignalTarget {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
}

/** Routes each shutdown signal to the controller; a repeat signal is its problem. */
export function installShutdownSignalHandlers(
  target: SignalTarget,
  request: (source: string) => void,
): void {
  for (const signal of SHUTDOWN_SIGNALS) {
    target.on(signal, () => request(signal));
  }
}

function isPreventableEvent(value: unknown): value is { preventDefault: () => void } {
  if (typeof value !== 'object' || value === null || !('preventDefault' in value)) return false;
  return typeof value.preventDefault === 'function';
}

/**
 * Electron 44 passes an Event to `powerMonitor`'s shutdown listener and only delays the
 * logind shutdown when the handler calls `preventDefault()`. The installed types omit the
 * argument, so check it at runtime: a future Electron that passes nothing must not throw.
 */
export function handleSystemShutdown(request: (source: string) => void, event?: unknown): void {
  if (isPreventableEvent(event)) event.preventDefault();
  request('powerMonitor');
}

/**
 * Owns the one shutdown path for the app. The window close (`before-quit`), SIGTERM,
 * SIGINT, SIGHUP and `powerMonitor`'s shutdown all call into it, so they stop the
 * utility process the same way and a second trigger cannot start a second teardown.
 */
export function createShutdownController(deps: ShutdownControllerDeps): ShutdownController {
  let phase: 'idle' | 'draining' | 'done' = 'idle';
  let quitAllowed = false;

  function logDrainFailure(error: unknown): void {
    deps.logger.error('server shutdown failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  function stopRunning(running: RunningServer | null): Promise<void> {
    if (running === null) return Promise.resolve();
    try {
      return deps.stopServer(running).catch(logDrainFailure);
    } catch (error) {
      logDrainFailure(error);
      return Promise.resolve();
    }
  }

  function startDrain(source: string): void {
    if (phase !== 'idle') return;
    phase = 'draining';
    const running = deps.getServer();
    deps.logger.info('shutting down', { source, server: running !== null });
    void stopRunning(running).finally(() => {
      phase = 'done';
      // The drain's own quit has to get past `before-quit`.
      quitAllowed = true;
      deps.quit();
    });
  }

  return {
    interceptQuit: () => {
      if (quitAllowed) return false;
      if (phase !== 'idle') return true;
      if (deps.getServer() === null) return false;
      startDrain('window-close');
      return true;
    },
    request: (source) => {
      if (phase !== 'idle') {
        deps.logger.info('shutdown already in progress', { source });
        return;
      }
      startDrain(source);
    },
    isShuttingDown: () => phase !== 'idle',
  };
}
