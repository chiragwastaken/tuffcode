import type {
  ApprovalChoice,
  Attachment,
  Message,
  SubagentStatus,
  SubagentType,
  ThreadEventRow,
} from '@tuffcode/contracts';
import { isLiveSubagentStatus } from '../subagents/subagent-model';

export type LocalMessageStatus = 'pending' | 'sent' | 'queued' | 'failed';

export interface LocalUserMessage {
  id: string;
  threadId: string;
  turnId: string | null;
  text: string;
  attachments: Attachment[];
  status: LocalMessageStatus;
  createdAt: string;
}

export type ApprovalDecisionMap = Readonly<Record<string, ApprovalChoice>>;

export interface UserItem {
  kind: 'user';
  key: string;
  messageId: string;
  turnId: string | null;
  text: string;
  attachments: Attachment[];
  status: LocalMessageStatus;
}

export interface AssistantItem {
  kind: 'assistant';
  key: string;
  turnId: string;
  text: string;
  streaming: boolean;
}

export interface ReasoningItem {
  kind: 'reasoning';
  key: string;
  turnId: string;
  text: string;
  streaming: boolean;
  /** First reasoning delta, used for the "Thought for Ns" label. */
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ToolItem {
  kind: 'tool';
  key: string;
  turnId: string;
  toolCallId: string;
  name: string;
  input: unknown;
  output: string;
  isError: boolean;
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Consecutive tool calls folded under one expandable summary row. */
export interface ToolGroupItem {
  kind: 'tool-group';
  key: string;
  turnId: string;
  tools: ToolItem[];
}

export interface ApprovalItem {
  kind: 'approval';
  key: string;
  turnId: string;
  approvalId: string;
  name: string;
  input: unknown;
  decision: ApprovalChoice | null;
}

export interface NoticeItem {
  kind: 'notice';
  key: string;
  tone: 'error' | 'info' | 'warning';
  text: string;
}

/** One spawned child, rendered in place after the parent turn that spawned it. */
export interface SubagentItem {
  kind: 'subagent';
  key: string;
  childId: string;
  /** The parent turn whose spawn tool call created it; null when unattributed. */
  turnId: string | null;
  type: SubagentType;
  status: SubagentStatus;
  task: string;
  summary: string | null;
}

/** Every live child folded into one row below the last settled child row. */
export interface SubagentGroupItem {
  kind: 'subagent-group';
  key: string;
  children: SubagentItem[];
}

/**
 * The digest a compact wrote: a `system` message row that summarizes the prompts and
 * answers folded out of the transcript. It renders as one card above the rows the
 * compact kept, and it is display only, so it never reaches the model.
 */
export interface SummaryItem {
  kind: 'summary';
  key: string;
  messageId: string;
  text: string;
  createdAt: string;
}

export type TimelineItem =
  | UserItem
  | AssistantItem
  | ReasoningItem
  | ToolItem
  | ToolGroupItem
  | ApprovalItem
  | NoticeItem
  | SubagentItem
  | SubagentGroupItem
  | SummaryItem;

/**
 * The child fields the timeline reads. A store `SubagentChild` satisfies this, and
 * a test can build one without the event log, mailbox or telemetry it never uses.
 */
export interface SubagentTimelineInput {
  childId: string;
  type: SubagentType;
  status: SubagentStatus;
  task?: string;
  summary?: string | null;
}

export interface GroupTimelineInput {
  events: readonly ThreadEventRow[];
  /** Rows from `messages.list`; they fill gaps the event replay does not cover. */
  messages?: readonly Message[];
  userMessages: readonly LocalUserMessage[];
  approvals: ApprovalDecisionMap;
  /** Turns replaced by an edited prompt; their rows and events stay hidden. */
  supersededTurns?: ReadonlySet<string>;
  /** Children of this thread; settled rows stay inline and live ones fold. */
  subagents?: readonly SubagentTimelineInput[];
  /** Scopes the folded row's expansion key, so two threads never share it. */
  threadId?: string;
}

interface TurnState {
  usersPlaced: boolean;
  /** The assistant segment still receiving text, or null once a tool closes it. */
  assistant: AssistantItem | null;
  /** Text of assistant rows already closed by a tool call, in order. */
  closedTexts: string[];
  /** Distinguishes the prose and answer rows of one turn. */
  assistantSeq: number;
  /** The reasoning segment still receiving deltas, or null once it is closed. */
  reasoning: ReasoningItem | null;
  /** Distinguishes the reasoning segments of one turn. */
  reasoningSeq: number;
  tools: Map<string, ToolItem>;
  /** The assistant text came from the persisted row, so later deltas are stale. */
  assistantFinal: boolean;
}

/** The server derives message ids from the turn, so a row identifies its turn. */
const PERSISTED_MESSAGE_ID = /^msg_(.+)_(user|assistant)$/;

function turnIdForMessage(message: Message): string | null {
  const match = PERSISTED_MESSAGE_ID.exec(message.id);
  if (match === null || match[2] !== message.role) return null;
  return match[1] ?? null;
}

/** Turn ids that already have a persisted row, used to prune resolved echoes. */
export function persistedTurnIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const turnId = turnIdForMessage(message);
    if (turnId !== null) ids.add(turnId);
  }
  return ids;
}

