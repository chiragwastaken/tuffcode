import type { RpcParams } from '@tuffcode/contracts';
import type { Repos } from '../db/repos/index.js';
import { notFound } from '../errors.js';
import type { RpcHandler, RpcHandlers } from '../rpc.js';
import type { Runner } from '../runner/runner.js';
import { offeredToolOptions, turnToolPolicyFor } from '../runner/turn-options.js';
import { getThread } from '../threads.js';
import { planPrompt } from './service.js';

export interface PromptHandlerDeps {
  repos: Repos;
  /** The live runner, so a preview matches the cached session's actual tools. */
  runner?: Pick<Runner, 'serverToolsFor'>;
}

/**
 * `prompt.preview` runs the same planner as `threads.send`, so the sections and token
 * counts shown in the UI cannot drift from the assembled turn. When a session is
 * cached, its server tools narrow the policy exactly as the runner does; without one,
 * the preview falls back to the policy alone.
 */
export function createPromptHandlers(deps: PromptHandlerDeps): RpcHandlers {
  const handlers = new Map<string, RpcHandler>();
  handlers.set('prompt.preview', (params) => {
    const { threadId, message } = params as RpcParams<'prompt.preview'>;
    const thread = getThread(deps.repos, threadId);
    const project = deps.repos.projects.get(thread.projectId);
    if (project === undefined) throw notFound('project not found');
    const settings = deps.repos.settings.get();
    const policy = turnToolPolicyFor(deps.repos, thread, settings).toolOptions;
    const serverTools = deps.runner?.serverToolsFor(thread.id);
    const { assembly, brain } = planPrompt(deps.repos, {
      thread,
      project,
      message,
      settings,
      toolOptions:
        serverTools === undefined ? policy : offeredToolOptions(policy, serverTools),
    });
    return {
      sections: assembly.sections,
      total: assembly.total,
      injectedIds: brain.injectedIds,
      injectionReasons: brain.reasons,
    };
  });
  return handlers;
}
