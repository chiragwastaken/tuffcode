import { describe, expect, it } from 'vitest';
import {
  PHONE_ACTION_IDS,
  PHONE_BLOCKED_ACTIONS,
  actionUnavailableReason,
} from '../../../apps/web/src/components/actions.js';
import { PHONE_SURFACE_METHODS, REMOTE_ALLOWED_METHODS } from './remote-policy.js';

/**
 * The phone surface is a subset of what a paired device may call. This is the guard
 * against the two lists drifting: a control added to a phone panel has to name its
 * method here, and the allowlist has to grant it on purpose.
 */
describe('phone surface allowlist', () => {
  it('only names methods a paired device may call', () => {
    const denied = PHONE_SURFACE_METHODS.filter(
      (method) => REMOTE_ALLOWED_METHODS[method] !== true,
    );
    expect(denied).toEqual([]);
  });

  it('keeps write methods off the allowlist', () => {
    for (const method of [
      'commands.run',
      'checkpoints.create',
      'threads.delete',
      'git.status',
      'council.start',
    ]) {
      expect(REMOTE_ALLOWED_METHODS[method], method).toBeUndefined();
    }
  });

  it('does not offer a phone action whose method is desktop only', () => {
    for (const action of PHONE_BLOCKED_ACTIONS) {
      expect(PHONE_ACTION_IDS, action).not.toContain(action);
    }
    expect(PHONE_BLOCKED_ACTIONS).toContain('thread.delete');
    expect(REMOTE_ALLOWED_METHODS['threads.delete']).toBeUndefined();
    // The model catalog can persist a refresh and fetch with the provider key, so a
    // phone may not call it; the picker is hidden instead.
    expect(REMOTE_ALLOWED_METHODS['providers.models']).toBeUndefined();
  });

  it('refuses thread delete for a remote principal', () => {
    const thread = {
      id: 'thr_1',
      projectId: 'prj_1',
      parentThreadId: null,
      title: 't',
      providerId: 'prv_1',
      modelId: 'm',
      executionMode: 'work',
      permissionMode: 'ask',
      worktreePath: '/w',
      branch: null,
      baseBranch: 'main',
      status: 'idle',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const context = {
      rpc: { request: async () => ({}) },
      clipboard: { writeText: async () => undefined },
      notify: { success: () => undefined, error: () => undefined },
      store: {
        upsertThread: () => undefined,
        removeThread: () => undefined,
        removeMessage: () => undefined,
      },
      thread,
      remote: true,
    } as unknown as Parameters<typeof actionUnavailableReason>[1];
    expect(actionUnavailableReason('thread.delete', context)).toBe('Desktop only');
  });
});
