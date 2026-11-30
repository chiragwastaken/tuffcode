import type { AdapterEvent, ThreadEventRow } from '@tuffcode/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { trimThreadEvents } from '../../store/app-store';
import {
  groupTimeline,
  collapseToolRuns,
  subagentGroupLabel,
  toolGroupSummary,
  toolInputText,
  toolSummary,
  type LocalUserMessage,
  type SubagentTimelineInput,
  type TimelineItem,
} from './grouping';
import { NoticeRow } from './timeline-items';
import { foldTurnSteps, groupTurnBlocks } from './turn-blocks';

function event(
  seq: number,
  payload: AdapterEvent,
  createdAt = '2026-01-01T00:00:00.000Z',
): ThreadEventRow {
  return {
    id: seq + 1,
    threadId: 'thread-1',
    seq,
    type: payload.type,
    payload,
    createdAt,
  };
}

function message(overrides: Partial<LocalUserMessage> = {}): LocalUserMessage {
  return {
    id: 'message-1',
    threadId: 'thread-1',
    turnId: 'turn-1',
    text: 'Do the thing',
    attachments: [],
    status: 'sent',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function persisted(
  id: string,
  role: 'user' | 'assistant' | 'system',
  content: string,
  createdAt: string,
  threadId = 'thread-1',
) {
  return { id, threadId, turnId: null, role, content, createdAt } as const;
}

describe('groupTimeline', () => {
  it('drops a failed attempt so a restarted reply renders once', () => {
    // What the runner persists after the restart: the successful attempt only.
    const persistedAnswer = 'full answer';
    const items = groupTimeline({
      events: [
        event(1, { type: 'turn.started', turnId: 'turn-1' }),
        event(2, { type: 'text.delta', turnId: 'turn-1', text: 'partial prefix ' }),
        event(3, { type: 'text.reset', turnId: 'turn-1' }),
        event(4, { type: 'notice', message: 'retrying', tone: 'warning' }),
        event(5, { type: 'text.delta', turnId: 'turn-1', text: persistedAnswer }),
        event(6, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
      ],
      messages: [
        persisted(
          'msg_turn-1_assistant',
          'assistant',
          persistedAnswer,
          '2026-01-01T00:00:01.000Z',
        ),
      ],
      userMessages: [],
      approvals: {},
    });

    const assistants = items.filter((item) => item.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({
      kind: 'assistant',
      text: persistedAnswer,
      streaming: false,
    });
  });

  it('places a sent user message before its turn and merges text deltas into one assistant row', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'turn.started', turnId: 'turn-1' }),
        event(2, { type: 'text.delta', turnId: 'turn-1', text: 'Hel' }),
        event(3, { type: 'text.delta', turnId: 'turn-1', text: 'lo' }),
        event(4, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
      ],
      userMessages: [message()],
      approvals: {},
    });

    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant']);
    const assistant = items[1];
    if (assistant?.kind !== 'assistant') throw new Error('Expected an assistant row.');
    expect(assistant.text).toBe('Hello');
    expect(assistant.streaming).toBe(false);
  });

  it('keeps the assistant row open until the turn finishes', () => {
    const items = groupTimeline({
      events: [event(1, { type: 'text.delta', turnId: 'turn-1', text: 'Working' })],
      userMessages: [],
      approvals: {},
    });

    const assistant = items[0];
    if (assistant?.kind !== 'assistant') throw new Error('Expected an assistant row.');
    expect(assistant.streaming).toBe(true);
  });

  it('folds tool started, delta and finished into one compact row', () => {
    const items = groupTimeline({
      events: [
        event(1, {
          type: 'tool.started',
          turnId: 'turn-1',
          toolCallId: 'call-1',
          name: 'read_file',
          input: { path: 'src/app.ts' },
        }),
        event(2, { type: 'tool.delta', turnId: 'turn-1', toolCallId: 'call-1', text: 'partial' }),
        event(3, {
          type: 'tool.finished',
          turnId: 'turn-1',
          toolCallId: 'call-1',
          output: 'final output',
          isError: false,
        }),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items).toHaveLength(1);
    const tool = items[0];
    if (tool?.kind !== 'tool') throw new Error('Expected a tool row.');
    expect(tool.name).toBe('read_file');
    expect(tool.output).toBe('final output');
    expect(tool.running).toBe(false);
    expect(tool.isError).toBe(false);
    expect(toolSummary(tool.input)).toBe('src/app.ts');
  });

  it('marks a tool row running and error states from the event stream', () => {
    const items = groupTimeline({
      events: [
        event(1, {
          type: 'tool.started',
          turnId: 'turn-1',
          toolCallId: 'call-1',
          name: 'shell',
          input: { command: 'pnpm test' },
        }),
        event(2, {
          type: 'tool.finished',
          turnId: 'turn-1',
          toolCallId: 'call-1',
          output: 'exit 1',
          isError: true,
        }),
      ],
      userMessages: [],
      approvals: {},
    });

    const tool = items[0];
    if (tool?.kind !== 'tool') throw new Error('Expected a tool row.');
    expect(tool.isError).toBe(true);
    expect(tool.running).toBe(false);
    expect(toolSummary(tool.input)).toBe('pnpm test');
  });

  it('carries the local approval decision into the approval row', () => {
    const items = groupTimeline({
      events: [
        event(1, {
          type: 'approval.requested',
          turnId: 'turn-1',
          approvalId: 'approval-1',
          toolCallId: 'call-1',
          name: 'write_file',
          input: { path: 'README.md' },
        }),
      ],
      userMessages: [],
      approvals: { 'approval-1': 'deny' },
    });

    const approval = items[0];
    if (approval?.kind !== 'approval') throw new Error('Expected an approval row.');
    expect(approval.decision).toBe('deny');
    expect(approval.name).toBe('write_file');
  });

  it('orders multiple turns and appends messages whose turn never produced events', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'text.delta', turnId: 'turn-1', text: 'First' }),
        event(2, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
        event(3, { type: 'text.delta', turnId: 'turn-2', text: 'Second' }),
      ],
      userMessages: [
        message({ id: 'm1', turnId: 'turn-1', text: 'One' }),
        message({ id: 'm2', turnId: 'turn-2', text: 'Two' }),
        message({ id: 'm3', turnId: 'turn-3', text: 'Three' }),
        message({ id: 'm4', turnId: null, text: 'Four' }),
      ],
      approvals: {},
    });

    expect(items.map((item) => (item.kind === 'user' ? item.text : item.kind))).toEqual([
      'One',
      'assistant',
      'Two',
      'assistant',
      'Three',
      'Four',
    ]);
  });

  it('keeps reasoning separate from assistant text', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'reasoning.delta', turnId: 'turn-1', text: 'Consider ' }),
        event(2, { type: 'reasoning.delta', turnId: 'turn-1', text: 'options' }),
        event(3, { type: 'text.delta', turnId: 'turn-1', text: 'Answer' }),
        event(4, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => item.kind)).toEqual(['reasoning', 'assistant']);
    const reasoning = items[0];
    if (reasoning?.kind !== 'reasoning') throw new Error('Expected a reasoning row.');
    expect(reasoning.text).toBe('Consider options');
    expect(reasoning.streaming).toBe(false);
  });

  it('opens a new reasoning and assistant segment after every tool call', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'reasoning.delta', turnId: 'turn-1', text: 'A' }, '2026-01-01T00:00:01.000Z'),
        event(2, { type: 'text.delta', turnId: 'turn-1', text: 'P1' }, '2026-01-01T00:00:02.000Z'),
        event(
          3,
          { type: 'tool.started', turnId: 'turn-1', toolCallId: 'c1', name: 'read', input: {} },
          '2026-01-01T00:00:03.000Z',
        ),
        event(
          4,
          { type: 'tool.finished', turnId: 'turn-1', toolCallId: 'c1', output: 'ok', isError: false },
          '2026-01-01T00:00:04.000Z',
        ),
        event(5, { type: 'reasoning.delta', turnId: 'turn-1', text: 'B' }, '2026-01-01T00:00:05.000Z'),
        event(6, { type: 'text.delta', turnId: 'turn-1', text: 'P2' }, '2026-01-01T00:00:06.000Z'),
        event(
          7,
          { type: 'tool.started', turnId: 'turn-1', toolCallId: 'c2', name: 'grep', input: {} },
          '2026-01-01T00:00:07.000Z',
        ),
        event(
          8,
          { type: 'tool.finished', turnId: 'turn-1', toolCallId: 'c2', output: 'ok', isError: false },
          '2026-01-01T00:00:08.000Z',
        ),
        event(9, { type: 'text.delta', turnId: 'turn-1', text: 'ANSWER' }, '2026-01-01T00:00:09.000Z'),
        event(10, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }, '2026-01-01T00:00:09.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => (item.kind === 'assistant' ? item.text : item.kind))).toEqual([
      'reasoning',
      'P1',
      'tool',
      'reasoning',
      'P2',
      'tool',
      'ANSWER',
    ]);
    const reasoningTexts = items.flatMap((item) => (item.kind === 'reasoning' ? item.text : []));
    expect(reasoningTexts).toEqual(['A', 'B']);

    const blocks = foldTurnSteps(groupTurnBlocks(items));
    expect(blocks.map((block) => block.kind)).toEqual(['steps', 'final']);
    const steps = blocks[0];
    if (steps?.kind !== 'steps') throw new Error('Expected a steps block.');
    expect(steps.children.map((child) => child.kind)).toEqual([
      'reasoning',
      'prose',
      'tools',
      'reasoning',
      'prose',
      'tools',
    ]);
    const finals = blocks.filter((block) => block.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]?.kind === 'final' ? finals[0].text : null).toBe('ANSWER');
    const proseTexts = steps.children.flatMap((block) =>
      block.kind === 'prose' ? [block.text] : [],
    );
    expect(proseTexts).toEqual(['P1', 'P2']);
  });

  it('renders error events as notices and ignores bookkeeping events', () => {
    const items = groupTimeline({
      events: [
        event(1, {
          type: 'session.started',
          sessionId: 'session-1',
          model: 'test',
          capabilities: { tools: true, approvals: true, resume: false },
        }),
        event(2, { type: 'usage', turnId: 'turn-1', inputTokens: 10, outputTokens: 5 }),
        event(3, { type: 'error', message: 'Provider failed', retryable: true }),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('notice');
    if (items[0]?.kind !== 'notice') throw new Error('Expected a notice row.');
    expect(items[0].tone).toBe('error');
    expect(items[0].text).toBe('Provider failed');
  });
});

describe('persisted messages', () => {
  it('merges rows and events in createdAt order across turns', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'turn.started', turnId: 'turn-1' }, '2026-01-01T00:00:02.000Z'),
        event(
          2,
          { type: 'text.delta', turnId: 'turn-1', text: 'First answer' },
          '2026-01-01T00:00:03.000Z',
        ),
        event(
          3,
          { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' },
          '2026-01-01T00:00:04.000Z',
        ),
        event(
          4,
          { type: 'text.delta', turnId: 'turn-2', text: 'Second answer' },
          '2026-01-01T00:00:12.000Z',
        ),
      ],
      messages: [
        persisted('msg_turn-1_user', 'user', 'First question', '2026-01-01T00:00:01.000Z'),
        persisted('msg_turn-1_assistant', 'assistant', 'First answer', '2026-01-01T00:00:04.000Z'),
        persisted('msg_turn-2_user', 'user', 'Second question', '2026-01-01T00:00:11.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => (item.kind === 'user' ? item.text : item.kind))).toEqual([
      'First question',
      'assistant',
      'Second question',
      'assistant',
    ]);
    const firstAssistant = items[1];
    if (firstAssistant?.kind !== 'assistant') throw new Error('Expected an assistant row.');
    expect(firstAssistant.text).toBe('First answer');
  });

  it('renders user and assistant rows when the event replay has no turn events', () => {
    const items = groupTimeline({
      events: [],
      messages: [
        persisted('msg_turn-1_user', 'user', 'Question', '2026-01-01T00:00:01.000Z'),
        persisted('msg_turn-1_assistant', 'assistant', 'Answer', '2026-01-01T00:00:02.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant']);
    const assistant = items[1];
    if (assistant?.kind !== 'assistant') throw new Error('Expected an assistant row.');
    expect(assistant.text).toBe('Answer');
    expect(assistant.streaming).toBe(false);
  });

  it('replaces streamed text with the persisted row instead of duplicating it', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'text.delta', turnId: 'turn-1', text: 'Hel' }),
        event(2, { type: 'text.delta', turnId: 'turn-1', text: 'lo' }),
        event(3, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
      ],
      messages: [
        persisted('msg_turn-1_assistant', 'assistant', 'Hello', '2026-01-01T00:00:00.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items).toHaveLength(1);
    const assistant = items[0];
    if (assistant?.kind !== 'assistant') throw new Error('Expected an assistant row.');
    expect(assistant.text).toBe('Hello');
    expect(assistant.streaming).toBe(false);
  });

  it('drops the local echo once the persisted row for its turn arrives', () => {
    const items = groupTimeline({
      events: [event(1, { type: 'turn.started', turnId: 'turn-1' }, '2026-01-01T00:00:02.000Z')],
      messages: [persisted('msg_turn-1_user', 'user', 'Do the thing', '2026-01-01T00:00:01.000Z')],
      userMessages: [
        message({
          turnId: 'turn-1',
          text: 'Do the thing',
          status: 'sent',
          createdAt: '2026-01-01T00:00:01.500Z',
          attachments: [{ name: 'notes.md', path: 'notes.md' }],
        }),
      ],
      approvals: {},
    });

    const users = items.filter((item) => item.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.attachments).toHaveLength(1);
    expect(users[0]?.status).toBe('sent');
  });

  it('matches an echo without a turn id by text and timestamp window', () => {
    const items = groupTimeline({
      events: [],
      messages: [persisted('msg_turn-1_user', 'user', 'Do the thing', '2026-01-01T00:00:01.000Z')],
      userMessages: [
        message({
          id: 'echo-1',
          turnId: null,
          text: 'Do the thing',
          status: 'pending',
          createdAt: '2026-01-01T00:00:05.000Z',
        }),
      ],
      approvals: {},
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe('user');
  });

  it('claims the persisted row for a failed send that already persisted', () => {
    const items = groupTimeline({
      events: [],
      messages: [persisted('msg_turn-1_user', 'user', 'Do the thing', '2026-01-01T00:00:01.000Z')],
      userMessages: [
        message({
          id: 'echo-1',
          turnId: null,
          text: 'Do the thing',
          status: 'failed',
          createdAt: '2026-01-01T00:00:01.100Z',
        }),
      ],
      approvals: {},
    });

    expect(items).toHaveLength(1);
    const [row] = items;
    if (row?.kind !== 'user') throw new Error('Expected a user row.');
    expect(row.status).toBe('sent');
  });

  it('does not let a failed echo steal the row of a later retry', () => {
    const items = groupTimeline({
      events: [],
      messages: [persisted('msg_turn-2_user', 'user', 'Retry me', '2026-01-01T00:00:05.000Z')],
      userMessages: [
        message({
          id: 'echo-failed',
          turnId: null,
          text: 'Retry me',
          status: 'failed',
          createdAt: '2026-01-01T00:00:01.000Z',
        }),
        message({
          id: 'echo-retry',
          turnId: 'turn-2',
          text: 'Retry me',
          status: 'sent',
          createdAt: '2026-01-01T00:00:05.000Z',
        }),
      ],
      approvals: {},
    });

    const users = items.filter((item) => item.kind === 'user');
    expect(users).toHaveLength(2);
    expect(users[0]?.status).toBe('sent');
    expect(users[1]?.status).toBe('failed');
  });

  it('carries pending and failed send states into the user row', () => {
    const items = groupTimeline({
      events: [],
      messages: [],
      userMessages: [
        message({ id: 'echo-pending', turnId: null, status: 'pending', text: 'Waiting' }),
        message({ id: 'echo-failed', turnId: null, status: 'failed', text: 'Broken' }),
      ],
      approvals: {},
    });

    expect(items.map((item) => (item.kind === 'user' ? item.status : item.kind))).toEqual([
      'pending',
      'failed',
    ]);
  });

  it('interleaves a turn without events between turns that have them', () => {
    const items = groupTimeline({
      events: [
        event(
          1,
          { type: 'text.delta', turnId: 'turn-2', text: 'Live answer' },
          '2026-01-01T00:00:10.000Z',
        ),
      ],
      messages: [
        persisted('msg_turn-1_user', 'user', 'Old question', '2026-01-01T00:00:01.000Z'),
        persisted('msg_turn-1_assistant', 'assistant', 'Old answer', '2026-01-01T00:00:02.000Z'),
        persisted('msg_turn-2_user', 'user', 'Live question', '2026-01-01T00:00:09.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => (item.kind === 'user' ? item.text : item.kind))).toEqual([
      'Old question',
      'assistant',
      'Live question',
      'assistant',
    ]);
    const oldAssistant = items[1];
    if (oldAssistant?.kind !== 'assistant') throw new Error('Expected an assistant row.');
    expect(oldAssistant.text).toBe('Old answer');
  });
});

describe('turn ordering', () => {
  it('keeps two sends with identical clocks apart', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const items = groupTimeline({
      events: [
        event(
          1,
          {
            type: 'tool.started',
            turnId: 'turn-1',
            toolCallId: 'c1',
            name: 'bash',
            input: { command: 'one' },
          },
          at,
        ),
        event(
          2,
          { type: 'tool.finished', turnId: 'turn-1', toolCallId: 'c1', output: 'one ok', isError: false },
          at,
        ),
        event(3, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }, at),
        event(4, { type: 'turn.started', turnId: 'turn-2' }, at),
        event(
          5,
          {
            type: 'tool.started',
            turnId: 'turn-2',
            toolCallId: 'c2',
            name: 'bash',
            input: { command: 'two' },
          },
          at,
        ),
        event(
          6,
          { type: 'tool.finished', turnId: 'turn-2', toolCallId: 'c2', output: 'two ok', isError: false },
          at,
        ),
        event(7, { type: 'turn.finished', turnId: 'turn-2', reason: 'complete' }, at),
      ],
      userMessages: [
        message({ id: 'send-1', turnId: 'turn-1', text: 'First', createdAt: at }),
        message({ id: 'send-2', turnId: 'turn-2', text: 'Second', createdAt: at }),
      ],
      approvals: {},
    });

    expect(items.map((item) => (item.kind === 'user' ? item.text : item.kind))).toEqual([
      'First',
      'tool',
      'Second',
      'tool',
    ]);
    const tools = items.filter((item) => item.kind === 'tool');
    expect(tools.map((tool) => (tool.kind === 'tool' ? toolSummary(tool.input) : null))).toEqual([
      'one',
      'two',
    ]);
  });

  it('anchors a persisted user row before its turn even when its clock is later', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'turn.started', turnId: 'turn-1' }, '2026-01-01T00:00:05.000Z'),
        event(2, { type: 'text.delta', turnId: 'turn-1', text: 'Answer' }, '2026-01-01T00:00:06.000Z'),
        event(
          3,
          { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' },
          '2026-01-01T00:00:07.000Z',
        ),
      ],
      messages: [persisted('msg_turn-1_user', 'user', 'Late row', '2026-01-01T00:00:09.000Z')],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => (item.kind === 'user' ? item.text : item.kind))).toEqual([
      'Late row',
      'assistant',
    ]);
  });

  it('anchors a persisted assistant row after the last tool even when its clock is earlier', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'text.delta', turnId: 'turn-1', text: 'Prose' }, '2026-01-01T00:00:02.000Z'),
        event(
          2,
          {
            type: 'tool.started',
            turnId: 'turn-1',
            toolCallId: 'c1',
            name: 'read',
            input: { path: 'a.ts' },
          },
          '2026-01-01T00:00:03.000Z',
        ),
        event(
          3,
          { type: 'tool.finished', turnId: 'turn-1', toolCallId: 'c1', output: 'ok', isError: false },
          '2026-01-01T00:00:04.000Z',
        ),
        event(
          4,
          { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' },
          '2026-01-01T00:00:05.000Z',
        ),
      ],
      messages: [
        persisted('msg_turn-1_assistant', 'assistant', 'ProseAnswer', '2026-01-01T00:00:01.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => (item.kind === 'assistant' ? item.text : item.kind))).toEqual([
      'Prose',
      'tool',
      'Answer',
    ]);
  });
});

