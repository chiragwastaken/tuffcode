import type { RpcParams } from '@tuffcode/contracts';
import type { RpcHandler, RpcHandlers } from '../rpc.js';
import type { Runner } from './runner.js';

export interface RunnerHandlerDeps {
  runner: Runner;
}

/**
 * RPC handlers for turns. `threads.send` returns the turn id as soon as the row
 * exists; the run streams over the event bus, so this handler never awaits a turn.
 */
export function createRunnerHandlers(deps: RunnerHandlerDeps): RpcHandlers {
  const handlers = new Map<string, RpcHandler>();
  handlers.set('threads.send', (params) => {
    const { id, text, attachments } = params as RpcParams<'threads.send'>;
    return deps.runner.send(id, text, attachments ?? []);
  });
  handlers.set('threads.interrupt', async (params) => {
    const { id } = params as RpcParams<'threads.interrupt'>;
    await deps.runner.interrupt(id);
    return {};
  });
  handlers.set('threads.sendNow', async (params) => {
    const { id } = params as RpcParams<'threads.sendNow'>;
    return deps.runner.sendNow(id);
  });
  handlers.set('threads.steer', (params) => {
    const { id, turnId, text } = params as RpcParams<'threads.steer'>;
    // The runner answers with ids; the RPC result also carries the `accepted` literal
    // the contract requires, and dispatch validates the whole frame.
    return { accepted: true as const, ...deps.runner.steer(id, turnId, text) };
  });
  handlers.set('threads.steerCancel', (params) => {
    const { id, turnId, steerId } = params as RpcParams<'threads.steerCancel'>;
    deps.runner.steerCancel(id, turnId, steerId);
    return {};
  });
  handlers.set('threads.active', (params) => {
    const { threadId } = params as RpcParams<'threads.active'>;
    return { turnId: deps.runner.activeTurn(threadId) };
  });
  handlers.set('threads.approve', async (params) => {
    const { threadId, approvalId, decision } = params as RpcParams<'threads.approve'>;
    await deps.runner.approve(threadId, approvalId, decision);
    return {};
  });
  return handlers;
}