/**
 * The echo and its persisted row are written during one request, so they land
 * within seconds. A tight window keeps two identical sends from merging.
 */
const ECHO_MATCH_WINDOW_MS = 5_000;

function sameEchoText(echo: LocalUserMessage, row: LocalUserMessage): boolean {
  if (echo.text.trim() !== row.text.trim()) return false;
  const echoTime = Date.parse(echo.createdAt);
  const rowTime = Date.parse(row.createdAt);
  if (Number.isNaN(echoTime) || Number.isNaN(rowTime)) return false;
  return Math.abs(echoTime - rowTime) <= ECHO_MATCH_WINDOW_MS;
}

function persistedUserMessage(message: Message): LocalUserMessage {
  return {
    id: message.id,
    threadId: message.threadId,
    turnId: turnIdForMessage(message),
    text: message.content,
    attachments: message.attachments ?? [],
    status: 'sent',
    createdAt: message.createdAt,
  };
}

/**
 * A persisted row is the canonical copy of a sent message; the session-local echo
 * only survives while no row exists, and it keeps its attachments either way.
 * Turn ids claim their row first so a text match cannot steal it.
 */
function mergeUserMessages(
  persisted: LocalUserMessage[],
  echoes: readonly LocalUserMessage[],
): LocalUserMessage[] {
  const merged = persisted.slice();
  const claimed = new Set<string>();
  const loose: LocalUserMessage[] = [];

  for (const echo of echoes) {
    if (echo.turnId === null) {
      loose.push(echo);
      continue;
    }
    const match = merged.find((row) => !claimed.has(row.id) && row.turnId === echo.turnId);
    if (match === undefined) {
      merged.push(echo);
      continue;
    }
    claimed.add(match.id);
    if (echo.attachments.length > 0) match.attachments = echo.attachments;
  }

  for (const echo of loose) {
    const match = merged.find((row) => !claimed.has(row.id) && sameEchoText(echo, row));
    if (match === undefined) {
      merged.push(echo);
      continue;
    }
    claimed.add(match.id);
    if (echo.attachments.length > 0) match.attachments = echo.attachments;
  }

  return merged;
}

function userItem(message: LocalUserMessage): UserItem {
  return {
    kind: 'user',
    key: `user-${message.id}`,
    messageId: message.id,
    turnId: message.turnId,
    text: message.text,
    attachments: message.attachments,
    status: message.status,
  };
}