describe('compacted transcript', () => {
  const digest = [
    'Compacted 3 earlier messages.',
    '- user: first prompt',
    '- assistant: first answer',
    '- user: second prompt',
  ].join('\n');

  /**
   * The rows a compact leaves behind: one system digest, the retained tail, and the
   * untouched event log. The cut lands between turn-2's prompt and its answer, which
   * is exactly how `compactThread` slices the rows.
   */
  function compactedSnapshot() {
    return {
      messages: [
        persisted('msg_turn-2_assistant', 'assistant', 'second answer', '2026-01-01T00:00:06.000Z'),
        persisted('msg_turn-3_user', 'user', 'third prompt', '2026-01-01T00:00:07.000Z'),
        persisted('msg_turn-3_assistant', 'assistant', 'third answer', '2026-01-01T00:00:08.000Z'),
        persisted('msg_compact_1', 'system', digest, '2026-01-01T00:00:09.000Z'),
      ],
      events: [
        event(1, { type: 'turn.started', turnId: 'turn-1' }, '2026-01-01T00:00:01.000Z'),
        event(
          2,
          {
            type: 'tool.started',
            turnId: 'turn-1',
            toolCallId: 'c1',
            name: 'read_file',
            input: { path: 'a.ts' },
          },
          '2026-01-01T00:00:02.000Z',
        ),
        event(
          3,
          { type: 'tool.finished', turnId: 'turn-1', toolCallId: 'c1', output: 'ok', isError: false },
          '2026-01-01T00:00:02.500Z',
        ),
        event(4, { type: 'text.delta', turnId: 'turn-1', text: 'first answer' }, '2026-01-01T00:00:03.000Z'),
        event(5, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }, '2026-01-01T00:00:04.000Z'),
        event(6, { type: 'text.delta', turnId: 'turn-2', text: 'second answer' }, '2026-01-01T00:00:05.000Z'),
        event(7, { type: 'turn.finished', turnId: 'turn-2', reason: 'complete' }, '2026-01-01T00:00:06.000Z'),
        event(8, { type: 'text.delta', turnId: 'turn-3', text: 'third answer' }, '2026-01-01T00:00:07.500Z'),
        event(9, { type: 'turn.finished', turnId: 'turn-3', reason: 'complete' }, '2026-01-01T00:00:08.500Z'),
      ],
    };
  }

  it('shows the digest above the kept rows and hides every folded turn', () => {
    const snapshot = compactedSnapshot();
    const items = groupTimeline({ ...snapshot, userMessages: [], approvals: {} });

    expect(items.map((item) => item.kind)).toEqual(['summary', 'user', 'assistant']);
    const summary = items[0];
    if (summary?.kind !== 'summary') throw new Error('Expected a summary row.');
    expect(summary.text).toBe(digest);

    // A folded turn keeps its events, so its answer and tools must not survive the
    // loss of its prompt. The digest sits first even though it was written last.
    const turns = items.flatMap((item) =>
      'turnId' in item && item.turnId !== null ? [item.turnId] : [],
    );
    expect([...new Set(turns)]).toEqual(['turn-3']);
    expect(items.some((item) => item.kind === 'tool' || item.kind === 'tool-group')).toBe(false);

    const blocks = foldTurnSteps(groupTurnBlocks(items));
    expect(blocks.map((block) => block.kind)).toEqual(['summary', 'user', 'final']);
  });

  it('renders the same transcript from the serialized rows a reload reads', () => {
    const snapshot = compactedSnapshot();
    const live = groupTimeline({ ...snapshot, userMessages: [], approvals: {} });

    // A reload replays the stored messages and every event from seq 0 with no local
    // echoes, so the digest has to come from the database rows alone.
    const reloaded = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
    const again = groupTimeline({
      events: reloaded.events,
      messages: reloaded.messages,
      userMessages: [],
      approvals: {},
    });

    expect(again).toEqual(live);
    expect(again[0]?.kind).toBe('summary');
  });

  it('keeps a turn started after the compact while its echo has no turn id', () => {
    const snapshot = compactedSnapshot();
    const items = groupTimeline({
      events: [
        ...snapshot.events,
        event(10, { type: 'turn.started', turnId: 'turn-4' }, '2026-01-01T00:00:10.000Z'),
        event(
          11,
          { type: 'text.delta', turnId: 'turn-4', text: 'live answer' },
          '2026-01-01T00:00:11.000Z',
        ),
      ],
      messages: snapshot.messages,
      // The optimistic echo carries no turn id until the send response arrives, so an
      // event that beats that response must not read as a folded turn.
      userMessages: [
        message({
          id: 'echo-1',
          turnId: null,
          text: 'live prompt',
          createdAt: '2026-01-01T00:00:10.000Z',
        }),
      ],
      approvals: {},
    });

    expect(items.some((item) => item.kind === 'assistant' && item.text === 'live answer')).toBe(
      true,
    );
    expect(items[0]?.kind).toBe('summary');
    expect(items.some((item) => 'turnId' in item && item.turnId === 'turn-1')).toBe(false);
  });
});

