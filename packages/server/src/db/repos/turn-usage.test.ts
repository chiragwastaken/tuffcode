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

  it('totals the local day across threads and excludes yesterday', () => {
    const now = new Date(2026, 0, 15, 12, 0, 0);
    const today = new Date(2026, 0, 15, 10, 0, 0).toISOString();
    const yesterday = new Date(2026, 0, 14, 23, 0, 0).toISOString();
    ctx.repos.threads.create({
      id: 'thr_usage_2',
      projectId: 'prj_usage',
      parentThreadId: null,
      title: 'Usage 2',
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
      id: 'turn_usage_2',
      threadId: 'thr_usage_2',
      status: 'running',
      injectedIds: [],
      createdAt: NOW,
    });
    ctx.repos.turns.create({
      id: 'turn_usage_old',
      threadId: THREAD_ID,
      status: 'running',
      injectedIds: [],
      createdAt: NOW,
    });

    ctx.repos.turnUsage.upsert(input({ createdAt: today }));
    ctx.repos.turnUsage.upsert(
      input({
        turnId: 'turn_usage_2',
        threadId: 'thr_usage_2',
        inputTokens: 50,
        outputTokens: 10,
        reasoningOutputTokens: 4,
        costUsd: 0.02,
        createdAt: today,
      }),
    );
    ctx.repos.turnUsage.upsert(
      input({
        turnId: 'turn_usage_old',
        inputTokens: 999,
        outputTokens: 999,
        reasoningOutputTokens: 999,
        costUsd: 9,
        createdAt: yesterday,
      }),
    );

    // 100+20+8 and 50+10+4 tokens; the yesterday row and its 9 USD are excluded.
    expect(ctx.repos.turnUsage.todayTotals(now)).toEqual({
      usd: 0.03,
      tokens: 192,
      turns: 2,
    });
  });

  it('returns zero for a day with no usage', () => {
    expect(ctx.repos.turnUsage.todayTotals(new Date(2026, 0, 15, 12, 0, 0))).toEqual({
      usd: 0,
      tokens: 0,
      turns: 0,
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