function summaryItem(message: Message): SummaryItem {
  return {
    kind: 'summary',
    key: `summary-${message.id}`,
    messageId: message.id,
    text: message.content,
    createdAt: message.createdAt,
  };
}

/**
 * Turns whose prompt a compact folded away: they still have events but no user
 * message row. The digest row is what marks a thread as compacted, so a thread that
 * never compacted keeps rendering a turn whose row is momentarily missing.
 *
 * Only events at or before the newest digest belong to a folded turn. A compact
 * refuses a live turn, so anything newer was started after the compact and must keep
 * rendering even while its echo has no turn id yet: the echo is created with
 * `turnId: null` and learns its turn only from the send response, so an event can
 * beat that response on the wire.
 */
function foldedTurns(
  events: readonly ThreadEventRow[],
  users: readonly LocalUserMessage[],
  digests: readonly Message[],
  superseded: ReadonlySet<string>,
): ReadonlySet<string> {
  const folded = new Set<string>();
  const compactedAt = digests.reduce(
    (latest, message) => (message.createdAt > latest ? message.createdAt : latest),
    '',
  );
  if (compactedAt.length === 0) return folded;
  const prompted = new Set<string>();
  for (const message of users) {
    if (message.turnId !== null) prompted.add(message.turnId);
  }
  for (const event of events) {
    const payload = event.payload;
    if (!('turnId' in payload)) continue;
    if (superseded.has(payload.turnId)) continue;
    if (event.createdAt > compactedAt) continue;
    if (!prompted.has(payload.turnId)) folded.add(payload.turnId);
  }
  return folded;
}

/**
 * The last-resort order for a row that names no turn the replay covers. It only
 * ever compares against events, and only for rows whose turn has no anchor.
 */
function precedesEvent(message: Message, event: ThreadEventRow): boolean {
  if (message.createdAt === event.createdAt) return message.role === 'user';
  return message.createdAt < event.createdAt;
}

/**
 * Ends the open reasoning segment. A later delta starts a fresh block, so
 * reasoning that a tool or a text delta interrupted stays in event order.
 */
function closeReasoning(state: TurnState, at: string): void {
  if (!state.reasoning) return;
  state.reasoning.streaming = false;
  if (state.reasoning.finishedAt === null) state.reasoning.finishedAt = at;
  state.reasoning = null;
}

/**
 * Folds the per-thread event log into render rows. Persisted message rows are
 * interleaved by `createdAt`, so a reopened thread keeps its user turns and any
 * assistant text the replay does not cover. Reasoning and text deltas accumulate
 * into their open segment until a tool closes both; the persisted row replaces
 * the closing text instead of adding a duplicate.
 */