describe('streaming termination', () => {
  it('closes the older turn when a new send starts before it finishes', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'reasoning.delta', turnId: 'turn-1', text: 'Thinking' }, '2026-01-01T00:00:01.000Z'),
        event(2, { type: 'text.delta', turnId: 'turn-1', text: 'Partial' }, '2026-01-01T00:00:02.000Z'),
        event(3, { type: 'turn.started', turnId: 'turn-2' }, '2026-01-01T00:00:03.000Z'),
        event(4, { type: 'reasoning.delta', turnId: 'turn-2', text: 'New thought' }, '2026-01-01T00:00:04.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => item.kind)).toEqual(['reasoning', 'assistant', 'reasoning']);
    const [olderReasoning, olderAnswer, newestReasoning] = items;
    if (olderReasoning?.kind !== 'reasoning') throw new Error('Expected a reasoning row.');
    if (olderAnswer?.kind !== 'assistant') throw new Error('Expected an assistant row.');
    if (newestReasoning?.kind !== 'reasoning') throw new Error('Expected a reasoning row.');
    expect(olderReasoning.streaming).toBe(false);
    expect(olderAnswer.streaming).toBe(false);
    expect(newestReasoning.streaming).toBe(true);
  });

  it('closes an open reasoning segment that the replay never finished', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'reasoning.delta', turnId: 'turn-1', text: 'Left open' }, '2026-01-01T00:00:01.000Z'),
        event(2, { type: 'turn.started', turnId: 'turn-2' }, '2026-01-01T00:00:02.000Z'),
        event(3, { type: 'text.delta', turnId: 'turn-2', text: 'Fresh' }, '2026-01-01T00:00:03.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    const [reasoning] = items;
    if (reasoning?.kind !== 'reasoning') throw new Error('Expected a reasoning row.');
    expect(reasoning.streaming).toBe(false);
    expect(reasoning.finishedAt).toBe('2026-01-01T00:00:01.000Z');
  });

  it('closes a middle turn that never emitted turn.finished', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'text.delta', turnId: 'turn-1', text: 'Done' }, '2026-01-01T00:00:01.000Z'),
        event(2, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }, '2026-01-01T00:00:02.000Z'),
        event(3, { type: 'text.delta', turnId: 'turn-2', text: 'Orphan' }, '2026-01-01T00:00:03.000Z'),
        event(4, { type: 'turn.started', turnId: 'turn-3' }, '2026-01-01T00:00:04.000Z'),
        event(5, { type: 'text.delta', turnId: 'turn-3', text: 'Live' }, '2026-01-01T00:00:05.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    const assistants = items.flatMap((item) => (item.kind === 'assistant' ? [item] : []));
    expect(assistants.map((row) => row.text)).toEqual(['Done', 'Orphan', 'Live']);
    expect(assistants.map((row) => row.streaming)).toEqual([false, false, true]);
  });

  it('settles a running tool whose turn a later send superseded', () => {
    const items = groupTimeline({
      events: [
        event(
          1,
          {
            type: 'tool.started',
            turnId: 'turn-1',
            toolCallId: 'c1',
            name: 'bash',
            input: { command: 'sleep 60' },
          },
          '2026-01-01T00:00:01.000Z',
        ),
        event(2, { type: 'turn.started', turnId: 'turn-2' }, '2026-01-01T00:00:02.000Z'),
        event(3, { type: 'text.delta', turnId: 'turn-2', text: 'Fresh' }, '2026-01-01T00:00:03.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    const tool = items.find((item) => item.kind === 'tool');
    if (tool?.kind !== 'tool') throw new Error('Expected a tool row.');
    expect(tool.running).toBe(false);
    expect(tool.finishedAt).toBe('2026-01-01T00:00:01.000Z');
  });

  it('settles a running tool when its own turn finishes without tool.finished', () => {
    const items = groupTimeline({
      events: [
        event(
          1,
          {
            type: 'tool.started',
            turnId: 'turn-1',
            toolCallId: 'c1',
            name: 'bash',
            input: { command: 'sleep 60' },
          },
          '2026-01-01T00:00:01.000Z',
        ),
        event(2, { type: 'turn.finished', turnId: 'turn-1', reason: 'interrupted' }, '2026-01-01T00:00:04.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    const tool = items.find((item) => item.kind === 'tool');
    if (tool?.kind !== 'tool') throw new Error('Expected a tool row.');
    expect(tool.running).toBe(false);
    expect(tool.finishedAt).toBe('2026-01-01T00:00:04.000Z');
  });

  it('keeps the newest unfinished turn tool running', () => {
    const items = groupTimeline({
      events: [
        event(
          1,
          {
            type: 'tool.started',
            turnId: 'turn-1',
            toolCallId: 'c1',
            name: 'bash',
            input: { command: 'pnpm test' },
          },
          '2026-01-01T00:00:01.000Z',
        ),
      ],
      userMessages: [],
      approvals: {},
    });

    const tool = items.find((item) => item.kind === 'tool');
    if (tool?.kind !== 'tool') throw new Error('Expected a tool row.');
    expect(tool.running).toBe(true);
  });

  it('closes the spinner when the newest turn finished without a later send', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'reasoning.delta', turnId: 'turn-1', text: 'Thinking' }, '2026-01-01T00:00:01.000Z'),
        event(2, { type: 'text.delta', turnId: 'turn-1', text: 'Stopped' }, '2026-01-01T00:00:02.000Z'),
        event(3, { type: 'turn.finished', turnId: 'turn-1', reason: 'interrupted' }, '2026-01-01T00:00:03.000Z'),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(
      items.map((item) =>
        item.kind === 'assistant' || item.kind === 'reasoning' ? item.streaming : null,
      ),
    ).toEqual([false, false]);
  });
});

function toolEvents(turnId: string, startSeq: number, calls: { id: string; name: string }[]) {
  return calls.flatMap((call, index) => [
    event(startSeq + index * 2, {
      type: 'tool.started' as const,
      turnId,
      toolCallId: call.id,
      name: call.name,
      input: { command: `${call.name} --run` },
    }),
    event(startSeq + index * 2 + 1, {
      type: 'tool.finished' as const,
      turnId,
      toolCallId: call.id,
      output: `${call.name} ok`,
      isError: false,
    }),
  ]);
}

describe('tool grouping', () => {
  it('folds four consecutive tool calls into one summary row', () => {
    const items = groupTimeline({
      events: toolEvents('turn-1', 1, [
        { id: 'c1', name: 'read' },
        { id: 'c2', name: 'bash' },
        { id: 'c3', name: 'write' },
        { id: 'c4', name: 'edit' },
      ]),
      userMessages: [],
      approvals: {},
    });

    expect(items).toHaveLength(1);
    const group = items[0];
    if (group?.kind !== 'tool-group') throw new Error('Expected a tool group.');
    expect(group.tools.map((tool) => tool.name)).toEqual(['read', 'bash', 'write', 'edit']);
    expect(group.tools.every((tool) => !tool.running)).toBe(true);
    expect(toolGroupSummary(group.tools.length)).toBe('Ran 4 tools');
  });

  it('keeps a lone tool call as its own row', () => {
    const items = groupTimeline({
      events: toolEvents('turn-1', 1, [{ id: 'c1', name: 'bash' }]),
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => item.kind)).toEqual(['tool']);
  });

  it('breaks a run at assistant text so only adjacent calls group', () => {
    const items = groupTimeline({
      events: [
        ...toolEvents('turn-1', 1, [
          { id: 'c1', name: 'read' },
          { id: 'c2', name: 'bash' },
        ]),
        event(5, { type: 'text.delta', turnId: 'turn-1', text: 'Done.' }),
        ...toolEvents('turn-1', 6, [
          { id: 'c3', name: 'grep' },
          { id: 'c4', name: 'bash' },
        ]),
      ],
      userMessages: [],
      approvals: {},
    });

    expect(items.map((item) => item.kind)).toEqual(['tool-group', 'assistant', 'tool-group']);
  });

  it('does not fold across a notice or approval row', () => {
    const items: TimelineItem[] = [
      {
        kind: 'tool',
        key: 'tool-a',
        turnId: 'turn-1',
        toolCallId: 'a',
        name: 'bash',
        input: {},
        output: '',
        isError: false,
        running: false,
        startedAt: null,
        finishedAt: null,
      },
      {
        kind: 'notice',
        key: 'notice-1',
        tone: 'info',
        text: 'Session ended: complete',
      },
      {
        kind: 'tool',
        key: 'tool-b',
        turnId: 'turn-1',
        toolCallId: 'b',
        name: 'bash',
        input: {},
        output: '',
        isError: false,
        running: false,
        startedAt: null,
        finishedAt: null,
      },
    ];

    expect(collapseToolRuns(items).map((item) => item.kind)).toEqual(['tool', 'notice', 'tool']);
  });
});

describe('toolInputText', () => {
  it('renders a shell command raw instead of escaped JSON', () => {
    expect(toolInputText({ command: 'git rm src/legacy.ts && git commit -m "drop legacy"' })).toBe(
      'git rm src/legacy.ts && git commit -m "drop legacy"',
    );
    expect(toolInputText('echo hello')).toBe('echo hello');
  });

  it('falls back to pretty JSON for tools without a command', () => {
    expect(toolInputText({ path: 'src/index.ts' })).toBe('{\n  "path": "src/index.ts"\n}');
    expect(toolInputText(undefined)).toBe('');
  });
});

describe('toolSummary', () => {
  it('prefers known keys and collapses whitespace', () => {
    expect(toolSummary({ file_path: '/tmp/a b.ts' })).toBe('/tmp/a b.ts');
    expect(toolSummary({ other: 'fallback value' })).toBe('fallback value');
    expect(toolSummary('plain string')).toBe('plain string');
    expect(toolSummary(null)).toBe('');
  });

  it('truncates long values', () => {
    const summary = toolSummary({ command: 'a'.repeat(200) });
    expect(summary.length).toBe(80);
    expect(summary.endsWith('...')).toBe(true);
  });
});

function subagent(overrides: Partial<SubagentTimelineInput> = {}): SubagentTimelineInput {
  return {
    childId: 'child-a',
    type: 'explorer',
    status: 'running',
    task: 'Map the repo',
    ...overrides,
  };
}

/** One parent turn that spawns every child, then a later turn with no children. */
function spawnEvents(children: readonly SubagentTimelineInput[]): ThreadEventRow[] {
  const rows: ThreadEventRow[] = [
    event(1, { type: 'turn.started', turnId: 'turn-1' }),
    event(2, { type: 'text.delta', turnId: 'turn-1', text: 'Delegating' }),
  ];
  children.forEach((child, index) => {
    rows.push(
      event(3 + index * 2, {
        type: 'tool.started',
        turnId: 'turn-1',
        toolCallId: `spawn-${child.childId}`,
        name: 'subagent',
        input: { type: child.type, task: child.task ?? '' },
      }),
      event(4 + index * 2, {
        type: 'tool.finished',
        turnId: 'turn-1',
        toolCallId: `spawn-${child.childId}`,
        output: `Spawned ${child.childId}`,
        isError: false,
      }),
    );
  });
  rows.push(
    event(90, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
    event(91, { type: 'turn.started', turnId: 'turn-2' }),
    event(92, { type: 'text.delta', turnId: 'turn-2', text: 'Meanwhile' }),
    event(93, { type: 'turn.finished', turnId: 'turn-2', reason: 'complete' }),
  );
  return rows;
}

function groupSubagents(children: readonly SubagentTimelineInput[]): TimelineItem[] {
  return groupTimeline({
    events: spawnEvents(children),
    userMessages: [],
    approvals: {},
    subagents: children,
    threadId: 'thread-1',
  });
}

function subagentIds(items: readonly TimelineItem[]): string[] {
  return items.flatMap((item) => (item.kind === 'subagent' ? [item.childId] : []));
}

function positions(items: readonly TimelineItem[]): [string, number][] {
  return items.flatMap((item, index) =>
    item.kind === 'subagent' ? [[item.childId, index] as [string, number]] : [],
  );
}

describe('subagent timeline rows', () => {
  it('keeps two settled rows and folds three live children after them', () => {
    const items = groupSubagents([
      subagent({ childId: 'child-a', status: 'done' }),
      subagent({ childId: 'child-b', status: 'done' }),
      subagent({ childId: 'child-c', status: 'running', type: 'worker' }),
      subagent({ childId: 'child-d', status: 'queued' }),
      subagent({ childId: 'child-e', status: 'running' }),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      'assistant',
      'tool-group',
      'subagent',
      'subagent',
      'subagent-group',
      'assistant',
    ]);
    expect(subagentIds(items)).toEqual(['child-a', 'child-b']);

    const folded = items[4];
    if (folded?.kind !== 'subagent-group') throw new Error('Expected the folded row.');
    expect(folded.key).toBe('subagents-live-thread-1');
    expect(folded.children.map((child) => child.childId)).toEqual([
      'child-c',
      'child-d',
      'child-e',
    ]);
    expect(subagentGroupLabel(folded.children.length)).toBe('3 subagents');
    // The row sits after the last settled child and before the next non-agent row.
    expect(items[5]?.kind).toBe('assistant');
  });

  it('leaves the settled rows at the same indices with or without live children', () => {
    const settled = [
      subagent({ childId: 'child-a', status: 'done' }),
      subagent({ childId: 'child-b', status: 'done' }),
    ];
    const before = groupSubagents(settled);
    const after = groupSubagents([...settled, subagent({ childId: 'child-c' })]);

    expect(positions(after)).toEqual(positions(before));
    expect(positions(before)).toEqual([
      ['child-a', 2],
      ['child-b', 3],
    ]);
  });

  it('renders no folded row when every child has settled', () => {
    const items = groupSubagents([
      subagent({ childId: 'child-a', status: 'done' }),
      subagent({ childId: 'child-b', status: 'failed' }),
      subagent({ childId: 'child-c', status: 'cancelled' }),
    ]);

    expect(items.some((item) => item.kind === 'subagent-group')).toBe(false);
    expect(subagentIds(items)).toEqual(['child-a', 'child-b', 'child-c']);
  });

  it('labels a single live child in the singular', () => {
    const items = groupSubagents([subagent({ childId: 'child-a' })]);
    const folded = items.find((item) => item.kind === 'subagent-group');
    if (folded?.kind !== 'subagent-group') throw new Error('Expected the folded row.');

    expect(folded.children).toHaveLength(1);
    expect(subagentGroupLabel(folded.children.length)).toBe('1 subagent');
  });

  it('treats a queued child as live', () => {
    const items = groupSubagents([subagent({ childId: 'child-a', status: 'queued' })]);
    const folded = items.find((item) => item.kind === 'subagent-group');
    if (folded?.kind !== 'subagent-group') throw new Error('Expected the folded row.');

    expect(folded.children.map((child) => child.status)).toEqual(['queued']);
  });

  it('keeps failed and cancelled children as their own rows', () => {
    const items = groupSubagents([
      subagent({ childId: 'child-a', status: 'failed' }),
      subagent({ childId: 'child-b', status: 'cancelled' }),
      subagent({ childId: 'child-c', status: 'running' }),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      'assistant',
      'tool-group',
      'subagent',
      'subagent',
      'subagent-group',
      'assistant',
    ]);
    expect(subagentIds(items)).toEqual(['child-a', 'child-b']);
  });

  it('takes the first live row place when nothing has settled yet', () => {
    const items = groupSubagents([
      subagent({ childId: 'child-a' }),
      subagent({ childId: 'child-b' }),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      'assistant',
      'tool-group',
      'subagent-group',
      'assistant',
    ]);
    expect(items[2]?.kind === 'subagent-group' && items[2].children.length).toBe(2);
  });

  it('matches a live spawn call by its task before the child id is in the output', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'turn.started', turnId: 'turn-1' }),
        event(2, {
          type: 'tool.started',
          turnId: 'turn-1',
          toolCallId: 'spawn-1',
          name: 'subagent',
          input: { type: 'explorer', task: 'Map the repo' },
        }),
        event(3, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
      ],
      userMessages: [],
      approvals: {},
      subagents: [subagent({ childId: 'child-a', task: 'Map the repo' })],
      threadId: 'thread-1',
    });

    expect(items.map((item) => item.kind)).toEqual(['tool', 'subagent-group']);
  });

  it('keeps a child whose spawn row is missing instead of dropping it', () => {
    const items = groupTimeline({
      events: [
        event(1, { type: 'turn.started', turnId: 'turn-1' }),
        event(2, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
      ],
      userMessages: [],
      approvals: {},
      subagents: [subagent({ childId: 'orphan', status: 'done', task: 'Unmatched' })],
      threadId: 'thread-1',
    });

    expect(items.map((item) => item.kind)).toEqual(['subagent']);
    expect(subagentIds(items)).toEqual(['orphan']);
  });
});

