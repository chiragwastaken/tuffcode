import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../../test-support.js';
import type { TurnUsageInput } from './turn-usage.js';

const THREAD_ID = 'thr_usage';
const TURN_ID = 'turn_usage';
const NOW = '2026-01-01T00:00:00.000Z';

describe('turn usage repo', () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
    ctx.repos.projects.add({
      id: 'prj_usage',
      name: 'usage',
      path: ctx.env.root,
      defaultBranch: 'main',
      createdAt: NOW,
    });
    ctx.repos.threads.create({
      id: THREAD_ID,
      projectId: 'prj_usage',
      parentThreadId: null,
      title: 'Usage',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: null,
      branch: null,
      baseBranch: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    ctx.repos.turns.create({
      id: TURN_ID,
      threadId: THREAD_ID,
      status: 'running',
      injectedIds: [],
      createdAt: NOW,
    });
  });

  afterEach(() => {
    ctx.dispose();
  });

  function input(overrides: Partial<TurnUsageInput> = {}): TurnUsageInput {
    return {
      turnId: TURN_ID,
      threadId: THREAD_ID,
      providerId: 'prv_test',
      modelId: 'model-x',
      inputTokens: 100,
      cachedInputTokens: 10,
      cacheWriteInputTokens: 5,
      outputTokens: 20,
      reasoningOutputTokens: 8,
      costUsd: 0.01,
      costSource: 'reported' as const,
      createdAt: NOW,
      ...overrides,
    };
  }

  it('replaces a cumulative frame instead of summing it', () => {
    ctx.repos.turnUsage.upsert(input());
    ctx.repos.turnUsage.upsert(
      input({
        inputTokens: 150,
        cachedInputTokens: 60,
        cacheWriteInputTokens: 7,
        outputTokens: 30,
        reasoningOutputTokens: 12,
        costUsd: 0.02,
        createdAt: '2026-01-01T00:00:05.000Z',
      }),
    );

    const rows = ctx.repos.turnUsage.listByThread(THREAD_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      turnId: TURN_ID,
      inputTokens: 150,
      cachedInputTokens: 60,
      cacheWriteInputTokens: 7,
      outputTokens: 30,
      reasoningOutputTokens: 12,
      costUsd: 0.02,
      createdAt: '2026-01-01T00:00:05.000Z',
    });
  });

  it('totals the thread and leaves an all-unknown cost null', () => {
    ctx.repos.turns.create({
      id: 'turn_usage_2',
      threadId: THREAD_ID,
      status: 'running',
      injectedIds: [],
      createdAt: NOW,
    });
    ctx.repos.turnUsage.upsert(input());
    ctx.repos.turnUsage.upsert(
      input({
        turnId: 'turn_usage_2',
        inputTokens: 50,
        cachedInputTokens: 5,
        cacheWriteInputTokens: 1,
        outputTokens: 10,
        reasoningOutputTokens: 4,
        costUsd: null,
        costSource: 'unknown',
      }),
    );

    expect(ctx.repos.turnUsage.totalByThread(THREAD_ID)).toEqual({
      inputTokens: 150,
      cachedInputTokens: 15,
      cacheWriteInputTokens: 6,
      outputTokens: 30,
      reasoningOutputTokens: 12,
      costUsd: 0.01,
    });
  });

  it('returns zero token totals and a null cost for a thread with no usage', () => {
    expect(ctx.repos.turnUsage.totalByThread(THREAD_ID)).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      costUsd: null,
    });
  });
});
