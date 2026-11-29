import type { ToolExecResult } from './openai/tools.js';

/**
 * How many times one tool call may run before the failure is surfaced. Ten total
 * attempts: a transient MCP or transport failure usually clears on the second, and the
 * cap keeps one dead server from burning a turn.
 */
export const MAX_TOOL_ATTEMPTS = 10;
export const TOOL_RETRY_BASE_DELAY_MS = 100;
export const TOOL_RETRY_MAX_DELAY_MS = 2_000;

/** Exponential backoff for attempt N, capped so a long outage stays bounded. */
export function toolRetryDelay(attempt: number): number {
  return Math.min(TOOL_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), TOOL_RETRY_MAX_DELAY_MS);
}

export interface ToolRetryOptions {
  attempts?: number;
  /** The turn's signal: Stop must win over a pending backoff or attempt. */
  signal?: AbortSignal;
  /** Test seam; production waits between attempts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** The result a call reports when Stop won before the call settled. */
export const INTERRUPTED_RESULT: ToolExecResult = { output: '[interrupted]', isError: true };

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  // The package targets ES2023, which has no Promise.withResolvers, so the executor
  // form is the only way to capture the resolver.
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  const onAbort = (): void => {
    clearTimeout(timer);
    resolve();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  void promise.then(() => signal?.removeEventListener('abort', onAbort));
  return promise;
}

/**
 * Races one call against the turn's signal, so Stop settles the step at once instead of
 * waiting out a 10s MCP timeout and its backoff. The losing promise keeps its handlers,
 * so a later rejection is never unhandled.
 */
export async function raceInterrupt(
  work: Promise<ToolExecResult>,
  signal: AbortSignal,
): Promise<ToolExecResult> {
  if (signal.aborted) return INTERRUPTED_RESULT;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<ToolExecResult>((resolve) => {
    onAbort = () => resolve(INTERRUPTED_RESULT);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, interrupted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Runs one tool call, retrying only a result the tool marked `retryable`. A permission
 * denial, a validation error the model can fix, and a destructive action that may have
 * partly applied are not marked retryable, so they return after one attempt. When every
 * attempt fails the result names the attempt count and the last reason.
 */
export async function executeWithRetry(
  name: string,
  execute: () => Promise<ToolExecResult>,
  options: ToolRetryOptions = {},
): Promise<ToolExecResult> {
  const attempts = options.attempts ?? MAX_TOOL_ATTEMPTS;
  const sleep = options.sleep ?? wait;
  const signal = options.signal;
  let last: ToolExecResult = { output: 'tool did not run', isError: true };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal?.aborted) return INTERRUPTED_RESULT;
    last = await execute();
    if (!last.isError || last.retryable !== true) return last;
    if (attempt === attempts) break;
    await sleep(toolRetryDelay(attempt), signal);
    if (signal?.aborted) return { output: last.output, isError: true };
  }
  return {
    output: `tool "${name}" failed after ${String(attempts)} attempts: ${last.output}`,
    isError: true,
  };
}
