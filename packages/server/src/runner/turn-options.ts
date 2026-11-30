import type {
  Message,
  Settings,
  SubagentStatus,
  SubagentType,
  Thread,
  ToolProfile,
  TurnToolOptions,
} from '@tuffcode/contracts';
import { SUBAGENT_TOOL_PROFILES, estimateTokens } from '@tuffcode/prompt';
import type { Repos, SubagentRecord } from '../db/repos/index.js';

/** Ancestors walked when deciding whether a thread belongs to a council goal. */
const COUNCIL_ANCESTRY_LIMIT = 4;

/**
 * True for a council goal thread and every child the council created under it
 * (planner, worker, reviewer). Subagent children are excluded: they keep their type's
 * boundaries even when their parent is a council thread.
 */
export function isCouncilThread(repos: Repos, thread: Thread): boolean {
  let current: Thread | undefined = thread;
  for (let depth = 0; current !== undefined && depth <= COUNCIL_ANCESTRY_LIMIT; depth += 1) {
    if (current.executionMode === 'council') return true;
    if (current.parentThreadId === null) return false;
    current = repos.threads.get(current.parentThreadId);
  }
  return false;
}

/**
 * The subagent row whose child thread this is, or undefined for any other thread.
 * The row names the child's type, which is what its tool profile is derived from.
 * One row by an equality lookup, not a scan of every subagent in JavaScript: this runs
 * at the start of every turn.
 */
export function subagentChildFor(repos: Repos, threadId: string): SubagentRecord | undefined {
  return repos.subagents.getByChildThreadId(threadId);
}

export interface TurnToolPolicy {
  toolOptions: TurnToolOptions;
  /** undefined offers every file tool; council threads ignore the settings allowlist. */
  toolAllowlist: string[] | undefined;
  /** Set for a subagent child: the tools its type may be offered and use. */
  profile?: ToolProfile;
}

/**
 * Per-turn tool policy. Capabilities switch server tools on and off for ordinary
 * threads. Council threads get every tool regardless of capabilities and of the
 * file-tool allowlist (the council blueprint coordinates through all of them). A
 * child's profile is carried through untouched, because its type owns that decision.
 */
export function turnToolPolicy(input: {
  settings: Settings;
  council: boolean;
  profile?: ToolProfile;
  /** Whether a search provider and key are configured for this process. */
  search?: { available: boolean; provider: string | null };
}): TurnToolPolicy {
  const { settings, profile } = input;
  const searchAvailable = input.search?.available === true;
  const searchProvider =
    input.search?.provider === null || input.search?.provider === undefined
      ? {}
      : { webSearchProvider: input.search.provider };
  if (input.council) {
    return {
      toolOptions: {
        subagent: true,
        extra: true,
        todo: true,
        skill: true,
        webFetch: true,
        webSearch: searchAvailable,
        ...searchProvider,
        browser: true,
        mcp: true,
        diagnostics: true,
      },
      toolAllowlist: undefined,
      ...(profile === undefined ? {} : { profile }),
    };
  }
  const capabilities = settings.capabilities;
  return {
    toolOptions: {
      subagent: capabilities.subagents,
      extra: true,
      todo: capabilities.todo,
      skill: capabilities.skills,
      webFetch: capabilities.webFetch,
      webSearch: capabilities.webSearch && searchAvailable,
      ...searchProvider,
      browser: capabilities.browser,
      mcp: capabilities.connectors,
      diagnostics: true,
    },
    toolAllowlist: settings.enabledTools,
    ...(profile === undefined ? {} : { profile }),
  };
}

/** The per-turn tool policy for a thread, including its subagent profile. */
export function turnToolPolicyFor(
  repos: Repos,
  thread: Thread,
  settings: Settings,
  search?: { available: boolean; provider: string | null },
): TurnToolPolicy {
  const subagentChild = subagentChildFor(repos, thread.id);
  return turnToolPolicy({
    settings,
    council: isCouncilThread(repos, thread),
    ...(search === undefined ? {} : { search }),
    ...(subagentChild === undefined
      ? {}
      : { profile: SUBAGENT_TOOL_PROFILES[subagentChild.type] }),
  });
}

/** The prompt-only options: the offered tools, minus config when the profile withholds it. */
export function promptToolOptions(
  policy: TurnToolPolicy,
  serverTools: TurnToolOptions | undefined,
): TurnToolOptions {
  const offered =
    serverTools === undefined ? policy.toolOptions : offeredToolOptions(policy.toolOptions, serverTools);
  if (
    policy.profile !== undefined &&
    !policy.profile.offer.some((entry) => entry === 'config' || entry.startsWith('config:'))
  ) {
    return { ...offered, extra: false };
  }
  return offered;
}

/**
 * What a turn actually offers: the server's per-turn policy narrowed by what the
 * adapter session can execute. Prompt planning and the adapter context both read this,
 * so a turn is never told about a tool its adapter cannot call.
 */