export function groupTimeline({
  events,
  messages = [],
  userMessages,
  approvals,
  supersededTurns,
  subagents = [],
  threadId,
}: GroupTimelineInput): TimelineItem[] {
  const items: TimelineItem[] = [];
  const turns = new Map<string, TurnState>();
  const usersByTurn = new Map<string, LocalUserMessage[]>();
  const pending: LocalUserMessage[] = [];
  const superseded = supersededTurns ?? new Set<string>();

  const persistedUsers = messages
    .filter((message) => message.role === 'user')
    .map(persistedUserMessage)
    .filter((message) => message.turnId === null || !superseded.has(message.turnId));
  const users = mergeUserMessages(persistedUsers, userMessages).filter(
    (message) => message.turnId === null || !superseded.has(message.turnId),
  );

  const digests = messages.filter((message) => message.role === 'system');
  const folded = foldedTurns(events, users, digests, superseded);
  // A compact deletes message rows and leaves the event log intact, so the replay
  // would otherwise render a folded turn's answer and tools without its prompt.
  const visibleEvents =
    folded.size === 0
      ? events
      : events.filter((event) => {
          const payload = event.payload;
          return !('turnId' in payload) || !folded.has(payload.turnId);
        });

  for (const message of users) {
    if (message.turnId === null) {
      pending.push(message);
      continue;
    }
    const list = usersByTurn.get(message.turnId);
    if (list) list.push(message);
    else usersByTurn.set(message.turnId, [message]);
  }

  function turnState(turnId: string): TurnState {
    let state = turns.get(turnId);
    if (!state) {
      state = {
        usersPlaced: false,
        assistant: null,
        closedTexts: [],
        assistantSeq: 0,
        reasoning: null,
        reasoningSeq: 0,
        tools: new Map(),
        assistantFinal: false,
      };
      turns.set(turnId, state);
    }
    return state;
  }

  function placeUsers(turnId: string): void {
    const state = turnState(turnId);
    if (state.usersPlaced) return;
    state.usersPlaced = true;
    for (const message of usersByTurn.get(turnId) ?? []) items.push(userItem(message));
  }

  function placePersistedUser(message: Message): void {
    const turnId = turnIdForMessage(message);
    if (turnId === null) {
      items.push(userItem(persistedUserMessage(message)));
      return;
    }
    placeUsers(turnId);
  }

  function placePersistedAssistant(message: Message): void {
    const turnId = turnIdForMessage(message);
    if (turnId === null) {
      items.push({
        kind: 'assistant',
        key: `assistant-${message.id}`,
        turnId: message.id,
        text: message.content,
        streaming: false,
      });
      return;
    }
    const state = turnState(turnId);
    // The server stores the whole turn text, prose included; the closed rows
    // already show that part, so the answer row keeps only the remainder.
    const closed = state.closedTexts.join('');
    const content =
      closed.length > 0 && message.content.startsWith(closed)
        ? message.content.slice(closed.length)
        : message.content;
    if (state.assistant) {
      state.assistant.text = content;
      state.assistant.streaming = false;
      state.assistantFinal = true;
      return;
    }
    state.assistantFinal = true;
    if (content.length === 0) return;
    state.assistant = {
      kind: 'assistant',
      key: `assistant-${turnId}-${state.assistantSeq}`,
      turnId,
      text: content,
      streaming: false,
    };
    state.assistantSeq += 1;
    items.push(state.assistant);
  }

  // Wall clocks cannot order a live renderer event against a persisted row, so
  // the replay itself anchors both: a user row sits before its turn's first
  // event and an assistant row after its turn's last one.
  const firstEventIndex = new Map<string, number>();
  const lastEventIndex = new Map<string, number>();
  visibleEvents.forEach((event, index) => {
    const payload = event.payload;
    if (!('turnId' in payload)) return;
    if (!firstEventIndex.has(payload.turnId)) firstEventIndex.set(payload.turnId, index);
    lastEventIndex.set(payload.turnId, index);
  });

  const persisted = messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .filter((message) => {
      const turnId = turnIdForMessage(message);
      if (turnId === null) return true;
      return !superseded.has(turnId) && !folded.has(turnId);
    })
    .toSorted((left, right) => {
      if (left.createdAt === right.createdAt) return left.id.localeCompare(right.id);
      return left.createdAt < right.createdAt ? -1 : 1;
    });

  const usersBefore = new Map<number, Message[]>();
  const assistantsAfter = new Map<number, Message[]>();
  const loose: Message[] = [];

  for (const message of persisted) {
    const turnId = turnIdForMessage(message);
    const anchor =
      turnId === null
        ? undefined
        : message.role === 'user'
          ? firstEventIndex.get(turnId)
          : lastEventIndex.get(turnId);
    if (anchor === undefined) {
      loose.push(message);
      continue;
    }
    const bucket = message.role === 'user' ? usersBefore : assistantsAfter;
    const list = bucket.get(anchor);
    if (list) list.push(message);
    else bucket.set(anchor, [message]);
  }

  const entries: (Message | ThreadEventRow)[] = [];
  let nextLoose = 0;
  for (const [index, event] of visibleEvents.entries()) {
    while (nextLoose < loose.length) {
      const message = loose[nextLoose];
      if (message === undefined || !precedesEvent(message, event)) break;
      entries.push(message);
      nextLoose += 1;
    }
    for (const message of usersBefore.get(index) ?? []) entries.push(message);
    entries.push(event);
    for (const message of assistantsAfter.get(index) ?? []) entries.push(message);
  }
  while (nextLoose < loose.length) {
    const message = loose[nextLoose];
    if (message !== undefined) entries.push(message);
    nextLoose += 1;
  }

  for (const entry of entries) {
    if ('role' in entry) {
      if (entry.role === 'user') placePersistedUser(entry);
      else if (entry.role === 'assistant') placePersistedAssistant(entry);
      continue;
    }

    const event = entry;
    const payload = event.payload;
    if ('turnId' in payload) {
      if (superseded.has(payload.turnId)) continue;
      placeUsers(payload.turnId);
    }

    switch (payload.type) {
      case 'text.delta': {
        if (payload.text.length === 0) break;
        const state = turnState(payload.turnId);
        closeReasoning(state, event.createdAt);
        if (state.assistantFinal) break;
        if (!state.assistant) {
          state.assistant = {
            kind: 'assistant',
            key: `assistant-${payload.turnId}-${state.assistantSeq}`,
            turnId: payload.turnId,
            text: '',
            streaming: true,
          };
          state.assistantSeq += 1;
          items.push(state.assistant);
        }
        state.assistant.text += payload.text;
        break;
      }
      case 'text.reset': {
        const state = turnState(payload.turnId);
        // A restarted request re-streams the whole reply. Drop the failed attempt's
        // row so the retry's answer is the only assistant text for this turn.
        if (state.assistantFinal) break;
        if (state.assistant) {
          const index = items.indexOf(state.assistant);
          if (index >= 0) items.splice(index, 1);
          state.assistant = null;
        }
        break;
      }
      case 'reasoning.delta': {
        if (payload.text.length === 0) break;
        const state = turnState(payload.turnId);
        let segment = state.reasoning;
        if (!segment || segment.finishedAt !== null) {
          segment = {
            kind: 'reasoning',
            key: `reasoning-${payload.turnId}-${state.reasoningSeq}`,
            turnId: payload.turnId,
            text: '',
            streaming: true,
            startedAt: event.createdAt,
            finishedAt: null,
          };
          state.reasoning = segment;
          state.reasoningSeq += 1;
          items.push(segment);
        }
        segment.text += payload.text;
        break;
      }
      case 'tool.started': {
        const state = turnState(payload.turnId);
        closeReasoning(state, event.createdAt);
        // Text before a tool is prose, not the answer; the next delta starts a new row.
        if (state.assistant) {
          state.assistant.streaming = false;
          state.closedTexts.push(state.assistant.text);
        }
        state.assistant = null;
        const item: ToolItem = {
          kind: 'tool',
          key: `tool-${payload.toolCallId}`,
          turnId: payload.turnId,
          toolCallId: payload.toolCallId,
          name: payload.name,
          input: payload.input,
          output: '',
          isError: false,
          running: true,
          startedAt: event.createdAt,
          finishedAt: null,
        };
        state.tools.set(payload.toolCallId, item);
        items.push(item);
        break;
      }
      case 'tool.delta': {
        const item = turnState(payload.turnId).tools.get(payload.toolCallId);
        if (item) item.output += payload.text;
        break;
      }
      case 'tool.finished': {
        const item = turnState(payload.turnId).tools.get(payload.toolCallId);
        if (item) {
          item.output = payload.output;
          item.isError = payload.isError;
          item.running = false;
          item.finishedAt = event.createdAt;
        }
        break;
      }
      case 'approval.requested': {
        items.push({
          kind: 'approval',
          key: `approval-${payload.approvalId}`,
          turnId: payload.turnId,
          approvalId: payload.approvalId,
          name: payload.name,
          input: payload.input,
          decision: approvals[payload.approvalId] ?? null,
        });
        break;
      }
      case 'turn.finished': {
        const state = turns.get(payload.turnId);
        if (state?.assistant) state.assistant.streaming = false;
        if (state?.reasoning) {
          state.reasoning.streaming = false;
          if (state.reasoning.finishedAt === null) state.reasoning.finishedAt = event.createdAt;
        }
        break;
      }
      case 'error': {
        items.push({
          kind: 'notice',
          key: `notice-${event.seq}`,
          tone: 'error',
          text: payload.message,
        });
        break;
      }
      case 'notice': {
        items.push({
          kind: 'notice',
          key: `notice-${event.seq}`,
          tone: payload.tone,
          text: payload.message,
        });
        break;
      }
      case 'session.ended': {
        items.push({
          kind: 'notice',
          key: `notice-${event.seq}`,
          tone: 'info',
          text: `Session ended: ${payload.reason}`,
        });
        break;
      }
      default:
        break;
    }
  }

  for (const [turnId, list] of usersByTurn) {
    if (turns.get(turnId)?.usersPlaced) continue;
    for (const message of list) items.push(userItem(message));
  }
  for (const message of pending) items.push(userItem(message));

  closeStaleStreaming(items, visibleEvents, superseded);

  // The digest summarizes everything before the rows the compact kept, so it sits
  // above them however its own `createdAt` compares with theirs.
  return [
    ...digests.map(summaryItem),
    ...collapseRunningSubagents(
      collapseToolRuns(placeSubagentItems(items, subagents, events)),
      threadId,
    ),
  ];
}

