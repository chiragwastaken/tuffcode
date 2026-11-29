import {
  DEFAULT_REMOTE_SETTINGS,
  DEFAULT_SETTINGS,
  type RemoteStatus,
  type Settings,
} from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { createAppStore, type RpcRequester, type ServerWarningInput } from '../store/app-store';
import { loadRemoteStatus, remoteBindAlert, remoteBindAlertText } from './remote-warning';

const BIND_MESSAGE =
  'Remote access could not listen on 0.0.0.0:4310 (listen EADDRINUSE: address already in use ' +
  '0.0.0.0:4310). The desktop stays on loopback.';

function failedStatus(): RemoteStatus {
  return {
    listening: null,
    lastError: {
      code: 'remote-bind-failed',
      message: BIND_MESSAGE,
      host: '0.0.0.0',
      port: 4310,
      at: '2026-11-29T10:00:00.000Z',
    },
  };
}

function settings(
  remote: Partial<Settings['remote']> = {},
  overrides: Partial<Settings> = {},
): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...overrides,
    remote: {
      ...DEFAULT_REMOTE_SETTINGS,
      enabled: true,
      bindHost: '0.0.0.0',
      port: 4310,
      ...remote,
    },
  };
}

function requester(status: RemoteStatus): RpcRequester {
  return { request: () => Promise.resolve(status) } as unknown as RpcRequester;
}

describe('remoteBindAlert', () => {
  it('reads the host and port from a bind failure and names the port in the text', () => {
    const alert = remoteBindAlert(failedStatus());
    expect(alert).toEqual({ host: '0.0.0.0', port: 4310, message: BIND_MESSAGE });
    if (alert === null) throw new Error('expected an alert');
    expect(remoteBindAlertText(alert)).toContain('4310');
    expect(remoteBindAlertText(alert)).toContain('Change the bind address or port');
    expect(remoteBindAlertText(alert)).toContain('is free');
  });

  it('renders nothing for a missing status, a clean status, or a different code', () => {
    expect(remoteBindAlert(null)).toBeNull();
    expect(remoteBindAlert({ listening: null, lastError: null })).toBeNull();
    expect(
      remoteBindAlert({
        listening: null,
        lastError: { ...failedStatus().lastError!, code: 'remote-reconfigure-failed' },
      }),
    ).toBeNull();
  });
});

describe('remote bind state', () => {
  it('shows the banner on a fresh mount with no event history', async () => {
    const store = createAppStore();
    expect(store.getState().remoteStatus).toBeNull();

    // The reload case: the only source is the mount read, not a replayed warning.
    await loadRemoteStatus(requester(failedStatus()), (next) =>
      store.getState().setRemoteStatus(next),
    );

    const alert = remoteBindAlert(store.getState().remoteStatus);
    expect(alert).toEqual({ host: '0.0.0.0', port: 4310, message: BIND_MESSAGE });
  });

  it('ignores the read when the principal is denied it', async () => {
    const store = createAppStore();
    const denied = {
      request: () => Promise.reject(new Error('a paired device cannot call remote.status')),
    } as unknown as RpcRequester;

    await loadRemoteStatus(denied, (next) => store.getState().setRemoteStatus(next));

    expect(store.getState().remoteStatus).toBeNull();
  });

  it('sets the banner from a remote-bind-failed warning with the host and port', () => {
    const store = createAppStore();
    const warning: ServerWarningInput = {
      message: BIND_MESSAGE,
      code: 'remote-bind-failed',
      host: '0.0.0.0',
      port: 4310,
    };

    store.getState().applyServerWarning(warning);

    expect(remoteBindAlert(store.getState().remoteStatus)).toEqual({
      host: '0.0.0.0',
      port: 4310,
      message: BIND_MESSAGE,
    });
  });

  it('does not claim the listener is down for a warning with a different code', () => {
    const store = createAppStore();

    store.getState().applyServerWarning({
      message: 'Remote access could not be reconfigured: boom',
      code: 'remote-reconfigure-failed',
      host: '0.0.0.0',
      port: 4310,
    });

    expect(store.getState().remoteStatus).toBeNull();
    expect(remoteBindAlert(store.getState().remoteStatus)).toBeNull();
  });

  it('clears a failure when a settings update disables remote', () => {
    const store = createAppStore();
    store.setState({ settings: settings(), remoteStatus: failedStatus() });

    store.getState().setSettings(settings({ enabled: false }));

    expect(store.getState().remoteStatus).toBeNull();
  });

  it('clears a failure when the listener settings change, keeping it otherwise', () => {
    const store = createAppStore();
    store.setState({ settings: settings(), remoteStatus: failedStatus() });

    store.getState().setSettings(settings({}, { theme: 'light' }));
    expect(store.getState().remoteStatus).not.toBeNull();

    // A new bind attempt invalidates the old outcome until `remote.status` reports it.
    store.getState().setSettings(settings({ port: 5000 }));
    expect(store.getState().remoteStatus).toBeNull();
  });

  it('clears a failure when a later status reports a live listener', () => {
    const store = createAppStore();
    store.setState({ remoteStatus: failedStatus() });

    store
      .getState()
      .setRemoteStatus({ listening: { host: '0.0.0.0', port: 4310 }, lastError: null });

    expect(remoteBindAlert(store.getState().remoteStatus)).toBeNull();
  });
});