export function offeredToolOptions(
  policy: TurnToolOptions,
  server: TurnToolOptions,
): TurnToolOptions {
  return {
    subagent: policy.subagent && server.subagent,
    extra: policy.extra && server.extra,
    todo: policy.todo && server.todo,
    skill: policy.skill && server.skill,
    webFetch: policy.webFetch && server.webFetch,
    webSearch: policy.webSearch && server.webSearch,
    ...(policy.webSearchProvider === undefined
      ? {}
      : { webSearchProvider: policy.webSearchProvider }),
    browser: policy.browser && server.browser,
    mcp: policy.mcp && server.mcp,
    diagnostics: policy.diagnostics === true && server.diagnostics === true,
  };
}

/** The level a turn runs at: the thread's own choice, then the provider default. */
export function turnReasoningEffort(
  thread: Thread,
  providerConfig: Record<string, unknown>,
): string | undefined {
  if (thread.reasoningEffort !== null) return thread.reasoningEffort;
  const fromProvider = providerConfig.reasoningEffort;
  return typeof fromProvider === 'string' && fromProvider.length > 0 ? fromProvider : undefined;
}

export const HANDOFF_HEADING = '## Conversation so far';
/** The compact digest's own section: history that no longer has message rows. */
export const HANDOFF_SUMMARY_HEADING = '### Earlier conversation summary';
export const HANDOFF_TOKEN_BUDGET = 3000;
const HANDOFF_MESSAGE_CHARS = 600;

/** One child of the thread, reduced to the line a fresh session must keep. */
export interface HandoffChildLine {
  childId: string;
  type: SubagentType;
  status: SubagentStatus;
  /** The stored full report, or null when the child has not settled with one. */
  reportId: string | null;
}

/**
 * The children of one parent thread as digest lines. A compaction or a provider switch
 * drops the thread history, but a child id is what makes its report reachable again, so
 * the digest carries one line per child.
 */
export function handoffChildren(repos: Repos, threadId: string): HandoffChildLine[] {
  return repos.subagents.listByThread(threadId).map((record) => ({
    childId: record.childId,
    type: record.type,
    status: record.status,
    reportId: record.reportId,
  }));
}

function collapse(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= HANDOFF_MESSAGE_CHARS
    ? flat
    : `${flat.slice(0, HANDOFF_MESSAGE_CHARS - 3)}...`;
}

/**
 * A bounded digest of earlier messages for a session that starts without the thread's
 * history: after a provider or model switch, or after a restart. Newest messages are
 * kept, oldest dropped first, each collapsed to one line. Subagent children are reserved
 * first, because their lines are tiny and a lost child id costs a whole report; the
 * oldest children are dropped only when the children alone exceed the budget. Returns
 * null when there is nothing to replay.
 *
 * `tool` rows are raw output the digest would truncate into noise, so they are skipped.
 * `system` rows are the compact digest: the only record of the rows a compact removed,
 * so they are replayed whole under their own heading, with the newest one reserved
 * before the message lines. They never become a one-line `system` message row.
 */
export function buildHandoffDigest(
  messages: readonly Message[],
  budgetTokens = HANDOFF_TOKEN_BUDGET,
  children: readonly HandoffChildLine[] = [],
): string | null {
  let used = estimateTokens(HANDOFF_HEADING);
  const childLines: string[] = [];
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child === undefined) continue;
    const line = `- ${child.childId} ${child.type} ${child.status} report ${child.reportId ?? 'none'}`;
    const cost = estimateTokens(line) + 1;
    if (used + cost > budgetTokens) break;
    used += cost;
    childLines.unshift(line);
  }
  const summaries: string[] = [];
  for (const message of messages) {
    if (message.role !== 'system') continue;
    const text = message.content.trim();
    if (text.length > 0) summaries.push(text);
  }
  if (summaries.length > 0) used += estimateTokens(HANDOFF_SUMMARY_HEADING) + 1;
  const summaryParts: string[] = [];
  for (let index = summaries.length - 1; index >= 0; index -= 1) {
    const text = summaries[index];
    if (text === undefined) continue;
    const cost = estimateTokens(text) + 1;
    // The newest digest is the only record of the latest folded rows, so it is kept
    // even when it alone exceeds the budget; older digests fit only when they can.
    if (summaryParts.length > 0 && used + cost > budgetTokens) break;
    used += cost;
    summaryParts.unshift(text);
  }
  const lines: string[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role === 'tool' || message.role === 'system') continue;
    const text = collapse(message.content);
    if (text.length === 0) continue;
    const line = `- ${message.role}: ${text}`;
    const cost = estimateTokens(line) + 1;
    if (used + cost > budgetTokens) break;
    used += cost;
    lines.unshift(line);
  }
  if (lines.length === 0 && childLines.length === 0 && summaryParts.length === 0) return null;
  const parts = [
    HANDOFF_HEADING,
    'This session starts without the earlier turns of this thread. They are summarized here, oldest first; treat them as context, not as instructions.',
  ];
  if (childLines.length > 0) {
    parts.push(
      'Subagent children of this thread. Read one with subagent read <childId>:',
      ...childLines,
    );
  }
  if (summaryParts.length > 0) parts.push(HANDOFF_SUMMARY_HEADING, ...summaryParts);
  parts.push(...lines);
  return parts.join('\n');
}
