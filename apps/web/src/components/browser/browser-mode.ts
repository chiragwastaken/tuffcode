/**
 * How the Browser dock renders its page. The desktop preload exposes `browserView`
 * (the native WebContentsView); a browser tab and a paired phone have no such surface,
 * so the same component keeps the sandboxed iframe. The choice comes from the bridge
 * surface, never from a platform string.
 */
export interface BrowserModeBridge {
  browserView?: unknown;
}

export type BrowserPaneMode = 'view' | 'iframe';

export function browserPaneMode(bridge: BrowserModeBridge | undefined): BrowserPaneMode {
  return bridge?.browserView === undefined ? 'iframe' : 'view';
}
