import { Menu, Tray, nativeImage, type MenuItemConstructorOptions, type NativeImage } from 'electron';

/**
 * What the renderer reports for the tray: running thread ids and three booleans. The
 * tray never needs a path, a URL or a secret, so none can leak into the menu.
 */
export interface TrayState {
  runningThreadIds: readonly string[];
  keepInTray: boolean;
  remoteEnabled: boolean;
  awaitingApproval: boolean;
}

/** Used until the renderer reports, so the menu is never empty. */
export const EMPTY_TRAY_STATE: TrayState = {
  runningThreadIds: [],
  keepInTray: true,
  remoteEnabled: false,
  awaitingApproval: false,
};

export type TrayCommand = 'open' | 'copy-pairing' | 'stop-all' | 'quit';

export type TrayMenuItem =
  | { kind: 'separator' }
  | { kind: 'status'; label: string }
  | { kind: 'action'; label: string; enabled: boolean; command: TrayCommand };

export interface TrayActions {
  open(): void;
  copyPairingLink(): void;
  stopAllRuns(threadIds: readonly string[]): void;
  quit(): void;
}

export interface TrayHandle {
  update(state: TrayState): void;
  destroy(): void;
}

export interface CreateTrayOptions extends TrayActions {
  icon: string | NativeImage;
  initial: TrayState;
}

/** Tooltip: the run count, plus approval and remote state when they apply. */
export function trayTooltip(state: TrayState): string {
  const running = state.runningThreadIds.length;
  const parts = [running === 0 ? 'Tuffcode: no active runs' : `Tuffcode: ${running} running`];
  if (state.awaitingApproval) parts.push('approval needed');
  if (state.remoteEnabled) parts.push('remote on');
  return parts.join(', ');
}

/** The menu model, kept pure so tests do not need Electron. */
export function trayMenu(state: TrayState): TrayMenuItem[] {
  const running = state.runningThreadIds.length;
  return [
    { kind: 'action', label: 'Open Tuffcode', enabled: true, command: 'open' },
    { kind: 'separator' },
    { kind: 'status', label: state.remoteEnabled ? 'Remote: on' : 'Remote: off' },
    {
      kind: 'action',
      label: 'Copy pairing link',
      enabled: state.remoteEnabled,
      command: 'copy-pairing',
    },
    {
      kind: 'action',
      label: running === 0 ? 'Stop all runs' : `Stop all runs (${running})`,
      enabled: running > 0,
      command: 'stop-all',
    },
    { kind: 'separator' },
    { kind: 'action', label: 'Quit Tuffcode', enabled: true, command: 'quit' },
  ];
}

/** True when two reports would render the same tray, so the menu can be left alone. */
export function sameTrayState(left: TrayState, right: TrayState): boolean {
  return (
    left.keepInTray === right.keepInTray &&
    left.remoteEnabled === right.remoteEnabled &&
    left.awaitingApproval === right.awaitingApproval &&
    left.runningThreadIds.length === right.runningThreadIds.length &&
    left.runningThreadIds.every((id, index) => id === right.runningThreadIds[index])
  );
}

function menuTemplate(
  state: TrayState,
  actions: TrayActions,
): MenuItemConstructorOptions[] {
  return trayMenu(state).map((item): MenuItemConstructorOptions => {
    if (item.kind === 'separator') return { type: 'separator' };
    if (item.kind === 'status') return { label: item.label, enabled: false };
    return {
      label: item.label,
      enabled: item.enabled,
      click: () => {
        switch (item.command) {
          case 'open':
            actions.open();
            return;
          case 'copy-pairing':
            actions.copyPairingLink();
            return;
          case 'stop-all':
            actions.stopAllRuns(state.runningThreadIds);
            return;
          case 'quit':
            actions.quit();
        }
      },
    };
  });
}

/** Creates the tray icon and keeps its tooltip and menu in sync with the report. */
export function createTray(options: CreateTrayOptions): TrayHandle {
  const image =
    typeof options.icon === 'string' ? nativeImage.createFromPath(options.icon) : options.icon;
  if (image.isEmpty()) throw new Error('the tray icon could not be loaded');
  const tray = new Tray(image);
  let state = options.initial;

  const render = (): void => {
    tray.setToolTip(trayTooltip(state));
    tray.setContextMenu(Menu.buildFromTemplate(menuTemplate(state, options)));
  };

  render();

  return {
    update(next) {
      if (sameTrayState(state, next)) return;
      state = next;
      render();
    },
    destroy() {
      tray.destroy();
    },
  };
}