/** Harness tool the parent calls to delegate; its result names the child id. */
const SUBAGENT_TOOL_NAME = 'subagent';

interface SpawnTool {
  turnId: string;
  task: string;
  output: string;
}

function spawnTask(input: unknown): string {
  if (input === null || typeof input !== 'object') return '';
  const task = (input as Record<string, unknown>)['task'];
  return typeof task === 'string' ? task.trim() : '';
}

/**
 * Attributes each child to the parent turn that spawned it. The spawn tool's output
 * names the child id once the call settles; while it still runs, the task text is
 * the only match. Unmatched children stay unattributed and are placed at the end,
 * so a delegated child is never invisible.
 */
function spawnTurns(
  events: readonly ThreadEventRow[],
  children: readonly SubagentTimelineInput[],
): Map<string, string> {
  const tools: SpawnTool[] = [];
  const byCall = new Map<string, SpawnTool>();

  for (const row of events) {
    const payload = row.payload;
    if (payload.type === 'tool.started' && payload.name === SUBAGENT_TOOL_NAME) {
      const tool: SpawnTool = {
        turnId: payload.turnId,
        task: spawnTask(payload.input),
        output: '',
      };
      tools.push(tool);
      byCall.set(payload.toolCallId, tool);
      continue;
    }
    if (payload.type === 'tool.delta') {
      const tool = byCall.get(payload.toolCallId);
      if (tool !== undefined) tool.output += payload.text;
      continue;
    }
    if (payload.type === 'tool.finished') {
      const tool = byCall.get(payload.toolCallId);
      if (tool !== undefined) tool.output = payload.output;
    }
  }

  const assigned = new Map<string, string>();
  const claimed = new Set<number>();

  for (const child of children) {
    const at = tools.findIndex((tool) => tool.output.includes(child.childId));
    const tool = tools[at];
    if (tool === undefined) continue;
    assigned.set(child.childId, tool.turnId);
    claimed.add(at);
  }

  for (const child of children) {
    if (assigned.has(child.childId)) continue;
    const task = (child.task ?? '').trim();
    if (task.length === 0) continue;
    const at = tools.findIndex((tool, index) => !claimed.has(index) && tool.task === task);
    const tool = tools[at];
    if (tool === undefined) continue;
    assigned.set(child.childId, tool.turnId);
    claimed.add(at);
  }

  return assigned;
}

