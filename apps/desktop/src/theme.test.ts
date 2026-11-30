import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyThemeChrome,
  handleSystemThemeUpdate,
  readPersistedThemePreference,
  resolveTheme,
  TITLE_BAR_HEIGHT,
  themeChrome,
  windowChromeOptions,
  type ThemeChromeTarget,
} from './theme';
import type { Theme } from './bridge';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tuffcode-theme-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface OverlayOptions {
  color: string;
  symbolColor: string;
  height: number;
}

function createTarget(): {
  target: ThemeChromeTarget;
  overlays: OverlayOptions[];
  backgrounds: string[];
} {
  const overlays: OverlayOptions[] = [];
  const backgrounds: string[] = [];
  return {
    overlays,
    backgrounds,
    target: {
      setTitleBarOverlay: (options) => {
        overlays.push(options);
      },
      setBackgroundColor: (color) => {
        backgrounds.push(color);
      },
    },
  };
}

/** Mirrors `openDb` in packages/server/src/db/index.ts and the settings migration. */
function openSettingsDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(
    'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
  );
  return db;
}

function writeTheme(dir: string, theme: string): string {
  const file = join(dir, 'tuffcode.db');
  const db = openSettingsDb(file);
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
    'theme',
    JSON.stringify(theme),
    new Date().toISOString(),
  );
  db.close();
  return file;
}

describe('theme chrome', () => {
  it('maps dark to a transparent overlay and a black window', () => {
    expect(themeChrome('dark')).toEqual({
      overlayColor: '#01000000',
      symbolColor: '#f8fafc',
      backgroundColor: '#000000',
    });
  });

  it('maps light to a light overlay and a white window', () => {
    expect(themeChrome('light')).toEqual({
      overlayColor: '#f4f4f5',
      symbolColor: '#18181b',
      backgroundColor: '#ffffff',
    });
  });

  it('resolves the system preference against the OS', () => {
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('light', false)).toBe('light');
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
  });

  it('builds the window options that paint the chrome at create time', () => {
    expect(windowChromeOptions('light')).toEqual({
      backgroundColor: '#ffffff',
      titleBarOverlay: { color: '#f4f4f5', symbolColor: '#18181b', height: TITLE_BAR_HEIGHT },
    });
    expect(windowChromeOptions('dark')).toEqual({
      backgroundColor: '#000000',
      titleBarOverlay: { color: '#01000000', symbolColor: '#f8fafc', height: TITLE_BAR_HEIGHT },
    });
  });

  it('repaints the title bar overlay and window background', () => {
    const { target, overlays, backgrounds } = createTarget();

    applyThemeChrome(target, 'light');
    applyThemeChrome(target, 'dark');

    expect(overlays).toEqual([
      { color: '#f4f4f5', symbolColor: '#18181b', height: TITLE_BAR_HEIGHT },
      { color: '#01000000', symbolColor: '#f8fafc', height: TITLE_BAR_HEIGHT },
    ]);
    expect(backgrounds).toEqual(['#ffffff', '#000000']);
  });
});

describe('readPersistedThemePreference', () => {
  it('reads a persisted light theme', () => {
    expect(readPersistedThemePreference(writeTheme(tempDir(), 'light'))).toBe('light');
  });

  it('reads a named light palette as light chrome', () => {
    expect(readPersistedThemePreference(writeTheme(tempDir(), 'solarized-light'))).toBe('light');
    expect(readPersistedThemePreference(writeTheme(tempDir(), 'catppuccin-latte'))).toBe('light');
  });

  it('reads a persisted dark theme', () => {
    expect(readPersistedThemePreference(writeTheme(tempDir(), 'dark'))).toBe('dark');
  });

  it('keeps the system preference so the OS can drive the chrome', () => {
    expect(readPersistedThemePreference(writeTheme(tempDir(), 'system'))).toBe('system');
  });

  it('falls back to dark when the database or row is missing', () => {
    const dir = tempDir();
    expect(readPersistedThemePreference(join(dir, 'missing.db'))).toBe('dark');

    const empty = join(dir, 'empty.db');
    openSettingsDb(empty).close();
    expect(readPersistedThemePreference(empty)).toBe('dark');
  });

  it('reads a light theme while the server holds a WAL connection open', () => {
    const file = join(tempDir(), 'tuffcode.db');
    const server = openSettingsDb(file);
    server
      .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('theme', JSON.stringify('light'), new Date().toISOString());
    try {
      expect(readPersistedThemePreference(file)).toBe('light');
    } finally {
      server.close();
    }
  });

  it('falls back to dark when the stored value is not a theme', () => {
    expect(readPersistedThemePreference(writeTheme(tempDir(), 'blue'))).toBe('dark');
  });
});

describe('handleSystemThemeUpdate', () => {
  /** Drives the same sequence the `nativeTheme` updated listener runs in main.ts. */
  function driveUpdate(preference: Theme, shouldUseDarkColors: boolean) {
    const { target, overlays, backgrounds } = createTarget();
    const sent: string[] = [];
    const updated = (): void => {
      const resolved = handleSystemThemeUpdate(preference, { shouldUseDarkColors });
      if (resolved === null) return;
      applyThemeChrome(target, resolved);
      sent.push(resolved);
    };
    return { updated, overlays, backgrounds, sent };
  }

  it('repaints to light and notifies the renderer when the OS flips under system', () => {
    const { updated, overlays, backgrounds, sent } = driveUpdate('system', false);

    updated();

    expect(overlays).toEqual([
      { color: '#f4f4f5', symbolColor: '#18181b', height: TITLE_BAR_HEIGHT },
    ]);
    expect(backgrounds).toEqual(['#ffffff']);
    expect(sent).toEqual(['light']);
  });

  it('repaints to dark when the OS flips the other way', () => {
    const { updated, overlays, backgrounds, sent } = driveUpdate('system', true);

    updated();

    expect(overlays).toEqual([
      { color: '#01000000', symbolColor: '#f8fafc', height: TITLE_BAR_HEIGHT },
    ]);
    expect(backgrounds).toEqual(['#000000']);
    expect(sent).toEqual(['dark']);
  });

  it('leaves an explicit dark or light preference untouched', () => {
    for (const preference of ['light', 'dark'] as const) {
      const { updated, overlays, backgrounds, sent } = driveUpdate(preference, true);
      updated();
      expect(overlays).toEqual([]);
      expect(backgrounds).toEqual([]);
      expect(sent).toEqual([]);
    }
  });
});
