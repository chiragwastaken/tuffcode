export interface BootstrapInfo {
  port: number;
  /** Bearer token from the desktop preload. Absent in a browser, where the socket
   * authenticates with the session cookie the served origin set. */
  token?: string;
  version: string;
  platform: string;
  /** Desktop home directory. The served bootstrap does not report it. */
  home?: string;
  /** True when a paired device opened this page, so desktop-only surfaces hide. */
  remote?: boolean;
  /** The name the paired device chose, shown in the desktop device list. */
  deviceName?: string;
}

/** The `GET /bootstrap` payload a served origin returns to a browser. */
export interface BootstrapResponse {
  port: number;
  version: string;
  platform: string;
  home?: string;
  /** Socket path on the served origin, so a proxy can move it without a rebuild. */
  wsPath: string;
  token?: string;
  remote?: boolean;
  deviceName?: string;
}

export type ConnectionStatus = 'connecting' | 'open' | 'closed' | 'protocol-error';

/** Result of one update check, mirrored from the desktop updater. */
export interface UpdateCheckOutcome {
  status: 'available' | 'current' | 'unavailable' | 'error';
  version: string | null;
  detail: string;
  checkedAt: string;
}

export interface NotifyRequest {
  title: string;
  body: string;
  /** Where a click on the notification takes the window. */
  route?: string;
  silent?: boolean;
}

/** Mirrors the desktop bridge's answer to a test notification. */
export interface NotifyTestResult {
  supported: boolean;
  shown: boolean;
  error?: string;
}

export interface BrowserViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the desktop reports about the native browser view; no page content. */
export interface BrowserViewState {
  visible: boolean;
  obscured: boolean;
  bounds: BrowserViewBounds | null;
  denial: string | null;
  approval: BrowserApprovalRequest | null;
}

/** One remembered browser-origin approval; expiry is an ISO timestamp. */
export interface BrowserPolicyApproval {
  origin: string;
  expiresAt: string;
}

/** The browser policy the pane reports from settings. */
export interface BrowserPolicyState {
  allowedOrigins: string[];
  deniedOrigins: string[];
  approvals: BrowserPolicyApproval[];
}

/** A private navigation waiting on the approval card. */
export interface BrowserApprovalRequest {
  origin: string;
  url: string;
}

export type BrowserApprovalDecision = 'allow' | 'deny';

/** Absent in a browser tab and on a paired phone, where the pane keeps the iframe. */
export interface BrowserViewBridge {
  navigate(url: string): void;
  setBounds(bounds: BrowserViewBounds): void;
  setObscured(obscured: boolean): void;
  openDevTools(): void;
  getState(): Promise<BrowserViewState | null>;
  onDenied(callback: (denial: string) => void): () => void;
  /** Absent in a preload older than this build. */
  setPolicy?(policy: BrowserPolicyState): void;
  decideApproval?(origin: string, decision: BrowserApprovalDecision, remember: boolean): void;
  clearCookies?(): Promise<void>;
  onApproval?(callback: (request: BrowserApprovalRequest) => void): () => void;
}

export interface TuffcodeBridge {
  /** Present only on the shim main.tsx installs in a served page, so bootstrap
   * resolution can tell a browser from the Electron preload. */
  browser?: boolean;
  getBootstrap(): Promise<BootstrapInfo>;
  pickFolder(): Promise<string | null>;
  onMenuAction(callback: (action: string) => void): () => void;
  setTheme(kind: 'dark' | 'light'): void;
  /** Absent when the preload predates the updater, so callers must guard. */
  checkForUpdates?(): Promise<UpdateCheckOutcome>;
  /** Round 4 additions; absent in a browser test harness, so callers must guard. */
  pickFile?(request: { title?: string; extensions: string[] }): Promise<string | null>;
  notify?(request: NotifyRequest): void;
  notifyTest?(request: NotifyRequest): Promise<NotifyTestResult>;
  setKeepAwake?(on: boolean): void;
  openExternal?(url: string): void;
  /** Absent in a browser test harness and in a preload older than this build. */
  getPathForFile?(file: File): string;
  /** The native browser dock; absent outside the desktop, so the pane falls back. */
  browserView?: BrowserViewBridge;
}
