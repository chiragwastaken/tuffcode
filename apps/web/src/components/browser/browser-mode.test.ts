import { describe, expect, it } from 'vitest';
import { browserPaneMode } from './browser-mode';

describe('browserPaneMode', () => {
  it('uses the native view only when the bridge exposes one', () => {
    expect(browserPaneMode({ browserView: {} })).toBe('view');
    expect(browserPaneMode({})).toBe('iframe');
    expect(browserPaneMode(undefined)).toBe('iframe');
    expect(browserPaneMode({ browserView: undefined })).toBe('iframe');
  });
});
