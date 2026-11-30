import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AdapterEvent, AdapterLogger, TurnContext } from '@tuffcode/contracts';
import type { ChatMessage, ChatStreamer } from '../../../adapters/src/openai/client.js';
import { runTurn } from '../../../adapters/src/openai/loop.js';
import { createToolSessionState } from '../../../adapters/src/openai/tools.js';
import { createTestContext, type TestContext } from '../test-support.js';
import { MCP_RESULT_LIMIT, type McpChild, type McpSpawnOptions } from './client.js';
import { createMcpService } from './service.js';
import { createExtraTools } from '../tools/extra.js';

/** The stdio fixture the server spawns through the real MCP client. */
const FIXTURE = fileURLToPath(
  new URL('../../../../e2e/fixtures/mcp-echo-server.mjs', import.meta.url),
);
const LF = String.fromCharCode(10);
const DONE = 'data: ' + String.fromCharCode(91, 68, 79, 78, 69, 93) + LF + LF;
const encoder = new TextEncoder();
const logger: AdapterLogger = { debug() {}, info() {}, warn() {}, error() {} };

function streamOf(payloads: unknown[]): ReadableStream<Uint8Array> {
  const text = payloads.map((payload) => 'data: ' + JSON.stringify(payload) + LF + LF).join('');
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text + DONE));
      controller.close();
    },
  });
}

class FakeClient implements ChatStreamer {
  private index = 0;
  constructor(private readonly streams: ReadableStream<Uint8Array>[]) {}
  async stream(): Promise<ReadableStream<Uint8Array>> {
    const next = this.streams[this.index];
    this.index += 1;
    if (next === undefined) throw new Error('unexpected request');
    return next;
  }
}

function toolCall(name: string, args: unknown): unknown[] {
  return [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', function: { name, arguments: JSON.stringify(args) } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
  ];
}

const stop = (): unknown[] => [
  { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] },
];

async function collect(iterable: AsyncIterable<AdapterEvent>): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function context(): TurnContext {
  return {
    turnId: 'turn_mcp',
    cwd: '/tmp',
    systemPrompt: 'You are Tuffcode.',
    permissionMode: 'full-auto',
    model: 'test-model',
    brainSlice: '',
    attachments: [],
    vision: false,
    signal: new AbortController().signal,
    toolOptions: {
      subagent: false,
      extra: true,
      todo: false,
      skill: false,
      webFetch: false,
      webSearch: false,
      browser: false,
      mcp: true,
    },
  };
}

interface TurnHarness {
  ctx: TestContext;
  serverId: string;
  spawns(): number;
  run(client: FakeClient): Promise<{ events: AdapterEvent[]; messages: ChatMessage[] }>;
}

function harness(): TurnHarness {
  const ctx = createTestContext();
  const row = ctx.repos.mcp.upsert({
    label: 'Echo fixture',
    command: process.execPath,
    args: [FIXTURE],
  });
  let spawnCount = 0;
  const service = createMcpService(ctx.repos, {
    spawnFn: (command: string, args: readonly string[], options: McpSpawnOptions): McpChild => {
      spawnCount += 1;
      const child = spawn(command, [...args], options);
      child.stdin?.on('error', () => undefined);
      return child as unknown as McpChild;
    },
  });
  const extra = createExtraTools({
    repos: ctx.repos,
    settings: () => ctx.repos.settings.get(),
    providers: {} as never,
    mcp: service,
    brain: {} as never,
  });
  const deps = { logger, resolveCommand: async () => null, env: {}, extraTool: extra.run };
  return {
    ctx,
    serverId: row.id,
    spawns: () => spawnCount,
    run: async (client) => {
      const messages: ChatMessage[] = [{ role: 'user', content: 'use the echo tool' }];
      const events = await collect(
        runTurn({
          ctx: context(),
          client,
          messages,
          state: createToolSessionState(),
          deps,
          signal: new AbortController().signal,
          requestApproval: async () => 'allow',
        }),
      );
      return { events, messages };
    },
  };
}

/**
 * A child that answers the handshake and `tools/list`, then answers `tools/call` with a
 * line over the client cap. The same request always produces it, so it must not retry.
 */
function oversizedChild(): McpChild {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const events = new EventEmitter();
  const reply = (id: unknown, result: unknown): void => {
    stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  };
  return {
    stdin: {
      write: (chunk: string) => {
        const message = JSON.parse(chunk) as Record<string, unknown>;
        const id = message['id'];
        queueMicrotask(() => {
          if (message['method'] === 'initialize') {
            reply(id, {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'oversized' },
            });
            return;
          }
          if (message['method'] === 'tools/list') {
            reply(id, { tools: [{ name: 'echo', description: '', inputSchema: {} }] });
            return;
          }
          if (message['method'] === 'tools/call') {
            stdout.emit('data', 'x'.repeat(MCP_RESULT_LIMIT * 2 + 1));
          }
        });
        return true;
      },
      on: () => undefined,
    },
    stdout: { on: (event, listener) => stdout.on(event, listener) },
    stderr: { on: (event, listener) => stderr.on(event, listener) },
    on: (event, listener) => events.on(event, listener),
    kill: () => true,
  };
}

