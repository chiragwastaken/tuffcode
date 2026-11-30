import { describe, expect, it } from 'vitest';
import {
  executeWithRetry,
  INTERRUPTED_RESULT,
  MAX_TOOL_ATTEMPTS,
  raceInterrupt,
  toolRetryDelay,
} from './tool-retry.js';
import type { ToolExecResult } from './openai/tools.js';

const noSleep = async (): Promise<void> => undefined;

function transient(output: string): ToolExecResult {
  return { output, isError: true, retryable: true };
}

describe('executeWithRetry', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])('succeeds after %i transient failures', async (failures) => {
    let calls = 0;
    const result = await executeWithRetry(
      'mcp',
      async () => {
        calls += 1;
        return calls <= failures
          ? transient('MCP server exited with code 1')
          : { output: 'ok', isError: false };
      },
      { sleep: noSleep },
    );

    expect(result).toEqual({ output: 'ok', isError: false });
    expect(calls).toBe(failures + 1);
  });

  it('names the attempt count and the last reason after every attempt fails', async () => {
    let calls = 0;
    const result = await executeWithRetry(
      'mcp',
      async () => {
        calls += 1;
        return transient('attempt ' + String(calls) + ' timed out');
      },
      { sleep: noSleep },
    );

    expect(calls).toBe(MAX_TOOL_ATTEMPTS);
    expect(result.isError).toBe(true);
    expect(result.retryable).toBeUndefined();
    expect(result.output).toBe('tool "mcp" failed after 10 attempts: attempt 10 timed out');
  });

  it('gives each call its own attempt budget', async () => {
    let first = 0;
    let second = 0;
    const a = await executeWithRetry(
      'mcp',
      async () => {
        first += 1;
        return first <= 9 ? transient('timeout') : { output: 'first ok', isError: false };
      },
      { sleep: noSleep },
    );
    const b = await executeWithRetry(
      'mcp',
      async () => {
        second += 1;
        return second <= 1 ? transient('timeout') : { output: 'second ok', isError: false };
      },
      { sleep: noSleep },
    );

    expect(first).toBe(10);
    expect(second).toBe(2);
    expect(a.output).toBe('first ok');
    expect(b.output).toBe('second ok');
  });

  it('stops retrying when the turn is aborted during backoff', async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = await executeWithRetry(
      'mcp',
      async () => {
        calls += 1;
        return transient('MCP server exited with code 1');
      },
      {
        signal: controller.signal,
        sleep: async () => {
          controller.abort();
        },
      },
    );

    expect(calls).toBe(1);
    expect(result).toEqual({ output: 'MCP server exited with code 1', isError: true });
  });

  it('does not start a call when the turn is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const result = await executeWithRetry(
      'mcp',
      async () => {
        calls += 1;
        return { output: 'never', isError: false };
      },
      { signal: controller.signal },
    );

    expect(calls).toBe(0);
    expect(result).toEqual(INTERRUPTED_RESULT);
  });

  it('settles a hanging call as soon as the turn is aborted', async () => {
    const controller = new AbortController();
    const work = raceInterrupt(
      new Promise<ToolExecResult>(() => {
        // A call stuck in a 10s MCP timeout never settles on its own.
      }),
      controller.signal,
    );
    controller.abort();

    await expect(work).resolves.toEqual(INTERRUPTED_RESULT);
  });

  it('does not retry a permission denial', async () => {
    let calls = 0;
    const result = await executeWithRetry(
      'bash',
      async () => {
        calls += 1;
        return { output: 'tool is not allowed in read-only mode', isError: true };
      },
      { sleep: noSleep },
    );

    expect(calls).toBe(1);
    expect(result.output).toBe('tool is not allowed in read-only mode');
  });

  it('does not retry a destructive action that may have partly applied', async () => {
    let calls = 0;
    const result = await executeWithRetry(
      'bash',
      async () => {
        calls += 1;
        return { output: 'bash timed out; the command may have partly run', isError: true };
      },
      { sleep: noSleep },
    );

    expect(calls).toBe(1);
    expect(result.output).toContain('may have partly run');
  });

  it('does not retry a validation error the model can fix', async () => {
    let calls = 0;
    const result = await executeWithRetry(
      'edit',
      async () => {
        calls += 1;
        return { output: 'old_string must be a non-empty string', isError: true };
      },
      { sleep: noSleep },
    );

    expect(calls).toBe(1);
    expect(result.isError).toBe(true);
  });

  it('backs off exponentially and caps the delay', () => {
    expect(toolRetryDelay(1)).toBe(100);
    expect(toolRetryDelay(2)).toBe(200);
    expect(toolRetryDelay(3)).toBe(400);
    expect(toolRetryDelay(20)).toBe(2_000);
  });
});
