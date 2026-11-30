import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  WindowControls,
  canShowWindowControls,
  runWindowAction,
  type WindowControlsBridge,
} from './WindowControls';

function fakeBridge(calls: string[] = []): WindowControlsBridge {
  return {
    minimizeWindow: async () => {
      calls.push('minimize');
    },
    toggleMaximizeWindow: async () => {
      calls.push('toggleMaximize');
    },
    closeWindow: async () => {
      calls.push('close');
    },
  };
}

describe('WindowControls', () => {
  it('shows only without a native overlay and with a desktop bridge', () => {
    const bridge = fakeBridge();
    expect(canShowWindowControls(undefined, bridge)).toBe(true);
    expect(canShowWindowControls(false, bridge)).toBe(true);
    expect(canShowWindowControls(true, bridge)).toBe(false);
    expect(canShowWindowControls(undefined, null)).toBe(false);
  });

  it('renders three keyboard-reachable caption buttons', () => {
    const markup = renderToStaticMarkup(
      createElement(WindowControls, { overlayVisible: false, bridge: fakeBridge() }),
    );
    expect(markup).toContain('data-testid="window-controls"');
    expect(markup.match(/type="button"/g)).toHaveLength(3);
    for (const label of ['Minimize', 'Maximize or restore', 'Close']) {
      expect(markup).toContain(`aria-label="${label}"`);
    }
    expect(markup).not.toContain('tabindex="-1"');
  });

  it('hides on Linux when the overlay is visible, because the native buttons exist', () => {
    // Measured on :1: getTitlebarAreaRect() width 987 of innerWidth 1100, so Electron
    // reserves 113 px for live native caption buttons and draws them over our topbar.
    const markup = renderToStaticMarkup(
      createElement(WindowControls, { overlayVisible: true, bridge: fakeBridge() }),
    );
    expect(markup).toBe('');
  });

  it('renders on Linux when the overlay is absent', () => {
    const markup = renderToStaticMarkup(
      createElement(WindowControls, { overlayVisible: false, bridge: fakeBridge() }),
    );
    expect(markup).toContain('data-testid="window-controls"');
    expect(markup.match(/type="button"/g)).toHaveLength(3);
  });

  it('renders nothing without a desktop bridge', () => {
    const markup = renderToStaticMarkup(
      createElement(WindowControls, { overlayVisible: false, bridge: null }),
    );
    expect(markup).toBe('');
  });

  it('routes each control to its bridge method', async () => {
    const calls: string[] = [];
    const bridge = fakeBridge(calls);
    await runWindowAction(bridge, 'minimize');
    await runWindowAction(bridge, 'toggleMaximize');
    await runWindowAction(bridge, 'close');
    expect(calls).toEqual(['minimize', 'toggleMaximize', 'close']);
  });
});
