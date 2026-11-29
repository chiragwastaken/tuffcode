import { z } from 'zod';
import type { EventBus } from '../events.js';
import type { RpcHandler, RpcHandlers } from '../rpc.js';
import type { Browser } from './bridge.js';

const TakeoverParams = z.object({ threadId: z.string(), active: z.boolean() });

/**
 * The lease is server state, so the desktop and a paired phone read the same value.
 * `browser.get` is read only; `browser.takeover` writes the lease and broadcasts it.
 */
export function createBrowserRpcHandlers(input: {
  browser: Browser;
  bus: EventBus;
}): RpcHandlers {
  const handlers = new Map<string, RpcHandler>();
  handlers.set('browser.get', () => ({ takeover: input.browser.isTakenOver() }));
  handlers.set('browser.takeover', (params) => {
    const { threadId, active } = TakeoverParams.parse(params);
    input.browser.setTakeover(active);
    input.bus.emit({
      kind: 'event',
      type: 'browser.takeover',
      threadId,
      payload: { threadId, active },
    });
    return { takeover: input.browser.isTakenOver() };
  });
  return handlers;
}