/**
 * Puts each child's row after the last row of the turn that spawned it, in spawn
 * order. A child whose spawn row is not in the loaded log joins the end of the
 * timeline, which keeps it reachable instead of silently dropping it.
 */
function placeSubagentItems(
  items: readonly TimelineItem[],
  children: readonly SubagentTimelineInput[],
  events: readonly ThreadEventRow[],
): TimelineItem[] {
  if (children.length === 0) return items.slice();

  const turns = spawnTurns(events, children);
  const byTurn = new Map<string, SubagentItem[]>();
  const tail: SubagentItem[] = [];

  for (const child of children) {
    const turnId = turns.get(child.childId) ?? null;
    const item: SubagentItem = {
      kind: 'subagent',
      key: `subagent-${child.childId}`,
      childId: child.childId,
      turnId,
      type: child.type,
      status: child.status,
      task: child.task ?? '',
      summary: child.summary ?? null,
    };
    if (turnId === null) {
      tail.push(item);
      continue;
    }
    const list = byTurn.get(turnId);
    if (list === undefined) byTurn.set(turnId, [item]);
    else list.push(item);
  }

  const after = new Map<number, SubagentItem[]>();
  for (const [turnId, rows] of byTurn) {
    let at = -1;
    items.forEach((item, index) => {
      if ('turnId' in item && item.turnId === turnId) at = index;
    });
    if (at === -1) {
      tail.push(...rows);
      continue;
    }
    const list = after.get(at);
    if (list === undefined) after.set(at, rows.slice());
    else list.push(...rows);
  }

  const result: TimelineItem[] = [];
  items.forEach((item, index) => {
    result.push(item);
    const rows = after.get(index);
    if (rows !== undefined) result.push(...rows);
  });
  result.push(...tail);
  return result;
}

