import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import { MENU_ACTION_CHANNEL } from './bridge';
import { TITLE_BAR_HEIGHT } from './theme';

export const SETTINGS_MENU_ACTION = 'settings';

/**
 * Shows the application menu below the title strip. A frameless Linux window has no
 * native menu bar, so this is the reachable path for a keyboard menu request.
 */
export function popupApplicationMenu(window: BrowserWindow): void {
  const menu = Menu.getApplicationMenu();
  if (menu === null) return;
  menu.popup({ window, x: 0, y: TITLE_BAR_HEIGHT, sourceType: 'keyboard' });
}

/** Builds the application menu and installs it globally. */
export function createApplicationMenu(window: BrowserWindow): Menu {
  const isMac = process.platform === 'darwin';

  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Settings',
          accelerator: 'CmdOrCtrl+,',
          click: () => window.webContents.send(MENU_ACTION_CHANNEL, SETTINGS_MENU_ACTION),
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => window.webContents.reload(),
        },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  return menu;
}
