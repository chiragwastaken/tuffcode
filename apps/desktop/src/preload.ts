import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import {
  BOOTSTRAP_CHANNEL,
  BROWSER_VIEW_BOUNDS_CHANNEL,
  BROWSER_VIEW_CLEAR_COOKIES_CHANNEL,
  BROWSER_VIEW_DECIDE_CHANNEL,
  BROWSER_VIEW_DENIED_CHANNEL,
  BROWSER_VIEW_DEVTOOLS_CHANNEL,
  BROWSER_VIEW_NAVIGATE_CHANNEL,
  BROWSER_VIEW_OBSCURED_CHANNEL,
  BROWSER_VIEW_APPROVAL_CHANNEL,
  BROWSER_VIEW_POLICY_CHANNEL,
  BROWSER_VIEW_STATE_CHANNEL,
  CHECK_UPDATES_CHANNEL,
  KEEP_AWAKE_CHANNEL,
  MENU_ACTION_CHANNEL,
  NOTIFY_CHANNEL,
  NOTIFY_TEST_CHANNEL,
  OPEN_EXTERNAL_CHANNEL,
  PICK_FILE_CHANNEL,
  PICK_FOLDER_CHANNEL,
  SET_THEME_CHANNEL,
  TRAY_STATE_CHANNEL,
  TRAY_STOP_ALL_CHANNEL,
  WINDOW_CLOSE_CHANNEL,
  WINDOW_MINIMIZE_CHANNEL,
  WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
  SYSTEM_THEME_CHANNEL,
  parseBrowserApprovalRequest,
  type BrowserApprovalDecision,
  type BrowserPolicyState,
  type NotifyRequest,
  type TrayReport,
  type NotifyTestResult,
  type PickFileRequest,
  type BootstrapInfo,
  type BrowserViewState,
  type TuffcodeBridge,
  type UpdateCheckOutcome,
} from './bridge';

const bridge: TuffcodeBridge = {
  getBootstrap: (): Promise<BootstrapInfo> => ipcRenderer.invoke(BOOTSTRAP_CHANNEL),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke(PICK_FOLDER_CHANNEL),
  pickFile: (request: PickFileRequest): Promise<string | null> =>
    ipcRenderer.invoke(PICK_FILE_CHANNEL, request),
  /**
   * The filesystem path behind a picked or dropped File. Electron 32 removed `File.path`,
   * so this is the only way a renderer can name a file it did not create itself.
   */
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  notify: (request: NotifyRequest): void => ipcRenderer.send(NOTIFY_CHANNEL, request),
  notifyTest: (request: NotifyRequest): Promise<NotifyTestResult> =>
    ipcRenderer.invoke(NOTIFY_TEST_CHANNEL, request),
  setKeepAwake: (on: boolean): void => ipcRenderer.send(KEEP_AWAKE_CHANNEL, on === true),
  openExternal: (url: string): void => ipcRenderer.send(OPEN_EXTERNAL_CHANNEL, url),
  checkForUpdates: (): Promise<UpdateCheckOutcome> => ipcRenderer.invoke(CHECK_UPDATES_CHANNEL),
  onMenuAction: (callback: (action: string) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, action: unknown): void => {
      if (typeof action === 'string') callback(action);
    };
    ipcRenderer.on(MENU_ACTION_CHANNEL, listener);
    return () => {
      ipcRenderer.removeListener(MENU_ACTION_CHANNEL, listener);
    };
  },
  setTheme: (kind: 'dark' | 'light'): void => {
    // The renderer owns `dataset.theme`; the main process only needs the base scheme.
    ipcRenderer.send(SET_THEME_CHANNEL, kind);
  },
  minimizeWindow: (): Promise<void> => ipcRenderer.invoke(WINDOW_MINIMIZE_CHANNEL),
  toggleMaximizeWindow: (): Promise<void> => ipcRenderer.invoke(WINDOW_TOGGLE_MAXIMIZE_CHANNEL),
  closeWindow: (): Promise<void> => ipcRenderer.invoke(WINDOW_CLOSE_CHANNEL),
  reportTrayState: (report: TrayReport): void => {
    ipcRenderer.send(TRAY_STATE_CHANNEL, report);
  },
  onTrayStopAll: (callback: (threadIds: string[]) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, raw: unknown): void => {
      if (!Array.isArray(raw)) return;
      callback(raw.filter((id): id is string => typeof id === 'string'));
    };
    ipcRenderer.on(TRAY_STOP_ALL_CHANNEL, listener);
    return () => {
      ipcRenderer.removeListener(TRAY_STOP_ALL_CHANNEL, listener);
    };
  },
  onSystemThemeChange: (callback: (theme: 'dark' | 'light') => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, theme: unknown): void => {
      if (theme === 'dark' || theme === 'light') callback(theme);
    };
    ipcRenderer.on(SYSTEM_THEME_CHANNEL, listener);
    return () => {
      ipcRenderer.removeListener(SYSTEM_THEME_CHANNEL, listener);
    };
  },
  browserView: {
    navigate: (url: string): void => ipcRenderer.send(BROWSER_VIEW_NAVIGATE_CHANNEL, url),
    setBounds: (bounds): void => ipcRenderer.send(BROWSER_VIEW_BOUNDS_CHANNEL, bounds),
    setObscured: (obscured: boolean): void =>
      ipcRenderer.send(BROWSER_VIEW_OBSCURED_CHANNEL, obscured === true),
    openDevTools: (): void => ipcRenderer.send(BROWSER_VIEW_DEVTOOLS_CHANNEL),
    getState: (): Promise<BrowserViewState | null> =>
      ipcRenderer.invoke(BROWSER_VIEW_STATE_CHANNEL),
    onDenied: (callback: (denial: string) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, denial: unknown): void => {
        if (typeof denial === 'string') callback(denial);
      };
      ipcRenderer.on(BROWSER_VIEW_DENIED_CHANNEL, listener);
      return () => {
        ipcRenderer.removeListener(BROWSER_VIEW_DENIED_CHANNEL, listener);
      };
    },
    setPolicy: (policy: BrowserPolicyState): void =>
      ipcRenderer.send(BROWSER_VIEW_POLICY_CHANNEL, policy),
    decideApproval: (
      origin: string,
      decision: BrowserApprovalDecision,
      remember: boolean,
    ): void => {
      ipcRenderer.send(BROWSER_VIEW_DECIDE_CHANNEL, { origin, decision, remember });
    },
    clearCookies: (): Promise<void> => ipcRenderer.invoke(BROWSER_VIEW_CLEAR_COOKIES_CHANNEL),
    onApproval: (callback): (() => void) => {
      const listener = (_event: IpcRendererEvent, raw: unknown): void => {
        const request = parseBrowserApprovalRequest(raw);
        if (request !== null) callback(request);
      };
      ipcRenderer.on(BROWSER_VIEW_APPROVAL_CHANNEL, listener);
      return () => {
        ipcRenderer.removeListener(BROWSER_VIEW_APPROVAL_CHANNEL, listener);
      };
    },
  },
};

contextBridge.exposeInMainWorld('tuffcode', bridge);