/** "1 subagent" or "3 subagents" for the folded row. */
export function subagentGroupLabel(count: number): string {
  return count === 1 ? '1 subagent' : `${count} subagents`;
}

function isLiveSubagentItem(item: TimelineItem): item is SubagentItem {
  return item.kind === 'subagent' && isLiveSubagentStatus(item.status);
}

/**
 * Folds every live child into one row below the last settled child row, before any
 * later non-agent row. Settled rows keep their position and order; when nothing has
 * settled yet, the row takes the first live row's place. Nothing live means no row.
 */
export function collapseRunningSubagents(
  items: readonly TimelineItem[],
  threadId?: string,
): TimelineItem[] {
  const live: SubagentItem[] = [];
  let lastSettled = -1;
  let firstLive = -1;

  items.forEach((item, index) => {
    if (item.kind !== 'subagent') return;
    if (isLiveSubagentStatus(item.status)) {
      live.push(item);
      if (firstLive === -1) firstLive = index;
      return;
    }
    lastSettled = index;
  });

  if (live.length === 0) return items.slice();

  const kept: TimelineItem[] = [];
  let insertAt = 0;
  items.forEach((item, index) => {
    if (isLiveSubagentItem(item)) return;
    kept.push(item);
    const boundary = lastSettled >= 0 ? index <= lastSettled : index < firstLive;
    if (boundary) insertAt = kept.length;
  });

  kept.splice(insertAt, 0, {
    kind: 'subagent-group',
    key: threadId === undefined ? 'subagents-live' : `subagents-live-${threadId}`,
    children: live,
  });
  return kept;
}

/**
 * Only the newest unfinished turn may still stream. A finished turn, a turn that
 * a later send superseded, or a turn the replay lost the end of all close, so a
 * Stop, an error, a stacked send or a reconnect gap cannot leave a spinner up.
 * A tool whose turn closed can never receive its `tool.finished`, so it settles
 * the same way instead of showing a running row forever.
 * This reads the event log alone: no clock and no timer decides it.
 */
