import type { ThreadEventRow } from '@tuffcode/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { groupTimeline, type SubagentItem, type SubagentTimelineInput } from '../thread/grouping';
import { foldTurnSteps, groupTurnBlocks } from '../thread/turn-blocks';
import { SubagentGroupRow, SubagentRow } from './SubagentRows';

function item(overrides: Partial<SubagentItem> = {}): SubagentItem {
  return {
    kind: 'subagent',
    key: 'subagent-child-a',
    childId: 'child-a',
    turnId: 'turn-1',
    type: 'explorer',
    status: 'running',
    task: 'Map the auth flow',
    summary: null,
    ...overrides,
  };
}

function renderGroup(children: readonly SubagentItem[], open: boolean): string {
  return renderToStaticMarkup(
    createElement(SubagentGroupRow, {
      children,
      open,
      onToggle: () => {},
      onOpen: () => {},
      onStop: () => {},
    }),
  );
}

const threeLive = [
  item({ childId: 'child-a', key: 'subagent-child-a', type: 'explorer' }),
  item({ childId: 'child-b', key: 'subagent-child-b', type: 'reviewer' }),
  item({ childId: 'child-c', key: 'subagent-child-c', type: 'worker' }),
];

describe('SubagentGroupRow', () => {
  it('collapses three live children into one row with their roles on hover', () => {
    const markup = renderGroup(threeLive, false);

    expect(markup).toContain('data-testid="subagent-group-row"');
    expect(markup).toContain('data-count="3"');
    expect(markup).toContain('data-expanded="false"');
    expect(markup).toContain('3 subagents');
    expect(markup).not.toContain('data-testid="subagent-row"');
    expect(markup).toContain('title="Explorer, Reviewer, Worker"');
    expect(markup).toContain('aria-expanded="false"');
  });

  it('expands to every live child with its own status and controls', () => {
    const markup = renderGroup(threeLive, true);

    expect(markup).toContain('data-expanded="true"');
    expect(markup).toContain('aria-expanded="true"');
    expect(markup.match(/data-testid="subagent-row"/g) ?? []).toHaveLength(3);
    expect(markup.match(/data-testid="subagent-row-status"/g) ?? []).toHaveLength(3);
    expect(markup.match(/data-testid="subagent-row-stop"/g) ?? []).toHaveLength(3);
    expect(markup).toContain('data-status="running"');
    expect(markup).toContain('Running');
    expect(markup).toContain('data-testid="subagent-row-open"');
  });

  it('labels a single live child in the singular', () => {
    const markup = renderGroup([item()], false);

    expect(markup).toContain('1 subagent');
    expect(markup).not.toContain('1 subagents');
  });
});

describe('SubagentRow', () => {
  it('keeps a settled child readable with Open but no Stop', () => {
    const markup = renderToStaticMarkup(
      createElement(SubagentRow, {
        child: item({ status: 'done' }),
        onOpen: () => {},
        onStop: () => {},
      }),
    );

    expect(markup).toContain('data-testid="subagent-row"');
    expect(markup).toContain('data-status="done"');
    expect(markup).toContain('Done');
    expect(markup).toContain('data-testid="subagent-row-open"');
    expect(markup).not.toContain('data-testid="subagent-row-stop"');
  });
});

describe('subagent timeline pipeline', () => {
  it('renders the folded row from the grouping and block helpers', () => {
    const children: SubagentTimelineInput[] = [
      { childId: 'child-a', type: 'explorer', status: 'done', task: 'Map auth' },
      { childId: 'child-b', type: 'reviewer', status: 'done', task: 'Review auth' },
      { childId: 'child-c', type: 'worker', status: 'running', task: 'Port auth' },
      { childId: 'child-d', type: 'worker', status: 'queued', task: 'Port billing' },
      { childId: 'child-e', type: 'planner', status: 'running', task: 'Plan the port' },
    ];
    const events: ThreadEventRow[] = [
      {
        id: 1,
        threadId: 'thread-1',
        seq: 0,
        type: 'turn.started',
        payload: { type: 'turn.started', turnId: 'turn-1' },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      ...children.flatMap((child, index): ThreadEventRow[] => {
        const at = '2026-01-01T00:00:01.000Z';
        const toolCallId = `spawn-${child.childId}`;
        return [
          {
            id: index * 2 + 2,
            threadId: 'thread-1',
            seq: index * 2 + 1,
            type: 'tool.started',
            payload: {
              type: 'tool.started',
              turnId: 'turn-1',
              toolCallId,
              name: 'subagent',
              input: { type: child.type, task: child.task },
            },
            createdAt: at,
          },
          {
            id: index * 2 + 3,
            threadId: 'thread-1',
            seq: index * 2 + 2,
            type: 'tool.finished',
            payload: {
              type: 'tool.finished',
              turnId: 'turn-1',
              toolCallId,
              output: `Spawned ${child.childId}`,
              isError: false,
            },
            createdAt: at,
          },
        ];
      }),
    ];

    const blocks = foldTurnSteps(
      groupTurnBlocks(
        groupTimeline({
          events,
          userMessages: [],
          approvals: {},
          subagents: children,
          threadId: 'thread-1',
        }),
      ),
    );

    expect(blocks.filter((block) => block.kind === 'subagent')).toHaveLength(2);
    const folded = blocks.find((block) => block.kind === 'subagent-group');
    if (folded?.kind !== 'subagent-group') throw new Error('Expected the folded row.');

    const markup = renderToStaticMarkup(
      createElement(SubagentGroupRow, {
        children: folded.children,
        open: false,
        onToggle: () => {},
        onOpen: () => {},
        onStop: () => {},
      }),
    );
    expect(markup).toContain('3 subagents');
    expect(markup).toContain('title="Worker, Worker, Planner"');
  });
});
