import type { RpcParams } from '@tuffcode/contracts';
import { RpcError } from '../../errors.js';
import type { RpcHandler, RpcHandlers } from '../../rpc.js';
import type { SearchHolder } from './holder.js';

export interface SearchHandlerDeps {
  search: SearchHolder;
}

/**
 * RPC handlers for the web search key. Every result is a status or a hit count; the
 * token never appears in one, and a storage failure reports a fixed message.
 */
export function createSearchHandlers(deps: SearchHandlerDeps): RpcHandlers {
  const handlers = new Map<string, RpcHandler>();
  handlers.set('search.status', () => deps.search.status());
  handlers.set('search.setKey', async (params) => {
    const { provider, key } = params as RpcParams<'search.setKey'>;
    try {
      await deps.search.setKey(provider, key);
    } catch {
      throw new RpcError('internal', 'secret storage unavailable');
    }
    return deps.search.status();
  });
  handlers.set('search.clearKey', async (params) => {
    const { provider } = params as RpcParams<'search.clearKey'>;
    try {
      await deps.search.clearKey(provider);
    } catch {
      throw new RpcError('internal', 'secret storage unavailable');
    }
    return deps.search.status();
  });
  handlers.set('search.test', () => deps.search.test());
  return handlers;
}
