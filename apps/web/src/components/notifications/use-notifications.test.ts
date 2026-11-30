import { DEFAULT_SETTINGS, type Settings, type Thread } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { trayReport } from './use-notifications';

const ISO = '2026-11-28T10:00:00.000Z';

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 't1',
    projectId: 'p1',
    parentThreadId: null,
    title: 'Fix login',
    providerId: 'prv',
    modelId: 'm',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'idle',
    worktreePath: null,
    branch: null,
    baseBranch: null,
    prUrl: null,
    reasoningEffort: null,
    lastSeq: 0,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function settings(overrides: Partial<Settings> = {}): Settings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

describe('trayReport', () => {
  it('waits for settings instead of reporting a guess', () => {
    expect(trayReport({}, undefined)).toBeNull();
  });

  it('reports sorted running ids and the three booleans', () => {
    const threads = {
      t2: thread({ id: 't2', status: 'running' }),
      t1: thread({ id: 't1', status: 'running' }),
      t3: thread({ id: 't3', status: 'needs-approval' }),
      t4: thread({ id: 't4', status: 'idle' }),
    };
    expect(
      trayReport(threads, settings({ keepInTray: false, remote: { ...DEFAULT_SETTINGS.remote, enabled: true } })),
    ).toEqual({
      runningThreadIds: ['t1', 't2'],
      keepInTray: false,
      remoteEnabled: true,
      awaitingApproval: true,
    });
  });

  it('reports an empty list and neutral booleans when nothing runs', () => {
    expect(trayReport({ t1: thread() }, settings())).toEqual({
      runningThreadIds: [],
      keepInTray: true,
      remoteEnabled: false,
      awaitingApproval: false,
    });
  });
});
