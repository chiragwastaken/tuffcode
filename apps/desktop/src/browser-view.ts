import { WebContentsView, type BrowserWindow } from 'electron';
import type {
  BrowserConsoleEntry,
  BrowserPage,
  BrowserPageEvent,
  BrowserRequestEntry,
  BrowserViewBounds,
  BrowserViewState,
} from './bridge';

/**
 * The native browser dock. A `WebContentsView` paints above renderer content, so this
 * host owns visibility: the pane reports its bounds in DIPs, and any open app overlay
 * hides the view until the overlay closes. The page lives in its own partition with
 * no preload, sandbox and context isolation on, and node off; a page that refuses
 * framing (`X-Frame-Options: DENY`) still loads here because nothing frames it.
 */
export const BROWSER_PARTITION = 'persist:tuffcode-browser';

export interface BrowserViewHostOptions {
  window: BrowserWindow;
  /** The pane shows a banner with this text, so a denial is never silent. */
  onDenied?(reason: string): void;
  logger?: { warn(message: string, fields?: Record<string, unknown>): void };
}

export interface BrowserViewHost {
  /** The page the agent bridge (#151) drives; same view, same partition. */
  page(): BrowserPage;
  setBounds(bounds: BrowserViewBounds | null): void;
  setObscured(obscured: boolean): void;
  openDevTools(): void;
  state(): BrowserViewState;
  dispose(): void;
}

export function createBrowserView(options: BrowserViewHostOptions): BrowserViewHost {
  const view = new WebContentsView({
    webPreferences: {
      partition: BROWSER_PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  const contents = view.webContents;
  const consoleEntries: BrowserConsoleEntry[] = [];
  const requestEntries: BrowserRequestEntry[] = [];
  // Console levels arrive as an index in older Electron and as a details object in newer.
  (contents as unknown as { on(name: string, handler: (...args: unknown[]) => void): void }).on(
    'console-message',
    (...args: unknown[]) => {
      const levels = ['verbose', 'info', 'warning', 'error'];
      let level = 'log';
      let message = '';
      if (typeof args[1] === 'number') {
        level = levels[args[1]] ?? 'log';
        message = String(args[2] ?? '');
      } else if (typeof args[0] === 'object' && args[0] !== null) {
        const details = args[0] as Record<string, unknown>;
        const raw = details['level'];
        level = typeof raw === 'number' ? (levels[raw] ?? 'log') : String(raw ?? 'log');
        message = String(details['message'] ?? '');
      }
      consoleEntries.push({ level, text: message.slice(0, 500) });
      if (consoleEntries.length > 40) consoleEntries.shift();
    },
  );
  contents.session.webRequest.onCompleted({ urls: ['*://*/*'] }, (details) => {
    requestEntries.push({
      method: details.method,
      url: details.url.slice(0, 300),
      status: details.statusCode,
    });
    if (requestEntries.length > 40) requestEntries.shift();
  });
  options.window.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  view.setVisible(false);

  let bounds: BrowserViewBounds | null = null;
  let obscured = false;
  let denial: string | null = null;
  let disposed = false;

  function deny(reason: string): void {
    denial = reason;
    options.logger?.warn('browser view denied a request', { reason });
    options.onDenied?.(reason);
  }

  contents.setWindowOpenHandler(({ url }) => {
    deny(`window.open is blocked: ${url}`);
    return { action: 'deny' };
  });
  // The partition is dedicated to this dock, so denying every prompt is safe.
  contents.session.setPermissionRequestHandler((_contents, permission, callback) => {
    deny(`permission request is blocked: ${permission}`);
    callback(false);
  });

  function apply(): void {
    if (disposed) return;
    const visible =
      bounds !== null && !obscured && bounds.width > 0 && bounds.height > 0 && !options.window.isDestroyed();
    if (bounds !== null) {
      // The renderer reports CSS pixels, which are DIPs; this is the single conversion.
      view.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
    }
    view.setVisible(visible);
  }

  function on(event: BrowserPageEvent, listener: () => void): void {
    const events = contents as unknown as { on(name: string, handler: () => void): void };
    events.on(event, listener);
  }

  const page: BrowserPage = {
    loadURL: (url) => contents.loadURL(url),
    getURL: () => contents.getURL(),
    getTitle: () => contents.getTitle(),
    isLoading: () => contents.isLoading(),
    canGoBack: () => contents.canGoBack(),
    canGoForward: () => contents.canGoForward(),
    on,
    evaluate: (script) => contents.executeJavaScript(script, true),
    consoleEntries: () => [...consoleEntries],
    requestEntries: () => [...requestEntries],
    destroy: () => {
      if (!disposed) {
        disposed = true;
        contents.close();
      }
    },
  };

  return {
    page: () => page,
    setBounds: (next) => {
      bounds = next;
      apply();
    },
    setObscured: (next) => {
      obscured = next;
      apply();
    },
    openDevTools: () => {
      if (!disposed) contents.openDevTools({ mode: 'detach' });
    },
    state: () => ({
      visible: bounds !== null && !obscured && bounds.width > 0 && bounds.height > 0,
      obscured,
      bounds,
      denial,
    }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      try {
        view.setVisible(false);
        if (!options.window.isDestroyed()) options.window.contentView.removeChildView(view);
      } catch {
        // The window is already gone; the contents below is all that is left to close.
      }
      try {
        contents.close();
      } catch {
        // A destroyed webContents has nothing to close.
      }
    },
  };
}
