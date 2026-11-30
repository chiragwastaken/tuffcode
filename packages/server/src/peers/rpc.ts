import type { RpcParams } from '@tuffcode/contracts';
import type { RpcHandler, RpcHandlers } from '../rpc.js';
import type { PeersService } from './service.js';

/**
 * Peer methods are deliberately absent from `REMOTE_ALLOWED_METHODS`: pairing a
 * server, reading its links and relaying its threads stay on the desktop, so a
 * paired phone can never reach a second machine through this one.
 */
export function createPeerHandlers(peers: PeersService): RpcHandlers {
  const handlers = new Map<string, RpcHandler>();
  handlers.set('peers.add', (params) => peers.add(params as RpcParams<'peers.add'>));
  handlers.set('peers.list', () => peers.list());
  handlers.set('peers.remove', async (params) => {
    await peers.remove((params as RpcParams<'peers.remove'>).id);
    return {};
  });
  handlers.set('peers.threads', (params) =>
    peers.threads((params as RpcParams<'peers.threads'>).id),
  );
  return handlers;
}
