import type { AdapterDeps, AdapterLogger, TurnContext, TurnToolOptions } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  TUFFCODE_SERVER_NAME,
  tuffcodeToolSpecs,
} from '../tuffcode-tool-specs.js';
import { classifyTuffcodeTool, tuffcodeServer } from './tuffcode-tools.js';

const logger: AdapterLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

interface RecordedCall {
  name: string;
  args: Record<string, unknown>;
  cwd: string;
  threadId?: string;
}

function recordingDeps(): { deps: AdapterDeps; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const deps: AdapterDeps = {
    logger,
    resolveCommand: async () => null,
    env: {},
    extraTool: async (name, args, ctx) => {
      calls.push({
        name,
        args,
        cwd: ctx.cwd,
        ...(ctx.threadId === undefined ? {} : { threadId: ctx.threadId }),
      });
      return { output: `${name} ok`, isError: false };
    },
  };
  return { deps, calls };
}

function options(overrides: Partial<TurnToolOptions> = {}): TurnToolOptions {
  return {
    subagent: false,
    extra: true,
    todo: false,
    skill: false,
    webFetch: false,
    webSearch: false,
    browser: false,
    mcp: true,
    ...overrides,
  };
}

function context(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    turnId: 'turn_1',
    cwd: 'C:/work/tuffcode',
    systemPrompt: 'You are Tuffcode.',
    permissionMode: 'ask',
    model: 'claude-opus-4-5',
    brainSlice: '',
    attachments: [],
    vision: false,
    signal: new AbortController().signal,
    threadId: 'thr_1',
    toolOptions: options(),
    ...overrides,
  };
}

describe('tuffcodeToolSpecs', () => {
  it('registers config and mcp alongside the existing extra tools', () => {
    const { deps } = recordingDeps();

    const names = tuffcodeToolSpecs(deps, context()).map((spec) => spec.name);

    expect(names).toEqual(['memory', 'config', 'mcp']);
  });

  it('offers config with extra alone and mcp only when the connectors capability is on', () => {
    const { deps } = recordingDeps();

    expect(
      tuffcodeToolSpecs(deps, context({ toolOptions: options({ mcp: false }) })).map(
        (spec) => spec.name,
      ),
    ).toEqual(['memory', 'config']);
    expect(
      tuffcodeToolSpecs(deps, context({ toolOptions: options({ extra: false }) })).map(
        (spec) => spec.name,
      ),
    ).toEqual(['mcp']);
    expect(
      tuffcodeToolSpecs(deps, context({ toolOptions: options({ extra: false, mcp: false }) })).map(
        (spec) => spec.name,
      ),
    ).toEqual([]);
    expect(
      tuffcodeToolSpecs({ logger, resolveCommand: async () => null, env: {} }, context()),
    ).toEqual([]);
  });

  it('routes a config call through the runner with the turn scope and the secret intact', async () => {
    const { deps, calls } = recordingDeps();
    const config = tuffcodeToolSpecs(deps, context()).find((spec) => spec.name === 'config');
    if (config === undefined) throw new Error('config is not registered');

    const result = await config.run({
      action: 'provider.add',
      kind: 'openai-compatible',
      label: 'Remote',
      secret: 'sk-claude-key',
    });

    expect(result).toEqual({ content: [{ type: 'text', text: 'config ok' }] });
    expect(calls[0]).toEqual({
      name: 'config',
      args: {
        action: 'provider.add',
        kind: 'openai-compatible',
        label: 'Remote',
        secret: 'sk-claude-key',
      },
      cwd: 'C:/work/tuffcode',
      threadId: 'thr_1',
    });
  });

  it('routes an mcp call through the runner', async () => {
    const { deps, calls } = recordingDeps();
    const mcp = tuffcodeToolSpecs(deps, context()).find((spec) => spec.name === 'mcp');
    if (mcp === undefined) throw new Error('mcp is not registered');

    const result = await mcp.run({ action: 'list' });

    expect(result.content[0]?.text).toBe('mcp ok');
    expect(calls[0]).toMatchObject({ name: 'mcp', args: { action: 'list' } });
  });

  it('retries a retryable tool failure twice, then returns the success', async () => {
    let attempts = 0;
    const deps: AdapterDeps = {
      logger,
      resolveCommand: async () => null,
      env: {},
      extraTool: async () => {
        attempts += 1;
        return attempts <= 2
          ? { output: 'MCP server exited with code 1', isError: true, retryable: true }
          : { output: 'recovered', isError: false };
      },
    };
    const mcp = tuffcodeToolSpecs(deps, context()).find((spec) => spec.name === 'mcp');
    if (mcp === undefined) throw new Error('mcp is not registered');

    const result = await mcp.run({ action: 'call', server: 's', tool: 't' });

    expect(attempts).toBe(3);
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe('recovered');
  });

  it('does not retry a permission denial', async () => {
    let attempts = 0;
    const deps: AdapterDeps = {
      logger,
      resolveCommand: async () => null,
      env: {},
      extraTool: async () => {
        attempts += 1;
        return { output: 'tool is not allowed in read-only mode', isError: true };
      },
    };
    const mcp = tuffcodeToolSpecs(deps, context()).find((spec) => spec.name === 'mcp');
    if (mcp === undefined) throw new Error('mcp is not registered');

    const result = await mcp.run({ action: 'call', server: 's', tool: 't' });

    expect(attempts).toBe(1);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe('tool is not allowed in read-only mode');
  });

  it('gives every tool call its own ten attempts', async () => {
    let first = 0;
    let second = 0;
    const deps: AdapterDeps = {
      logger,
      resolveCommand: async () => null,
      env: {},
      extraTool: async (_name, args) => {
        if (args.query === 'first') {
          first += 1;
          return first <= 9
            ? { output: 'timeout', isError: true, retryable: true }
            : { output: 'first ok', isError: false };
        }
        second += 1;
        return second <= 1
          ? { output: 'timeout', isError: true, retryable: true }
          : { output: 'second ok', isError: false };
      },
    };
    const memory = tuffcodeToolSpecs(deps, context()).find((spec) => spec.name === 'memory');
    if (memory === undefined) throw new Error('memory is not registered');

    const a = await memory.run({ action: 'search', query: 'first' });
    const b = await memory.run({ action: 'search', query: 'second' });

    expect(first).toBe(10);
    expect(second).toBe(2);
    expect(a.content[0]?.text).toBe('first ok');
    expect(b.content[0]?.text).toBe('second ok');
  });

  it('wraps the specs in the in-process server', () => {
    const { deps } = recordingDeps();

    const server = tuffcodeServer(deps, context());

    expect(server).toBeDefined();
    expect(Object.keys(server ?? {})).toEqual([TUFFCODE_SERVER_NAME]);
  });
});

