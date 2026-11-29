import { useEffect } from 'react';
import { useRpc } from '../rpc/rpc-context';
import { useAppStore } from '../store/app-store';
import { InlineAlert } from './settings/inline-alert';
import { loadRemoteStatus, remoteBindAlert, remoteBindAlertText } from './remote-warning';

/**
 * A failed remote bind stays visible while the settings screen is open, including when
 * the failure happened before this window loaded. The event is not the state source.
 */
export function RemoteWarningBanner() {
  const rpc = useRpc();
  const status = useAppStore((state) => state.remoteStatus);

  useEffect(() => {
    void loadRemoteStatus(rpc, (next) => useAppStore.getState().setRemoteStatus(next));
  }, [rpc]);

  const alert = remoteBindAlert(status);
  if (alert === null) return null;
  return (
    <InlineAlert className="px-3 py-2.5 text-sm leading-6">
      {remoteBindAlertText(alert)}
    </InlineAlert>
  );
}
