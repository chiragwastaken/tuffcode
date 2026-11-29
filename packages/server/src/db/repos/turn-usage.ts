import type { DatabaseSync } from 'node:sqlite';
import { asRow, integer, nullableInteger, text, type SqlRow } from '../rows.js';

export type CostSource = 'reported' | 'estimated' | 'unknown';

export interface TurnUsageRecord {
  turnId: string;
  threadId: string;
  providerId: string;
  modelId: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  costUsd: number | null;
  costSource: CostSource;
  createdAt: string;
}

export type TurnUsageInput = TurnUsageRecord;

export interface TurnUsageTotal {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  costUsd: number | null;
}

/** App-wide totals for the local day: known cost, total tokens, and turn count. */
export interface TodayUsageTotal {
  usd: number;
  tokens: number;
  turns: number;
}

export interface TurnUsageRepo {
  /** Replaces the row for one turn; cumulative usage frames must not be summed. */
  upsert(input: TurnUsageInput): TurnUsageRecord;
  get(turnId: string): TurnUsageRecord | undefined;
  listByThread(threadId: string): TurnUsageRecord[];
  totalByThread(threadId: string): TurnUsageTotal;
  /** Sums every thread's rows created on the local day of `now`. */
  todayTotals(now?: Date): TodayUsageTotal;
}

const COLUMNS =
  'turn_id, thread_id, provider_id, model_id, input_tokens, cached_input_tokens, ' +
  'cache_write_input_tokens, output_tokens, reasoning_output_tokens, cost_usd, ' +
  'cost_source, created_at';

function mapRow(row: SqlRow): TurnUsageRecord {
  return {
    turnId: text(row, 'turn_id'),
    threadId: text(row, 'thread_id'),
    providerId: text(row, 'provider_id'),
    modelId: text(row, 'model_id'),
    inputTokens: integer(row, 'input_tokens'),
    cachedInputTokens: integer(row, 'cached_input_tokens'),
    cacheWriteInputTokens: integer(row, 'cache_write_input_tokens'),
    outputTokens: integer(row, 'output_tokens'),
    reasoningOutputTokens: integer(row, 'reasoning_output_tokens'),
    costUsd: nullableInteger(row, 'cost_usd'),
    costSource: text(row, 'cost_source') as CostSource,
    createdAt: text(row, 'created_at'),
  };
}

export function createTurnUsageRepo(db: DatabaseSync): TurnUsageRepo {
  const upsertRow = db.prepare(`
    INSERT INTO turn_usage (
      turn_id, thread_id, provider_id, model_id, input_tokens, cached_input_tokens,
      cache_write_input_tokens, output_tokens, reasoning_output_tokens, cost_usd,
      cost_source, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(turn_id) DO UPDATE SET
      thread_id = excluded.thread_id,
      provider_id = excluded.provider_id,
      model_id = excluded.model_id,
      input_tokens = excluded.input_tokens,
      cached_input_tokens = excluded.cached_input_tokens,
      cache_write_input_tokens = excluded.cache_write_input_tokens,
      output_tokens = excluded.output_tokens,
      reasoning_output_tokens = excluded.reasoning_output_tokens,
      cost_usd = excluded.cost_usd,
      cost_source = excluded.cost_source,
      created_at = excluded.created_at
  `);
  const selectOne = db.prepare(`SELECT ${COLUMNS} FROM turn_usage WHERE turn_id = ?`);
  const selectThread = db.prepare(
    `SELECT ${COLUMNS} FROM turn_usage WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC`,
  );
  const selectTotal = db.prepare(`
    SELECT
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
      COALESCE(SUM(cache_write_input_tokens), 0) AS cache_write_input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(reasoning_output_tokens), 0) AS reasoning_output_tokens,
      SUM(cost_usd) AS cost_usd
    FROM turn_usage WHERE thread_id = ?
  `);
  const selectToday = db.prepare(`
    SELECT
      COUNT(*) AS turns,
      COALESCE(SUM(input_tokens + output_tokens + reasoning_output_tokens), 0) AS tokens,
      COALESCE(SUM(cost_usd), 0) AS usd
    FROM turn_usage WHERE created_at >= ?
  `);

  function get(turnId: string): TurnUsageRecord | undefined {
    const row = selectOne.get(turnId);
    return row === undefined ? undefined : mapRow(asRow(row));
  }

  return {
    upsert: (input) => {
      upsertRow.run(
        input.turnId,
        input.threadId,
        input.providerId,
        input.modelId,
        input.inputTokens,
        input.cachedInputTokens,
        input.cacheWriteInputTokens,
        input.outputTokens,
        input.reasoningOutputTokens,
        input.costUsd,
        input.costSource,
        input.createdAt,
      );
      const stored = get(input.turnId);
      if (stored === undefined) throw new Error('turn usage upsert did not persist');
      return stored;
    },
    get,
    listByThread: (threadId) => selectThread.all(threadId).map((row) => mapRow(asRow(row))),
    totalByThread: (threadId) => {
      const row = asRow(selectTotal.get(threadId));
      return {
        inputTokens: integer(row, 'input_tokens'),
        cachedInputTokens: integer(row, 'cached_input_tokens'),
        cacheWriteInputTokens: integer(row, 'cache_write_input_tokens'),
        outputTokens: integer(row, 'output_tokens'),
        reasoningOutputTokens: integer(row, 'reasoning_output_tokens'),
        costUsd: nullableInteger(row, 'cost_usd'),
      };
    },
    todayTotals: (now = new Date()) => {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
      const row = asRow(selectToday.get(start));
      return {
        turns: integer(row, 'turns'),
        tokens: integer(row, 'tokens'),
        usd: integer(row, 'usd'),
      };
    },
  };
}