describe('browser tool specs', () => {
  it('offers the interaction arguments and the full action enum to Claude', () => {
    const { deps } = recordingDeps();
    const specs = tuffcodeToolSpecs(deps, context({ toolOptions: options({ browser: true }) }));
    const browser = specs.find((spec) => spec.name === 'browser');
    if (browser === undefined) throw new Error('the browser tool is missing');
    for (const key of ['ref', 'role', 'name', 'text', 'key', 'url']) {
      expect(browser.schema[key]).toBeDefined();
    }
    // The spec type widens the schema; the runtime value is the zod enum.
    const action = browser.schema['action'] as z.ZodType | undefined;
    if (action === undefined) throw new Error('the action argument is missing');
    expect(action.safeParse('click').success).toBe(true);
    expect(action.safeParse('navigate').success).toBe(true);
    expect(action.safeParse('delete').success).toBe(false);
  });
});

describe('classifyTuffcodeTool', () => {
  it('allows every read-only browser action in every mode', () => {
    for (const action of ['snapshot', 'console', 'requests', 'url']) {
      for (const mode of ['read-only', 'ask', 'accept-edits', 'full-auto'] as const) {
        expect(classifyTuffcodeTool('mcp__tuffcode__browser', { action }, mode)).toBe('allow');
      }
    }
    // Interactions follow the harness ladder; an unknown ref asks (fail closed).
    const click = { action: 'click', ref: '@e1', role: 'button', name: 'Send' };
    expect(classifyTuffcodeTool('mcp__tuffcode__browser', click, 'read-only')).toBe('deny');
    expect(classifyTuffcodeTool('mcp__tuffcode__browser', click, 'ask')).toBe('approve');
    expect(classifyTuffcodeTool('mcp__tuffcode__browser', click, 'accept-edits')).toBe('approve');
    expect(classifyTuffcodeTool('mcp__tuffcode__browser', click, 'full-auto')).toBe('approve');
  });

  it('keeps the config ladder: ask and accept-edits approve, full-auto asks once', () => {
    const input = { action: 'provider.add' };

    expect(classifyTuffcodeTool('mcp__tuffcode__config', input, 'ask')).toBe('approve');
    expect(classifyTuffcodeTool('mcp__tuffcode__config', input, 'accept-edits')).toBe('approve');
    expect(classifyTuffcodeTool('mcp__tuffcode__config', input, 'read-only')).toBe('deny');
    // A config write changes provider rows and settings, so it asks even in full-auto.
    expect(classifyTuffcodeTool('mcp__tuffcode__config', input, 'full-auto')).toBe('approve');
  });

  it('allows an mcp list and asks before an mcp call', () => {
    expect(classifyTuffcodeTool('mcp__tuffcode__mcp', { action: 'list' }, 'ask')).toBe('allow');
    expect(classifyTuffcodeTool('mcp__tuffcode__mcp', { action: 'call' }, 'ask')).toBe('approve');
    expect(classifyTuffcodeTool('mcp__tuffcode__mcp', { action: 'list' }, 'read-only')).toBe(
      'deny',
    );
  });

  it('denies an unknown tuffcode tool and ignores tools outside the server', () => {
    expect(classifyTuffcodeTool('mcp__tuffcode__nope', {}, 'ask')).toBe('deny');
    expect(classifyTuffcodeTool('Bash', { command: 'ls' }, 'ask')).toBeNull();
  });
});
