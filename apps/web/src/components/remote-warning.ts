import type { RemoteStatus } from '@tuffcode/contracts';
import type { RpcRequester } from '../store/app-store';

/** The parts of a failed bind the banner names. */
export interface RemoteBindAlert {
  host: string;
  port: number;
  message: string;
}

/**
 * Only a `remote-bind-failed` outcome claims the listener is down. A different code
 * describes something else, so it must never render this banner.
 */
export function remoteBindAlert(status: RemoteStatus | null): RemoteBindAlert | null {
  const error = status?.lastError;
  if (error === null || error === undefined || error.code !== 'remote-bind-failed') return null;
  return { host: error.host, port: error.port, message: error.message };
}

/** The message plus the two actions a busy or wrong address calls for. */
export function remoteBindAlertText(alert: RemoteBindAlert): string {
  return (
    `${alert.message} Change the bind address or port above, ` +
    `or check that port ${alert.port} is free.`
  );
}

/**
 * Reads the listener's last outcome. `server.warning` is live only, so this mount read
 * is what keeps a reload from hiding a bind failure that already happened.
 */
export async function loadRemoteStatus(
  rpc: RpcRequester,
  apply: (status: RemoteStatus) => void,
): Promise<void> {
  try {
    apply(await rpc.request('remote.status', {}));
  } catch {
    // A paired phone is denied listener state and cannot change the setting either.
  }
}
