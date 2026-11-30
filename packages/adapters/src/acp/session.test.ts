import { describe, expect, it } from 'vitest';
import {
  agent,
  methods,
  PROTOCOL_VERSION,
  type ContentBlock,
  type NewSessionRequest,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionUpdate,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable';
import type {
  AdapterDeps,
  AdapterEvent,
  AdapterLogger,
  AdapterSession,
  ApprovalChoice,
  TurnContext,
} from '@tuffcode/contracts';
import { SUBAGENT_TOOL_PROFILES } from '@tuffcode/prompt';
import { tuffcodeToolSpecs } from '../tuffcode-tool-specs.js';
import { openAcpSession, type AcpSessionOptions } from './session.js';

interface McpCall {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface FakeScript {
  readonly updates?: readonly SessionUpdate[];
  readonly foreignUpdate?: SessionUpdate;
  readonly permission?: {
    readonly toolCall: ToolCallUpdate;
    readonly options: PermissionOption[];
  };
  readonly hold?: boolean;
  readonly failPrompt?: boolean;
  readonly advertiseSystemPrompt?: boolean;
  readonly advertiseAcpMcp?: boolean;
  readonly mcp?: readonly McpCall[];
}

interface Observed {
  newSession: NewSessionRequest | null;
  promptBlocks: ContentBlock[] | null;
  permissionOutcome: RequestPermissionResponse['outcome'] | null;
  permissionResponse: RequestPermissionResponse | null;
  cancelled: boolean;
  readonly mcpOutcomes: unknown[];
  readonly promptStarted: Promise<void>;
  readonly markPromptStarted: () => void;
  release: () => void;
}

function createObserved(): Observed {
  let resolveStarted!: () => void;
  const promptStarted = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  return {
    newSession: null,
    promptBlocks: null,
    permissionOutcome: null,
    permissionResponse: null,
    cancelled: false,
    mcpOutcomes: [],
    promptStarted,
    markPromptStarted: () => {
      resolveStarted();
    },
    release: () => {},
  };
}

function createFakeAgent(script: FakeScript, observed: Observed) {
  let release: (() => void) | null = null;
  observed.release = () => {
    release?.();
  };

  return agent({ name: 'fake-acp' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        ...(script.advertiseSystemPrompt ? { sessionCapabilities: { systemPrompt: {} } } : {}),
        ...(script.advertiseAcpMcp ? { mcpCapabilities: { acp: true } } : {}),
      },
      agentInfo: { name: 'fake-acp', version: '0.0.0' },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      observed.newSession = params;
      return { sessionId: 'sess-1' };
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      observed.markPromptStarted();
      observed.promptBlocks = ctx.params.prompt;
      if (script.foreignUpdate) {
        await ctx.client.notify(methods.client.session.update, {
          sessionId: 'other-session',
          update: script.foreignUpdate,
        });
      }
      for (const update of script.updates ?? []) {
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update,
        });
      }
      if (script.permission) {
        const response = await ctx.client.request(methods.client.session.requestPermission, {
          sessionId: ctx.params.sessionId,
          toolCall: script.permission.toolCall,
          options: script.permission.options,
        });
        observed.permissionOutcome = response.outcome;
        observed.permissionResponse = response;
      }
      if (script.mcp !== undefined) {
        const declaration = observed.newSession?.mcpServers?.[0] as
          | { serverId?: string }
          | undefined;
        if (declaration?.serverId === undefined) throw new Error('no acp mcp declaration');
        for (const [index, call] of script.mcp.entries()) {
          const outcome = await ctx.client.request(methods.client.mcp.message, {
            serverId: declaration.serverId,
            requestId: `mcp-${index}`,
            method: call.method,
            params: {
              ...call.params,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          });
          observed.mcpOutcomes.push(outcome);
        }
      }
      if (script.failPrompt) {
        throw new Error('agent exploded');
      }
      if (script.hold) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return { stopReason: observed.cancelled ? ('cancelled' as const) : ('end_turn' as const) };
    })
    .onNotification(methods.agent.session.cancel, () => {
      observed.cancelled = true;
      release?.();
    });
}

