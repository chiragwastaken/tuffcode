import type { ProviderView, ServerEvent } from '@tuffcode/contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyGlobalEvent } from './global-events';
import { useAppStore } from './store/app-store';

const at = '2026-01-01T00:00:00.000Z';

function provider(id: string): ProviderView {
  return {
    id,
    kind: 'claude',
    label: id,
    config: {},
    enabled: true,
    hasSecret: false,
    createdAt: at,
    updatedAt: at,
  };
}

const localProvider = provider('prov_local');
const peerProvider = provider('prov_peer');

function providersEvent(peerId?: string): ServerEvent {
  return {
    kind: 'event',
    type: 'providers.updated',
    ...(peerId === undefined ? {} : { peerId }),
    payload: [peerProvider],
  };
}

beforeEach(() => {
  useAppStore.setState({ providers: [localProvider] });
});

describe('global event scope', () => {
  it('ignores a peer-tagged providers.updated', () => {
    applyGlobalEvent(providersEvent('peer_x'));
    expect(useAppStore.getState().providers).toEqual([localProvider]);
  });

  it('applies an untagged providers.updated', () => {
    applyGlobalEvent(providersEvent());
    expect(useAppStore.getState().providers).toEqual([peerProvider]);
  });
});
