import type { ServerEvent } from '@tuffcode/contracts';
import { invalidateProviderModels } from './components/models/use-provider-models';
import {
  clearRemoteWarningOnSettingsChange,
  publishRemoteWarning,
} from './components/RemoteWarningBanner';
import { applyAppearance, applyTheme } from './components/settings/appearance';
import type { RpcClient } from './rpc/client';
import { useAppStore } from './store/app-store';

/**
 * The device-local handler for server events. `RpcClient` already withholds a
 * peer-tagged frame from default listeners; the scope check stays next to these
 * global writes so the handler is safe even if it is called directly. A peer-scoped
 * surface subscribes with `{ peerScoped: true }` and keys on `peerId` itself.
 */
export function applyGlobalEvent(event: ServerEvent, client?: RpcClient): void {
  if (event.peerId !== undefined) return;
  const state = useAppStore.getState();
  if (event.type === 'thread.updated') {
    state.upsertThread(event.payload);
  } else if (event.type === 'settings.updated') {
    const previousRemote = state.settings?.remote;
    state.setSettings(event.payload);
    applyTheme(event.payload.theme);
    applyAppearance(event.payload);
    // A listener that was reconfigured or turned off resolves the old failure, and a
    // failed reconfigure emits its own fresh warning, so clearing cannot hide one.
    clearRemoteWarningOnSettingsChange(previousRemote, event.payload.remote);
  } else if (event.type === 'providers.updated') {
    useAppStore.setState({ providers: event.payload });
    // A saved provider, the config tool, or `/reload` can change the stored model
    // rows. An open picker must not keep the list it cached before that.
    if (client) void invalidateProviderModels(client);
  } else if (event.type === 'server.warning') {
    // The banner store keeps the warning even before React mounts, and replays of
    // boot-time failures arrive here as ordinary warning frames.
    publishRemoteWarning(event.payload);
  }
}
