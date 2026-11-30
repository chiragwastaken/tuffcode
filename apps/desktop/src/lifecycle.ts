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
  /**
   * A POSIX signal, a logind shutdown or a Windows session end. Idempotent: later calls
   * are ignored.
   */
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

/** Electron's powerMonitor. Only Linux and macOS emit `shutdown`; Windows never does. */
export interface PowerMonitorTarget {
  on(event: 'shutdown', listener: (event?: unknown) => void): unknown;
}

/** A window. Electron emits both session events on it, on Windows only. */
export interface SessionEndTarget {
  on(event: 'query-session-end' | 'session-end', listener: (event?: unknown) => void): unknown;
}

/**
 * Windows reports a logoff, a restart and a shutdown on the window, not on powerMonitor:
 * `query-session-end` and `session-end` are marked `@platform win32` on BaseWindow and
 * BrowserWindow, while powerMonitor's `shutdown` is `@platform linux,darwin`. Only the
 * query event can hold the session open, so it prevents the default and starts the
 * drain; Windows then reports the app as delaying the session end until the bounded
 * drain finishes and quits. `session-end` follows when the session ends anyway and is a
 * no-op once the controller is already draining.
 */
export function installSessionEndHandlers(
  target: SessionEndTarget,
  request: (source: string) => void,
): void {
  target.on('query-session-end', (event?: unknown) => {
    if (isPreventableEvent(event)) event.preventDefault();
    request('session-end');
  });
  target.on('session-end', () => request('session-end'));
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

export interface ShutdownSourceTargets {
  platform: NodeJS.Platform;
  process: SignalTarget;
  powerMonitor: PowerMonitorTarget;
  /** The main window, or null before it exists. Windows needs it for `session-end`. */
  window: SessionEndTarget | null;
  request: (source: string) => void;
  logger: Logger;
}

/**
 * Wires only the shutdown sources this platform can deliver, then logs them once so a
 * reader can tell what will and will not run. A packaged Windows app has no console, so
 * SIGTERM, SIGINT and SIGHUP are never registered there and powerMonitor has no
 * `shutdown`; a logoff, restart or shutdown arrives as a window session end instead.
 */
export function installShutdownSources(targets: ShutdownSourceTargets): readonly string[] {
  const sources: string[] = [];
  if (targets.platform === 'win32') {
    if (targets.window !== null) {
      installSessionEndHandlers(targets.window, targets.request);
      sources.push('session-end');
    }
  } else {
    installShutdownSignalHandlers(targets.process, targets.request);
    sources.push(...SHUTDOWN_SIGNALS);
    targets.powerMonitor.on('shutdown', (event?: unknown) =>
      handleSystemShutdown(targets.request, event),
    );
    sources.push('powerMonitor:shutdown');
  }
  targets.logger.info('shutdown sources active', {
    platform: targets.platform,
    sources,
  });
  return sources;
}

/**
 * Owns the one shutdown path for the app. The window close (`before-quit`), SIGTERM,
 * SIGINT, SIGHUP, `powerMonitor`'s shutdown and a Windows session end all call into it,
 * so they stop the utility process the same way and a second trigger cannot start a
 * second teardown.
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
