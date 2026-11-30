import type { MenuItemConstructorOptions } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_TRAY_STATE,
  createTray,
  sameTrayState,
  trayMenu,
  trayTooltip,
  type TrayState,
} from './tray';

const electron = vi.hoisted(() => {
  const tray = { setToolTip: vi.fn(), setContextMenu: vi.fn(), destroy: vi.fn() };
  return {
    tray,
    Tray: vi.fn(function TrayMock() {
      return tray;
    }),
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => template),
    createFromPath: vi.fn((): { isEmpty(): boolean } => ({ isEmpty: () => false })),
  };
});

vi.mock('electron', () => ({
  Tray: electron.Tray,
  Menu: { buildFromTemplate: electron.buildFromTemplate },
  nativeImage: { createFromPath: electron.createFromPath },
}));

function state(overrides: Partial<TrayState> = {}): TrayState {
  return { ...EMPTY_TRAY_STATE, ...overrides };
}

function lastTemplate(): MenuItemConstructorOptions[] {
  const latest = electron.buildFromTemplate.mock.calls.at(-1);
  if (latest === undefined) throw new Error('no menu was built');
  return latest[0];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('trayTooltip', () => {
  it('starts neutral and reports runs, approvals and remote state', () => {
    expect(trayTooltip(state())).toBe('Tuffcode: no active runs');
    expect(trayTooltip(state({ runningThreadIds: ['thr_a', 'thr_b'] }))).toBe(
      'Tuffcode: 2 running',
    );
    expect(
      trayTooltip(state({ runningThreadIds: ['thr_a'], awaitingApproval: true, remoteEnabled: true })),
    ).toBe('Tuffcode: 1 running, approval needed, remote on');
  });
});

describe('trayMenu', () => {
  it('keeps Open, Remote status and Quit available with no report', () => {
    const items = trayMenu(state());
    expect(items.flatMap((item) => (item.kind === 'separator' ? [] : [item.label]))).toEqual([
      'Open Tuffcode',
      'Remote: off',
      'Copy pairing link',
      'Stop all runs',
      'Quit Tuffcode',
    ]);
    const copy = items.find((item) => item.kind === 'action' && item.command === 'copy-pairing');
    const stop = items.find((item) => item.kind === 'action' && item.command === 'stop-all');
    expect(copy).toMatchObject({ enabled: false });
    expect(stop).toMatchObject({ enabled: false, label: 'Stop all runs' });
  });

  it('enables the remote and stop actions from the report', () => {
    const items = trayMenu(
      state({ remoteEnabled: true, runningThreadIds: ['thr_a', 'thr_b', 'thr_c'] }),
    );
    expect(items.find((item) => item.kind === 'status')).toMatchObject({ label: 'Remote: on' });
    expect(
      items.find((item) => item.kind === 'action' && item.command === 'copy-pairing'),
    ).toMatchObject({ enabled: true });
    expect(
      items.find((item) => item.kind === 'action' && item.command === 'stop-all'),
    ).toMatchObject({ enabled: true, label: 'Stop all runs (3)' });
  });
});

describe('sameTrayState', () => {
  it('compares ids in order and every boolean', () => {
    expect(sameTrayState(state(), state())).toBe(true);
    expect(sameTrayState(state(), state({ keepInTray: false }))).toBe(false);
    expect(sameTrayState(state(), state({ remoteEnabled: true }))).toBe(false);
    expect(sameTrayState(state(), state({ awaitingApproval: true }))).toBe(false);
    expect(sameTrayState(state({ runningThreadIds: ['a', 'b'] }), state({ runningThreadIds: ['a'] }))).toBe(false);
    expect(sameTrayState(state({ runningThreadIds: ['a', 'b'] }), state({ runningThreadIds: ['b', 'a'] }))).toBe(false);
    expect(sameTrayState(state({ runningThreadIds: ['a'] }), state({ runningThreadIds: ['a'] }))).toBe(true);
  });
});

describe('createTray', () => {
  function actions() {
    return {
      open: vi.fn(),
      copyPairingLink: vi.fn(),
      stopAllRuns: vi.fn(),
      quit: vi.fn(),
    };
  }

  it('renders on creation and only rebuilds when the report changes', () => {
    const handle = createTray({ icon: '/icons/tray.png', initial: state(), ...actions() });
    expect(electron.createFromPath).toHaveBeenCalledWith('/icons/tray.png');
    expect(electron.tray.setToolTip).toHaveBeenCalledWith('Tuffcode: no active runs');
    expect(electron.buildFromTemplate).toHaveBeenCalledTimes(1);

    handle.update(state({ runningThreadIds: ['thr_a'] }));
    expect(electron.buildFromTemplate).toHaveBeenCalledTimes(2);
    expect(electron.tray.setToolTip).toHaveBeenLastCalledWith('Tuffcode: 1 running');

    handle.update(state({ runningThreadIds: ['thr_a'] }));
    expect(electron.buildFromTemplate).toHaveBeenCalledTimes(2);

    handle.destroy();
    expect(electron.tray.destroy).toHaveBeenCalledTimes(1);
  });

  it('routes the menu actions', () => {
    const spies = actions();
    const handle = createTray({
      icon: '/icons/tray.png',
      initial: state({ runningThreadIds: ['thr_a'], remoteEnabled: true }),
      ...spies,
    });
    const template = lastTemplate();
    const click = (label: string): void => {
      template.find((item) => item.label === label)?.click?.(null as never, undefined, null as never);
    };

    click('Open Tuffcode');
    click('Copy pairing link');
    click('Stop all runs (1)');
    click('Quit Tuffcode');
    expect(spies.open).toHaveBeenCalledTimes(1);
    expect(spies.copyPairingLink).toHaveBeenCalledTimes(1);
    expect(spies.stopAllRuns).toHaveBeenCalledWith(['thr_a']);
    expect(spies.quit).toHaveBeenCalledTimes(1);
    handle.destroy();
  });

  it('refuses an empty icon image', () => {
    electron.createFromPath.mockReturnValueOnce({ isEmpty: () => true });
    expect(() => createTray({ icon: '/missing.png', initial: state(), ...actions() })).toThrow(
      /tray icon/,
    );
  });
});