describe('an MCP tool call through a turn', () => {
  it('returns the real fixture tool text to the model', async () => {
    const h = harness();
    try {
      const client = new FakeClient([
        streamOf(
          toolCall('mcp', {
            action: 'call',
            server: h.serverId,
            tool: 'echo',
            arguments: '{"text":"hello from the fixture"}',
          }),
        ),
        streamOf(stop()),
      ]);

      const { events, messages } = await h.run(client);

      const finished = events.find((event) => event.type === 'tool.finished');
      expect(finished).toEqual({
        type: 'tool.finished',
        turnId: 'turn_mcp',
        toolCallId: 'call_1',
        output: 'hello from the fixture',
        isError: false,
      });
      expect(messages.at(-2)).toEqual({
        role: 'tool',
        tool_call_id: 'call_1',
        content: 'hello from the fixture',
      });
      expect(h.spawns()).toBe(1);
    } finally {
      h.ctx.dispose();
    }
  });

  it('shows a failed call as an error result without retrying it', async () => {
    const h = harness();
    try {
      const client = new FakeClient([
        streamOf(
          toolCall('mcp', {
            action: 'call',
            server: h.serverId,
            tool: 'no_such_tool',
          }),
        ),
        streamOf(stop()),
      ]);

      const { events } = await h.run(client);

      const finished = events.find((event) => event.type === 'tool.finished');
      expect(finished?.type).toBe('tool.finished');
      if (finished?.type !== 'tool.finished') throw new Error('no tool.finished event');
      expect(finished.isError).toBe(true);
      expect(finished.output).toContain('unknown tool: no_such_tool');
      // One spawn means the loop ran the call once: a JSON-RPC error is not transient.
      expect(h.spawns()).toBe(1);
    } finally {
      h.ctx.dispose();
    }
  });

  it('retries a dead server and succeeds once it comes back', async () => {
    const ctx = createTestContext();
    try {
      const row = ctx.repos.mcp.upsert({
        label: 'Flaky fixture',
        command: process.execPath,
        args: [FIXTURE],
      });
      let calls = 0;
      const service = createMcpService(ctx.repos, {
        spawnFn: (command: string, args: readonly string[], options: McpSpawnOptions): McpChild => {
          calls += 1;
          if (calls === 1) {
            // A child that dies before the handshake: the first call is a transport error.
            const dead = spawn(process.execPath, ['-e', 'process.exit(1)'], options);
            dead.stdin?.on('error', () => undefined);
            return dead as unknown as McpChild;
          }
          const child = spawn(command, [...args], options);
          child.stdin?.on('error', () => undefined);
          return child as unknown as McpChild;
        },
      });
      const extra = createExtraTools({
        repos: ctx.repos,
        settings: () => ctx.repos.settings.get(),
        providers: {} as never,
        mcp: service,
        brain: {} as never,
      });
      const client = new FakeClient([
        streamOf(
          toolCall('mcp', {
            action: 'call',
            server: row.id,
            tool: 'echo',
            arguments: '{"text":"second try"}',
          }),
        ),
        streamOf(stop()),
      ]);
      const events = await collect(
        runTurn({
          ctx: context(),
          client,
          messages: [{ role: 'user', content: 'go' }],
          state: createToolSessionState(),
          deps: { logger, resolveCommand: async () => null, env: {}, extraTool: extra.run },
          signal: new AbortController().signal,
          requestApproval: async () => 'allow',
        }),
      );

      const finished = events.find((event) => event.type === 'tool.finished');
      expect(finished?.type === 'tool.finished' ? finished.output : null).toBe('second try');
      expect(finished?.type === 'tool.finished' ? finished.isError : null).toBe(false);
      expect(calls).toBe(2);
    } finally {
      ctx.dispose();
    }
  });

  it('answers an oversized response line once, with no retry', async () => {
    const ctx = createTestContext();
    try {
      const row = ctx.repos.mcp.upsert({
        label: 'Oversized',
        command: process.execPath,
        args: [FIXTURE],
      });
      let spawns = 0;
      const service = createMcpService(ctx.repos, {
        spawnFn: () => {
          spawns += 1;
          return oversizedChild();
        },
      });
      const extra = createExtraTools({
        repos: ctx.repos,
        settings: () => ctx.repos.settings.get(),
        providers: {} as never,
        mcp: service,
        brain: {} as never,
      });
      const client = new FakeClient([
        streamOf(
          toolCall('mcp', {
            action: 'call',
            server: row.id,
            tool: 'echo',
            arguments: '{"text":"x"}',
          }),
        ),
        streamOf(stop()),
      ]);
      const events = await collect(
        runTurn({
          ctx: context(),
          client,
          messages: [{ role: 'user', content: 'go' }],
          state: createToolSessionState(),
          deps: { logger, resolveCommand: async () => null, env: {}, extraTool: extra.run },
          signal: new AbortController().signal,
          requestApproval: async () => 'allow',
        }),
      );

      const finished = events.find((event) => event.type === 'tool.finished');
      expect(finished?.type).toBe('tool.finished');
      if (finished?.type !== 'tool.finished') throw new Error('no tool.finished event');
      expect(finished.isError).toBe(true);
      expect(finished.output).toContain('longer than');
      expect(spawns).toBe(1);
    } finally {
      ctx.dispose();
    }
  });
});
