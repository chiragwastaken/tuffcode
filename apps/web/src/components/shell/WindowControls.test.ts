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
  it('decides visibility from the platform and the overlay', () => {
    const bridge = fakeBridge();
    // Linux reports the overlay as visible while drawing nothing, so it always shows.
    expect(canShowWindowControls('Linux x86_64', true, bridge)).toBe(true);
    expect(canShowWindowControls('Linux x86_64', false, bridge)).toBe(true);
    expect(canShowWindowControls('Linux x86_64', undefined, bridge)).toBe(true);
    expect(canShowWindowControls('Win32', true, bridge)).toBe(false);
    expect(canShowWindowControls('Win32', false, bridge)).toBe(true);
    expect(canShowWindowControls('Win32', undefined, bridge)).toBe(true);
    expect(canShowWindowControls('Linux x86_64', true, null)).toBe(false);
  });

  it('renders on Linux even when the overlay reports visible', () => {
    const markup = renderToStaticMarkup(
      createElement(WindowControls, {
        platform: 'Linux x86_64',
        overlayVisible: true,
        bridge: fakeBridge(),
      }),
    );
    expect(markup).toContain('data-testid="window-controls"');
    expect(markup.match(/type="button"/g)).toHaveLength(3);
  });

  it('renders three keyboard-reachable caption buttons', () => {
    const markup = renderToStaticMarkup(
      createElement(WindowControls, {
        platform: 'Linux x86_64',
        overlayVisible: false,
        bridge: fakeBridge(),
      }),
    );
    expect(markup).toContain('data-testid="window-controls"');
    expect(markup.match(/type="button"/g)).toHaveLength(3);
    for (const label of ['Minimize', 'Maximize or restore', 'Close']) {
      expect(markup).toContain(`aria-label="${label}"`);
    }
    expect(markup).not.toContain('tabindex="-1"');
  });

  it('renders nothing when win32 draws its own controls', () => {
    const markup = renderToStaticMarkup(
      createElement(WindowControls, {
        platform: 'Win32',
        overlayVisible: true,
        bridge: fakeBridge(),
      }),
    );
    expect(markup).toBe('');
  });

  it('renders nothing without a desktop bridge', () => {
    const markup = renderToStaticMarkup(
      createElement(WindowControls, {
        platform: 'Linux x86_64',
        overlayVisible: true,
        bridge: null,
      }),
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