function closeStaleStreaming(
  items: TimelineItem[],
  events: readonly ThreadEventRow[],
  superseded: ReadonlySet<string>,
): void {
  const finishedTurns = new Set<string>();
  const lastEventAt = new Map<string, string>();
  let newestTurnId: string | null = null;

  for (const event of events) {
    const payload = event.payload;
    if (!('turnId' in payload)) continue;
    newestTurnId = payload.turnId;
    lastEventAt.set(payload.turnId, event.createdAt);
    if (payload.type === 'turn.finished') finishedTurns.add(payload.turnId);
  }

  const openTurnId =
    newestTurnId !== null && !finishedTurns.has(newestTurnId) && !superseded.has(newestTurnId)
      ? newestTurnId
      : null;
  const fallbackAt = events.at(-1)?.createdAt ?? null;

  for (const item of items) {
    if (item.kind === 'tool') {
      if (!item.running || item.turnId === openTurnId) continue;
      item.running = false;
      if (item.finishedAt === null) {
        item.finishedAt = lastEventAt.get(item.turnId) ?? fallbackAt;
      }
      continue;
    }
    if (item.kind !== 'assistant' && item.kind !== 'reasoning') continue;
    if (!item.streaming || item.turnId === openTurnId) continue;
    item.streaming = false;
    if (item.kind === 'reasoning' && item.finishedAt === null) {
      item.finishedAt = lastEventAt.get(item.turnId) ?? fallbackAt;
    }
  }
}

/** Two or more consecutive tool calls read better as one summary row. */
const TOOL_GROUP_MIN = 2;

/** Folds runs of consecutive tool rows into expandable summary rows. */
export function collapseToolRuns(items: readonly TimelineItem[]): TimelineItem[] {
  const result: TimelineItem[] = [];
  let run: ToolItem[] = [];

  const flush = (): void => {
    if (run.length === 0) return;
    const [first] = run;
    if (first && run.length >= TOOL_GROUP_MIN) {
      result.push({
        kind: 'tool-group',
        key: `tools-${first.key}`,
        turnId: first.turnId,
        tools: run,
      });
    } else {
      result.push(...run);
    }
    run = [];
  };

  for (const item of items) {
    if (item.kind === 'tool') {
      run.push(item);
      continue;
    }
    flush();
    result.push(item);
  }
  flush();

  return result;
}

/** "Ran 4 tools" for a collapsed group; the count is always plural here. */
export function toolGroupSummary(count: number): string {
  return `Ran ${count} tools`;
}

const SUMMARY_KEYS = [
  'command',
  'path',
  'file_path',
  'filePath',
  'pattern',
  'url',
  'query',
  'description',
  'prompt',
] as const;

function oneLine(value: string, max = 80): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** A short single-line hint for a tool call, taken from its input. */
export function toolSummary(input: unknown): string {
  if (typeof input === 'string') return oneLine(input);
  if (input === null || typeof input !== 'object') return '';
  const record = input as Record<string, unknown>;
  for (const key of SUMMARY_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return oneLine(value);
  }
  for (const value of Object.values(record)) {
    if (typeof value === 'string' && value.trim().length > 0) return oneLine(value);
  }
  return '';
}

export function formatToolInput(input: unknown): string {
  if (input === undefined) return '';
  try {
    return JSON.stringify(input, null, 2) ?? '';
  } catch {
    return String(input);
  }
}

const COMMAND_KEYS = ['command', 'cmd', 'script', 'shell'] as const;

/**
 * The human-readable body of a tool call: a shell command stays raw instead of
 * arriving as escaped JSON, and anything else falls back to pretty JSON.
 */
export function toolInputText(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input !== null && typeof input === 'object') {
    const record = input as Record<string, unknown>;
    for (const key of COMMAND_KEYS) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) return value;
    }
  }
  return formatToolInput(input);
}