describe('trimmed transcript', () => {
  it('renders the rows that stay and the summary of the range that went', () => {
    const events = [
      event(1, {
        type: 'tool.started',
        turnId: 'turn-1',
        toolCallId: 'call_1',
        name: 'bash',
        input: { command: 'first' },
      }),
      event(2, {
        type: 'tool.finished',
        turnId: 'turn-1',
        toolCallId: 'call_1',
        output: 'ok',
        isError: false,
      }),
      event(3, {
        type: 'tool.started',
        turnId: 'turn-2',
        toolCallId: 'call_2',
        name: 'bash',
        input: { command: 'second' },
      }),
      event(4, {
        type: 'tool.finished',
        turnId: 'turn-2',
        toolCallId: 'call_2',
        output: 'ok',
        isError: false,
      }),
      event(5, { type: 'text.delta', turnId: 'turn-2', text: 'done' }),
    ];

    const trimmed = trimThreadEvents(events, 4);
    expect(trimmed).toHaveLength(4);

    const items = groupTimeline({ events: trimmed, userMessages: [], approvals: {} });
    const notice = items.find((item) => item.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('expected the trim summary notice');
    expect(notice.text).toContain('Trimmed 2 events (1 tool call)');
    expect(items.some((item) => item.kind === 'tool' && item.toolCallId === 'call_2')).toBe(true);
    expect(items.some((item) => item.kind === 'assistant' && item.text === 'done')).toBe(true);

    const blocks = groupTurnBlocks(items);
    expect(blocks.some((block) => block.kind === 'tools')).toBe(true);
    expect(blocks.some((block) => block.kind === 'notice')).toBe(true);
    const html = renderToStaticMarkup(createElement(NoticeRow, { item: notice }));
    expect(html).toContain('Trimmed 2 events (1 tool call)');
    expect(html).toContain('full transcript is still stored');
  });
});
