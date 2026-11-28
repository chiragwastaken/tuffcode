import { describe, expect, it } from 'vitest';
import {
  isSettingsPath,
  resolveRootView,
  shellVisibility,
  windowControlsInset,
} from './shell-layout';
import type { Project, Thread } from '@tuffcode/contracts';

function project(id: string, lastOpenedAt: string | null = null): Project {
  return {
    id,
    name: id,
    path: `C:/repos/${id}`,
    defaultBranch: 'main',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt,
  };
}

function thread(id: string, projectId: string, updatedAt: string): Thread {
  return {
    id,
    projectId,
    parentThreadId: null,
    title: id,
    providerId: 'prov_1',
    modelId: 'model-1',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'idle',
    worktreePath: null,
    branch: null,
    baseBranch: null,
    prUrl: null,
    reasoningEffort: null,
    lastSeq: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
  };
}

describe('resolveRootView', () => {
  it('shows the workspace empty state when no project is open', () => {
    expect(resolveRootView({ projects: [], threads: {}, activeThreadId: null })).toEqual({
      kind: 'empty-workspace',
    });
  });

  it('redirects to the active thread', () => {
    expect(
      resolveRootView({
        projects: [project('proj_1')],
        threads: {
          thr_a: thread('thr_a', 'proj_1', '2026-01-02T00:00:00.000Z'),
          thr_b: thread('thr_b', 'proj_1', '2026-01-03T00:00:00.000Z'),
        },
        activeThreadId: 'thr_a',
      }),
    ).toEqual({ kind: 'redirect', projectId: 'proj_1', threadId: 'thr_a' });
  });

  it('falls back to the most recently updated thread', () => {
    expect(
      resolveRootView({
        projects: [project('proj_1')],
        threads: {
          thr_a: thread('thr_a', 'proj_1', '2026-01-02T00:00:00.000Z'),
          thr_b: thread('thr_b', 'proj_1', '2026-01-05T00:00:00.000Z'),
        },
        activeThreadId: null,
      }),
    ).toEqual({ kind: 'redirect', projectId: 'proj_1', threadId: 'thr_b' });
  });

  it('ignores the active thread when its project is gone', () => {
    expect(
      resolveRootView({
        projects: [project('proj_1')],
        threads: {
          stale: thread('stale', 'proj_removed', '2026-01-09T00:00:00.000Z'),
          live: thread('live', 'proj_1', '2026-01-02T00:00:00.000Z'),
        },
        activeThreadId: 'stale',
      }),
    ).toEqual({ kind: 'redirect', projectId: 'proj_1', threadId: 'live' });
  });

  it('asks for a thread when the project has none', () => {
    expect(
      resolveRootView({
        projects: [project('proj_1')],
        threads: {},
        activeThreadId: null,
      }),
    ).toEqual({ kind: 'no-threads' });
  });
});

describe('windowControlsInset', () => {
  it('reserves the strip the overlay leaves for native caption buttons', () => {
    expect(windowControlsInset({ x: 0, width: 987 }, 1100)).toBe(113);
  });

  it('reserves nothing without an overlay or when the area fills the window', () => {
    expect(windowControlsInset(undefined, 1100)).toBe(0);
    expect(windowControlsInset(null, 1100)).toBe(0);
    expect(windowControlsInset({ x: 0, width: 1100 }, 1100)).toBe(0);
  });

  it('accounts for a left inset in the titlebar area', () => {
    expect(windowControlsInset({ x: 80, width: 900 }, 1100)).toBe(120);
  });

  it('rounds fractional geometry and ignores an over-wide area', () => {
    expect(windowControlsInset({ x: 0, width: 987.4 }, 1100)).toBe(113);
    expect(windowControlsInset({ x: 0, width: 1200 }, 1100)).toBe(0);
  });
});

describe('settings route visibility', () => {
  it('hides the sidebar and inspector under /settings', () => {
    expect(shellVisibility('/settings')).toEqual({
      sidebar: false,
      inspector: false,
      backToWorkspace: true,
    });
    expect(shellVisibility('/settings/providers')).toEqual({
      sidebar: false,
      inspector: false,
      backToWorkspace: true,
    });
  });

  it('keeps both panels on workspace routes', () => {
    expect(shellVisibility('/')).toEqual({
      sidebar: true,
      inspector: true,
      backToWorkspace: false,
    });
    expect(shellVisibility('/project/proj_1/thread/thr_a')).toEqual({
      sidebar: true,
      inspector: true,
      backToWorkspace: false,
    });
  });

  it('does not treat lookalike paths as settings', () => {
    expect(isSettingsPath('/settingsfoo')).toBe(false);
    expect(shellVisibility('/settingsfoo').sidebar).toBe(true);
  });
});