function createLogger(): AdapterLogger {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function turnContext(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    turnId: 'turn-1',
    cwd: 'C:/work/project',
    systemPrompt: '',
    permissionMode: 'ask',
    model: 'test-model',
    brainSlice: '',
    attachments: [],
    vision: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function openFakeSession(
  script: FakeScript,
  tools?: AcpSessionOptions['tools'],
) {
  const observed = createObserved();
  const fake = createFakeAgent(script, observed);
  let terminateCalls = 0;
  const session = await openAcpSession({
    providerId: 'prov-acp',
    logger: createLogger(),
    connect: (app) => app.connect(fake),
    terminate: async () => {
      terminateCalls += 1;
    },
    handshakeTimeoutMs: 2000,
    ...(tools === undefined ? {} : { tools }),
  });
  return { session, observed, terminateCalls: () => terminateCalls };
}

async function collect(iterable: AsyncIterable<AdapterEvent>): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

/** Drives a turn and answers every approval with the same choice. */
async function collectWithApproval(
  session: AdapterSession,
  text: string,
  ctx: TurnContext,
  choice: ApprovalChoice,
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of session.send(text, ctx)) {
    events.push(event);
    if (event.type === 'approval.requested') {
      session.approve(event.approvalId, choice);
    }
  }
  return events;
}

describe('ACP adapter session over an in-process fake agent', () => {
  it('creates a session with the turn cwd and streams mapped events', async () => {
    const { session, observed } = await openFakeSession({
      updates: [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'Read file',
          name: 'read',
          kind: 'read',
          status: 'completed',
          rawInput: { path: 'a.txt' },
        },
      ],
    });

    const events = await collect(session.send('hello', turnContext()));

    expect(observed.newSession).toMatchObject({ cwd: 'C:/work/project', mcpServers: [] });
    expect(observed.promptBlocks).toEqual([{ type: 'text', text: 'hello' }]);
    expect(events).toEqual([
      {
        type: 'session.started',
        sessionId: 'sess-1',
        model: 'test-model',
        capabilities: { tools: true, approvals: true, resume: false },
      },
      { type: 'turn.started', turnId: 'turn-1' },
      { type: 'text.delta', turnId: 'turn-1', text: 'hi' },
      {
        type: 'tool.started',
        turnId: 'turn-1',
        toolCallId: 'call-1',
        name: 'read',
        input: { path: 'a.txt' },
      },
      {
        type: 'tool.finished',
        turnId: 'turn-1',
        toolCallId: 'call-1',
        output: '',
        isError: false,
      },
      { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' },
    ]);
    expect(session.id).toBe('sess-1');
  });

  function configToolScript(): FakeScript {
    return {
      advertiseAcpMcp: true,
      mcp: [
        { method: 'tools/list' },
        {
          method: 'tools/call',
          params: {
            name: 'config',
            arguments: {
              action: 'provider.add',
              kind: 'openai',
              label: 'Local',
              baseUrl: 'http://127.0.0.1:1234/v1',
              model: 'local-model',
              secret: 'sk-test',
            },
          },
        },
      ],
    };
  }

  function configToolDeps(calls: { name: string; args: Record<string, unknown> }[]): AdapterDeps {
    return {
      logger: createLogger(),
      resolveCommand: async () => null,
      env: {},
      extraTool: async (name, args) => {
        calls.push({ name, args });
        return { output: `configured ${String(args.action)}`, isError: false };
      },
    };
  }

  it('serves the config tool over ACP MCP and runs provider.add after approval', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const deps = configToolDeps(calls);
    const { session, observed } = await openFakeSession(
      configToolScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    const events = await collectWithApproval(
      session,
      'hello',
      turnContext({ threadId: 'thr_1' }),
      'allow',
    );

    expect(observed.newSession?.mcpServers).toHaveLength(1);
    expect(session.serverTools.extra).toBe(true);
    const listed = observed.mcpOutcomes[0] as {
      result: { tools: { name: string; inputSchema: { type?: string } }[] };
    };
    const names = listed.result.tools.map((tool) => tool.name);
    expect(names).toContain('config');
    expect(listed.result.tools.find((tool) => tool.name === 'config')?.inputSchema.type).toBe(
      'object',
    );
    expect(events.find((event) => event.type === 'approval.requested')).toMatchObject({
      type: 'approval.requested',
      name: 'config',
      input: expect.objectContaining({ action: 'provider.add' }),
    });

    const called = observed.mcpOutcomes[1] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBeUndefined();
    expect(called.result.content).toEqual([{ type: 'text', text: 'configured provider.add' }]);
    expect(calls).toEqual([
      {
        name: 'config',
        args: expect.objectContaining({
          action: 'provider.add',
          kind: 'openai',
          label: 'Local',
          baseUrl: 'http://127.0.0.1:1234/v1',
          model: 'local-model',
          secret: 'sk-test',
        }),
      },
    ]);
  });

  it('refuses a config tool call in read-only mode without asking or running it', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const deps = configToolDeps(calls);
    const { session, observed } = await openFakeSession(
      configToolScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    const events = await collect(
      session.send('hello', turnContext({ threadId: 'thr_1', permissionMode: 'read-only' })),
    );

    expect(events.some((event) => event.type === 'approval.requested')).toBe(false);
    const called = observed.mcpOutcomes[1] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBe(true);
    expect(called.result.content).toEqual([
      { type: 'text', text: 'tool is not allowed in read-only mode' },
    ]);
    expect(calls).toEqual([]);
  });

  it('requires approval in ask mode and does not run a denied config call', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const deps = configToolDeps(calls);
    const { session, observed } = await openFakeSession(
      configToolScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    const events = await collectWithApproval(
      session,
      'hello',
      turnContext({ threadId: 'thr_1', permissionMode: 'ask' }),
      'deny',
    );

    expect(events.some((event) => event.type === 'approval.requested')).toBe(true);
    const called = observed.mcpOutcomes[1] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBe(true);
    expect(called.result.content).toEqual([{ type: 'text', text: 'denied by user' }]);
    expect(calls).toEqual([]);
  });

  function memoryAddScript(): FakeScript {
    return {
      advertiseAcpMcp: true,
      mcp: [
        {
          method: 'tools/call',
          params: {
            name: 'memory',
            arguments: { action: 'add', kind: 'fact', text: 'profile probe' },
          },
        },
      ],
    };
  }

  it('refuses a profile-forbidden memory add under read-only without calling the runner', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const deps = configToolDeps(calls);
    const { session, observed } = await openFakeSession(
      memoryAddScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    const events = await collect(
      session.send(
        'hello',
        turnContext({
          threadId: 'thr_1',
          permissionMode: 'read-only',
          toolProfile: SUBAGENT_TOOL_PROFILES.explorer,
        }),
      ),
    );

    expect(events.some((event) => event.type === 'approval.requested')).toBe(false);
    const called = observed.mcpOutcomes[0] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBe(true);
    expect(called.result.content[0]?.text).toContain('memory only offers these actions: search');
    expect(calls).toEqual([]);
  });

  it('refuses a profile-forbidden memory add under full-auto without calling the runner', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const deps = configToolDeps(calls);
    const { session, observed } = await openFakeSession(
      memoryAddScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    await collect(
      session.send(
        'hello',
        turnContext({
          threadId: 'thr_1',
          permissionMode: 'full-auto',
          toolProfile: SUBAGENT_TOOL_PROFILES.explorer,
        }),
      ),
    );

    const called = observed.mcpOutcomes[0] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBe(true);
    expect(called.result.content[0]?.text).toContain('memory only offers these actions: search');
    expect(calls).toEqual([]);
  });

  it('refuses a profile-allowed memory add under read-only without calling the runner', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const deps = configToolDeps(calls);
    const { session, observed } = await openFakeSession(
      memoryAddScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    await collect(
      session.send(
        'hello',
        turnContext({
          threadId: 'thr_1',
          permissionMode: 'read-only',
          toolProfile: SUBAGENT_TOOL_PROFILES.worker,
        }),
      ),
    );

    const called = observed.mcpOutcomes[0] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBe(true);
    expect(called.result.content).toEqual([
      { type: 'text', text: 'tool is not allowed in read-only mode' },
    ]);
    expect(calls).toEqual([]);
  });

  it('runs a profile-allowed memory add under full-auto', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const deps = configToolDeps(calls);
    const { session, observed } = await openFakeSession(
      memoryAddScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    await collect(
      session.send(
        'hello',
        turnContext({
          threadId: 'thr_1',
          permissionMode: 'full-auto',
          toolProfile: SUBAGENT_TOOL_PROFILES.worker,
        }),
      ),
    );

    const called = observed.mcpOutcomes[0] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBeUndefined();
    expect(called.result.content).toEqual([{ type: 'text', text: 'configured add' }]);
    expect(calls).toEqual([
      {
        name: 'memory',
        args: { action: 'add', kind: 'fact', text: 'profile probe' },
      },
    ]);
  });

  function webFetchScript(): FakeScript {
    return {
      advertiseAcpMcp: true,
      mcp: [
        {
          method: 'tools/call',
          params: {
            name: 'web_fetch',
            arguments: { url: 'https://example.com', max_chars: 1000 },
          },
        },
      ],
    };
  }

  it('denies a worker web_fetch in accept-edits naming execute', async () => {
    let calls = 0;
    const deps: AdapterDeps = {
      logger: createLogger(),
      resolveCommand: async () => null,
      env: {},
      extraTool: async () => {
        calls += 1;
        return { output: 'fetched', isError: false };
      },
    };
    const { session, observed } = await openFakeSession(
      webFetchScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    const events = await collect(
      session.send(
        'hello',
        turnContext({
          threadId: 'thr_1',
          permissionMode: 'accept-edits',
          toolProfile: SUBAGENT_TOOL_PROFILES.worker,
        }),
      ),
    );

    const called = observed.mcpOutcomes[0] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBe(true);
    const text = called.result.content[0]?.text ?? '';
    expect(text).toContain('execute');
    expect(text).toContain('accept-edits');
    expect(text).toContain('#535');
    expect(calls).toBe(0);
    expect(events.some((event) => event.type === 'approval.requested')).toBe(false);
  });

  it('runs a worker web_fetch in full-auto', async () => {
    let calls = 0;
    const deps: AdapterDeps = {
      logger: createLogger(),
      resolveCommand: async () => null,
      env: {},
      extraTool: async () => {
        calls += 1;
        return { output: 'fetched', isError: false };
      },
    };
    const { session, observed } = await openFakeSession(
      webFetchScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    await collect(
      session.send(
        'hello',
        turnContext({
          threadId: 'thr_1',
          permissionMode: 'full-auto',
          toolProfile: SUBAGENT_TOOL_PROFILES.worker,
        }),
      ),
    );

    const called = observed.mcpOutcomes[0] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBeUndefined();
    expect(called.result.content).toEqual([{ type: 'text', text: 'fetched' }]);
    expect(calls).toBe(1);
  });

  it('denies a worker web_fetch in ask mode immediately without asking', async () => {
    let calls = 0;
    const deps: AdapterDeps = {
      logger: createLogger(),
      resolveCommand: async () => null,
      env: {},
      extraTool: async () => {
        calls += 1;
        return { output: 'fetched', isError: false };
      },
    };
    const { session, observed } = await openFakeSession(
      webFetchScript(),
      (ctx) => tuffcodeToolSpecs(deps, ctx),
    );

    const events = await collect(
      session.send(
        'hello',
        turnContext({
          threadId: 'thr_1',
          permissionMode: 'ask',
          toolProfile: SUBAGENT_TOOL_PROFILES.worker,
        }),
      ),
    );

    const called = observed.mcpOutcomes[0] as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    expect(called.result.isError).toBe(true);
    const text = called.result.content[0]?.text ?? '';
    expect(text).toContain('web_fetch');
    expect(text).toContain('cannot request approval');
    expect(text).toContain('#535');
    expect(calls).toBe(0);
    expect(events.some((event) => event.type === 'approval.requested')).toBe(false);
  });

  it('sends the system prompt only when the agent advertises support', async () => {
    const supported = await openFakeSession({ advertiseSystemPrompt: true });
    await collect(
      supported.session.send('hello', turnContext({ systemPrompt: 'You are Tuffcode.' })),
    );
    expect(supported.observed.newSession?.systemPrompt).toEqual({
      mode: 'append',
      content: [{ type: 'text', text: 'You are Tuffcode.' }],
    });

    const unsupported = await openFakeSession({});
    await collect(
      unsupported.session.send('hello', turnContext({ systemPrompt: 'You are Tuffcode.' })),
    );
    expect(unsupported.observed.newSession?.systemPrompt).toBeUndefined();
  });

  it('drops updates that belong to another session', async () => {
    const { session } = await openFakeSession({
      foreignUpdate: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'leak' },
      },
      updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'kept' } }],
    });

    const events = await collect(session.send('hello', turnContext()));
    const texts = events.filter((event) => event.type === 'text.delta');
    expect(texts).toEqual([{ type: 'text.delta', turnId: 'turn-1', text: 'kept' }]);
  });

  it('raises approval.requested and resolves it through approve()', async () => {
    const { session, observed } = await openFakeSession({
      permission: {
        toolCall: {
          toolCallId: 'call-3',
          title: 'Write config',
          name: 'write',
          kind: 'edit',
          rawInput: { path: 'config.json' },
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });

    const events: AdapterEvent[] = [];
    for await (const event of session.send('hello', turnContext())) {
      events.push(event);
      if (event.type === 'approval.requested') {
        expect(event.name).toBe('write');
        expect(event.toolCallId).toBe('call-3');
        expect(event.input).toEqual({ path: 'config.json' });
        session.approve(event.approvalId, 'allow');
      }
    }

    expect(events.map((event) => event.type)).toContain('approval.requested');
    expect(observed.permissionOutcome).toEqual({
      outcome: 'selected',
      optionId: 'allow-once',
    });
    expect(events.at(-1)).toEqual({
      type: 'turn.finished',
      turnId: 'turn-1',
      reason: 'complete',
    });
  });

  it('denies a worker execute permission request in accept-edits with the child limitation', async () => {
    const { session, observed } = await openFakeSession({
      permission: {
        toolCall: {
          toolCallId: 'call-exec',
          title: 'Run tests',
          name: 'bash',
          kind: 'execute',
          rawInput: { command: 'pnpm test' },
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });

    const events = await collect(
      session.send(
        'hello',
        turnContext({
          permissionMode: 'accept-edits',
          toolProfile: SUBAGENT_TOOL_PROFILES.worker,
        }),
      ),
    );

    expect(events.some((event) => event.type === 'approval.requested')).toBe(false);
    expect(observed.permissionOutcome).toEqual({
      outcome: 'selected',
      optionId: 'reject-once',
    });
    const reason =
      (observed.permissionResponse?._meta as { reason?: string } | undefined)?.reason ?? '';
    expect(reason).toContain('#535');
    expect(reason).toContain('execute');
    expect(reason).toContain('accept-edits');
  });

  it('denies a worker execute permission request in ask mode with the child limitation', async () => {
    const { session, observed } = await openFakeSession({
      permission: {
        toolCall: {
          toolCallId: 'call-exec',
          title: 'Run tests',
          name: 'bash',
          kind: 'execute',
          rawInput: { command: 'pnpm test' },
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });

    const events = await collect(
      session.send(
        'hello',
        turnContext({ permissionMode: 'ask', toolProfile: SUBAGENT_TOOL_PROFILES.worker }),
      ),
    );

    expect(events.some((event) => event.type === 'approval.requested')).toBe(false);
    expect(observed.permissionOutcome).toEqual({
      outcome: 'selected',
      optionId: 'reject-once',
    });
    const reason =
      (observed.permissionResponse?._meta as { reason?: string } | undefined)?.reason ?? '';
    expect(reason).toContain('#535');
    expect(reason).toContain('ask mode');
  });

  it('denies an explorer edit in accept-edits only because the profile forbids it', async () => {
    const { session, observed } = await openFakeSession({
      permission: {
        toolCall: {
          toolCallId: 'call-edit',
          title: 'Edit source',
          name: 'edit',
          kind: 'edit',
          rawInput: { path: 'src/a.ts' },
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });

    const events = await collect(
      session.send(
        'hello',
        turnContext({
          permissionMode: 'accept-edits',
          toolProfile: SUBAGENT_TOOL_PROFILES.explorer,
        }),
      ),
    );

    expect(events.some((event) => event.type === 'approval.requested')).toBe(false);
    expect(observed.permissionOutcome).toEqual({
      outcome: 'selected',
      optionId: 'reject-once',
    });
    const reason =
      (observed.permissionResponse?._meta as { reason?: string } | undefined)?.reason ?? '';
    expect(reason).toContain('edit may touch only these paths: **/*.md');
    expect(reason).toContain('src/a.ts');
  });

  it('auto-allows in full-auto mode without asking', async () => {
    const { session, observed } = await openFakeSession({
      permission: {
        toolCall: { toolCallId: 'call-4', title: 'Run tests', kind: 'execute' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });

    const events = await collect(
      session.send('hello', turnContext({ permissionMode: 'full-auto' })),
    );

    expect(events.map((event) => event.type)).not.toContain('approval.requested');
    expect(observed.permissionOutcome).toEqual({
      outcome: 'selected',
      optionId: 'allow-once',
    });
  });

  it('denies edits in read-only mode without asking', async () => {
    const { session, observed } = await openFakeSession({
      permission: {
        toolCall: { toolCallId: 'call-5', title: 'Write file', kind: 'edit' },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });

    const events = await collect(
      session.send('hello', turnContext({ permissionMode: 'read-only' })),
    );

    expect(events.map((event) => event.type)).not.toContain('approval.requested');
    expect(observed.permissionOutcome).toEqual({
      outcome: 'selected',
      optionId: 'reject-once',
    });
  });

  it('ignores approve() calls for unknown ids', async () => {
    const { session } = await openFakeSession({});
    expect(() => session.approve('missing', 'allow')).not.toThrow();
  });

  it('cancels the turn through session/cancel on interrupt()', async () => {
    const { session, observed } = await openFakeSession({ hold: true });
    const iterator = session.send('hello', turnContext())[Symbol.asyncIterator]();

    expect((await iterator.next()).value).toMatchObject({ type: 'session.started' });
    expect((await iterator.next()).value).toMatchObject({ type: 'turn.started' });
    const pending = iterator.next();
    await observed.promptStarted;
    await session.interrupt();

    const finished = await pending;
    expect(finished.value).toEqual({
      type: 'turn.finished',
      turnId: 'turn-1',
      reason: 'interrupted',
    });
    expect(observed.cancelled).toBe(true);
    expect((await iterator.next()).done).toBe(true);
  });

  it('refuses a second turn while one is running', async () => {
    const { session, observed } = await openFakeSession({ hold: true });
    const iterator = session.send('hello', turnContext())[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    const pending = iterator.next();
    await observed.promptStarted;

    const second = session.send('again', turnContext({ turnId: 'turn-2' }))[Symbol.asyncIterator]();
    await expect(second.next()).rejects.toThrow('a turn is already running');

    await session.interrupt();
    await pending;
    for (;;) {
      const next = await iterator.next();
      if (next.done) {
        break;
      }
    }
  });

  it('surfaces prompt failures as an error event and a failed turn', async () => {
    const { session } = await openFakeSession({ failPrompt: true });
    const events = await collect(session.send('hello', turnContext()));

    const errors = events.filter((event) => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ type: 'error', retryable: false });
    expect(events.at(-1)).toEqual({
      type: 'turn.finished',
      turnId: 'turn-1',
      reason: 'error',
    });
  });

  it('honors an already aborted turn signal', async () => {
    const { session } = await openFakeSession({});
    const controller = new AbortController();
    controller.abort();

    const events = await collect(session.send('hello', turnContext({ signal: controller.signal })));
    expect(events.at(-1)).toEqual({
      type: 'turn.finished',
      turnId: 'turn-1',
      reason: 'interrupted',
    });
  });

  it('terminates once on dispose and rejects further turns', async () => {
    const { session, terminateCalls } = await openFakeSession({});
    await session.dispose();
    await session.dispose();
    expect(terminateCalls()).toBe(1);

    const iterator = session.send('hello', turnContext())[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow('disposed');
  });

  it('terminates the agent when the handshake fails', async () => {
    const broken = agent({ name: 'broken-acp' });
    let terminateCalls = 0;
    await expect(
      openAcpSession({
        providerId: 'prov-acp',
        logger: createLogger(),
        connect: (app) => app.connect(broken),
        terminate: async () => {
          terminateCalls += 1;
        },
        handshakeTimeoutMs: 1000,
      }),
    ).rejects.toThrow();
    expect(terminateCalls).toBe(1);
  });
});
