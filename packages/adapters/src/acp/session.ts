import { randomBytes } from 'node:crypto';
import {
  client,
  methods,
  MCP_PROTOCOL_VERSION,
  McpOverAcpProvider,
  PROTOCOL_VERSION,
  type AgentCapabilities,
  type ClientApp,
  type ClientConnection,
  type InitializeResponse,
  type McpOutcome,
  type McpRequestHandler,
  type McpServerRegistration,
  type NewSessionRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk/unstable';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterLogger,
  AdapterSession,
  ApprovalChoice,
  TurnContext,
  TurnToolOptions,
} from '@tuffcode/contracts';
import { SUBAGENT_TOOL_NAME } from '@tuffcode/prompt';
import { z } from 'zod';
import { isExtraToolName } from '../extra-tools.js';
import { classifyExtraTool, classifySubagentTool } from '../openai/tools.js';
import { redactToolInput } from '../redact.js';
import { profileAllows, resolveChildApproval } from '../tool-policy.js';
import {
  TUFFCODE_SERVER_NAME,
  type TuffcodeToolSpec,
} from '../tuffcode-tool-specs.js';
import {
  buildPromptBlocks,
  choosePermissionOption,
  decidePermission,
  emptyTranslationState,
  mapStopReason,
  translatePermissionRequest,
  translateSessionUpdate,
  type TranslationState,
} from './translate.js';

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;

type TurnItem =
  | { readonly kind: 'update'; readonly update: SessionUpdate }
  | { readonly kind: 'approval'; readonly event: AdapterEvent }
  | { readonly kind: 'stop'; readonly stopReason: StopReason }
  | { readonly kind: 'failure'; readonly error: unknown }
  | { readonly kind: 'closed' };

class TurnQueue {
  private readonly items: TurnItem[] = [];
  private readonly waiters: ((item: TurnItem | null) => void)[] = [];
  private closed = false;

  push(item: TurnItem): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(item);
      return;
    }
    this.items.push(item);
  }

  next(): Promise<TurnItem | null> {
    const item = this.items.shift();
    if (item !== undefined) {
      return Promise.resolve(item);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter(null);
    }
  }
}

interface ActiveTurn {
  readonly turnId: string;
  readonly ctx: TurnContext;
  readonly queue: TurnQueue;
  readonly approvals: Map<string, (choice: ApprovalChoice) => void>;
  interrupted: boolean;
}

export interface AcpSessionOptions {
  readonly providerId: string;
  readonly logger: AdapterLogger;
  /**
   * Connects a configured ACP client app to the agent. Production passes a
   * stdio stream; tests pass an in-process agent app.
   */
  readonly connect: (app: ClientApp) => ClientConnection;
  readonly terminate: () => Promise<void>;
  /**
   * The server-owned tools this adapter can execute for a turn, or undefined when the
   * server gave it no extra tool runner. They are served over MCP once the agent
   * advertises the ACP MCP transport.
   */
  readonly tools?: (ctx: TurnContext) => TuffcodeToolSpec[];
  readonly handshakeTimeoutMs?: number;
}

/**
 * Whether the agent advertises the unstable ACP MCP transport. The capability is not
 * in the stable `McpCapabilities` type, so it is read defensively rather than assumed.
 */
function supportsAcpMcp(capabilities: AgentCapabilities | undefined): boolean {
  const mcp = capabilities?.mcpCapabilities as unknown as Record<string, unknown> | undefined;
  return mcp?.['acp'] === true;
}

/** The harness tool a child profile should be asked about, by ACP tool kind. */
function childProfileName(kind: string | null | undefined): string | null {
  switch (kind) {
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'execute':
      return 'bash';
    case 'fetch':
      return 'web_fetch';
    case 'read':
    case 'search':
    case 'think':
      return 'read';
    default:
      return null;
  }
}

/** One spec as an MCP `tools/list` result shows it. */
function toolDefinition(spec: TuffcodeToolSpec): Record<string, unknown> {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: z.toJSONSchema(z.object(spec.schema)),
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === 'string' && error !== '' ? error : 'ACP request failed';
}

async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`ACP handshake timed out after ${ms}ms`));
    }, ms);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

class AcpSession implements AdapterSession {
  readonly providerId: string;
  private readonly logger: AdapterLogger;
  private readonly options: AcpSessionOptions;
  private readonly capabilitiesValue: AdapterCapabilities = {
    tools: true,
    approvals: true,
    resume: false,
    models: false,
  };
  private readonly localId = `acp_${randomBytes(8).toString('hex')}`;
  /** Serves Tuffcode's server tools to the agent over the ACP connection. */
  private readonly mcp: McpOverAcpProvider | null;
  private mcpRegistration: McpServerRegistration | null = null;
  /** The turn that created the session; tool calls outside a turn fall back to it. */
  private mcpCtx: TurnContext | null = null;
  private connection: ClientConnection | null = null;
  private sessionId: string | null = null;
  private sessionCwd: string | null = null;
  private announcedSessionId: string | null = null;
  private agentCapabilities: AgentCapabilities | undefined;
  private active: ActiveTurn | null = null;
  private translation: TranslationState = emptyTranslationState;
  private disposed = false;

  constructor(options: AcpSessionOptions, mcp: McpOverAcpProvider | null) {
    this.options = options;
    this.providerId = options.providerId;
    this.logger = options.logger;
    this.mcp = mcp;
  }

  get id(): string {
    return this.sessionId ?? this.localId;
  }

  get capabilities(): AdapterCapabilities {
    return this.capabilitiesValue;
  }

  /**
   * The server tools this session can execute. A vendor agent only reaches them when
   * it advertises the ACP MCP transport, so the prompt never names one it cannot call.
   */
  get serverTools(): TurnToolOptions {
    const extra = this.options.tools !== undefined && supportsAcpMcp(this.agentCapabilities);
    return {
      subagent: false,
      extra,
      todo: extra,
      skill: extra,
      webFetch: extra,
      webSearch: extra,
      browser: extra,
      mcp: extra,
    };
  }

  /** Serves `server/discover`, `tools/list` and `tools/call` from the shared specs. */
  private readonly handleMcpRequest: McpRequestHandler = async (operation) => {
    const ctx = this.active?.ctx ?? this.mcpCtx;
    const specs = ctx === null ? [] : (this.options.tools?.(ctx) ?? []);
    if (operation.method === 'server/discover') {
      return {
        result: {
          resultType: 'complete',
          supportedVersions: [MCP_PROTOCOL_VERSION],
          capabilities: { tools: {} },
          _meta: {
            'io.modelcontextprotocol/serverInfo': {
              name: TUFFCODE_SERVER_NAME,
              version: '1.0.0',
            },
          },
        },
      };
    }
    if (operation.method === 'tools/list') {
      return { result: { resultType: 'complete', tools: specs.map(toolDefinition) } };
    }
    if (operation.method === 'tools/call') {
      return this.callMcpTool(specs, operation.params, ctx, operation.requestId);
    }
    return { error: { code: -32601, message: `method not supported: ${operation.method}` } };
  };

  /** A tool failure the agent reads as text, never a transport error. */
  private toolError(text: string): McpOutcome {
    return {
      result: {
        resultType: 'complete',
        content: [{ type: 'text', text }],
        isError: true,
      },
    };
  }

  /** Runs one tool call in this process, through the same specs the harness uses. */
  private async callMcpTool(
    specs: readonly TuffcodeToolSpec[],
    params: Record<string, unknown> | undefined,
    ctx: TurnContext | null,
    requestId: string,
  ): Promise<McpOutcome> {
    const name = params?.['name'];
    if (typeof name !== 'string') {
      return { error: { code: -32602, message: 'tools/call requires a tool name' } };
    }
    const spec = specs.find((entry) => entry.name === name);
    if (spec === undefined) {
      return { error: { code: -32602, message: `unknown tool: ${name}` } };
    }
    if (ctx === null) {
      return this.toolError('no active turn for this tool call');
    }
    const raw = params?.['arguments'];
    const args =
      typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    // Both rules apply, profile first: a profile that forbids a tool refuses whatever
    // the permission mode says, and read-only refuses whatever the profile says.
    if (ctx.toolProfile !== undefined) {
      const verdict = profileAllows(name, args, ctx.toolProfile, ctx.cwd);
      if (!verdict.allowed) {
        return this.toolError(verdict.reason);
      }
    }
    let decision =
      name === SUBAGENT_TOOL_NAME
        ? classifySubagentTool(ctx.permissionMode, args)
        : isExtraToolName(name)
          ? classifyExtraTool(name, args, ctx.permissionMode)
          : 'deny';
    // A child has no approval surface. accept-edits and full-auto already grant the
    // call, ask fails closed with the tool named, and read-only denied above.
    if (ctx.toolProfile !== undefined) {
      const resolved = resolveChildApproval(decision, ctx.permissionMode, name);
      decision = resolved.decision;
      if (decision === 'deny') {
        return this.toolError(
          resolved.reason ?? `tool is not allowed in ${ctx.permissionMode} mode`,
        );
      }
    }
    if (decision === 'deny') {
      return this.toolError(`tool is not allowed in ${ctx.permissionMode} mode`);
    }
    if (decision === 'approve') {
      const turn = this.active;
      if (turn === null) {
        return this.toolError('approval is not available outside a turn');
      }
      const approvalId = `apr_${randomBytes(8).toString('hex')}`;
      const choice = await this.askApproval(turn, {
        type: 'approval.requested',
        turnId: ctx.turnId,
        approvalId,
        toolCallId: requestId,
        name,
        input: redactToolInput(args),
      });
      if (ctx.signal.aborted) {
        return this.toolError('[interrupted]');
      }
      if (choice === 'deny') {
        return this.toolError('denied by user');
      }
    }
    const result = await spec.run(args);
    return {
      result: {
        resultType: 'complete',
        content: result.content,
        ...(result.isError === true ? { isError: true } : {}),
      },
    };
  }

  /** Queues one approval event and waits for the matching `approve` call. */
  private askApproval(
    turn: ActiveTurn,
    event: Extract<AdapterEvent, { type: 'approval.requested' }>,
  ): Promise<ApprovalChoice> {
    const decision = new Promise<ApprovalChoice>((resolve) => {
      turn.approvals.set(event.approvalId, resolve);
    });
    turn.queue.push({ kind: 'approval', event });
    return decision;
  }

  attach(connection: ClientConnection): void {
    this.connection = connection;
    void connection.closed.then(() => {
      const turn = this.active;
      if (turn) {
        turn.queue.push({ kind: 'closed' });
      }
    });
  }

  onInitialize(response: InitializeResponse): void {
    this.agentCapabilities = response.agentCapabilities;
    this.capabilitiesValue.resume = response.agentCapabilities?.loadSession === true;
    this.logger.info('acp agent initialized', {
      providerId: this.providerId,
      agent: response.agentInfo?.name ?? 'unknown',
      protocolVersion: response.protocolVersion,
    });
  }

  onUpdate(sessionId: string, update: SessionUpdate): void {
    if (sessionId !== this.sessionId) {
      return;
    }
    this.active?.queue.push({ kind: 'update', update });
  }

  /** A permission decision as an ACP response, with an optional reason in `_meta`. */
  private permissionResponse(
    request: RequestPermissionRequest,
    choice: 'allow' | 'deny',
    reason?: string,
  ): RequestPermissionResponse {
    const option = choosePermissionOption(request.options, choice);
    const outcome = option
      ? ({ outcome: 'selected', optionId: option.optionId } as const)
      : ({ outcome: 'cancelled' } as const);
    return reason === undefined ? { outcome } : { outcome, _meta: { reason } };
  }

  async onPermissionRequest(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const turn = this.active;
    if (!turn || request.sessionId !== this.sessionId) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const { ctx } = turn;
    const verdict = decidePermission(ctx.permissionMode, request.toolCall.kind);
    if (ctx.toolProfile !== undefined) {
      // A child gets the same rule as its MCP tool calls: profile first, then the
      // effect mapping, and never an approval event nothing can answer.
      const raw = request.toolCall.rawInput;
      const input =
        typeof raw === 'object' && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const profileName = childProfileName(request.toolCall.kind);
      if (profileName !== null) {
        const allowed = profileAllows(profileName, input, ctx.toolProfile, ctx.cwd);
        if (!allowed.allowed) {
          return this.permissionResponse(request, 'deny', allowed.reason);
        }
      }
      const displayName =
        request.toolCall.name ?? request.toolCall.title ?? request.toolCall.kind ?? 'tool';
      const effectName =
        profileName === 'edit' ? 'edit' : displayName;
      const resolved = resolveChildApproval(
        verdict === 'ask' ? 'approve' : verdict,
        ctx.permissionMode,
        effectName,
      );
      if (resolved.decision === 'deny') {
        return this.permissionResponse(
          request,
          'deny',
          resolved.reason ?? `tool is not allowed in ${ctx.permissionMode} mode`,
        );
      }
      return this.permissionResponse(request, 'allow');
    }
    if (verdict !== 'ask') {
      return this.permissionResponse(request, verdict === 'allow' ? 'allow' : 'deny');
    }

    const approvalId = `appr_${randomBytes(8).toString('hex')}`;
    const event = translatePermissionRequest(request, turn.turnId, approvalId);
    const choice = await this.askApproval(turn, event as Extract<AdapterEvent, { type: 'approval.requested' }>);
    return this.permissionResponse(request, choice === 'deny' ? 'deny' : 'allow');
  }

  approve(approvalId: string, decision: ApprovalChoice): void {
    const turn = this.active;
    const resolve = turn?.approvals.get(approvalId);
    if (!turn || !resolve) {
      return;
    }
    turn.approvals.delete(approvalId);
    resolve(decision);
  }

  async interrupt(): Promise<void> {
    const turn = this.active;
    if (!turn) {
      return;
    }
    await this.cancelTurn(turn);
  }

  private async cancelTurn(turn: ActiveTurn): Promise<void> {
    turn.interrupted = true;
    for (const resolve of turn.approvals.values()) {
      resolve('deny');
    }
    turn.approvals.clear();

    const connection = this.connection;
    const sessionId = this.sessionId;
    if (!connection || !sessionId) {
      turn.queue.push({ kind: 'closed' });
      return;
    }
    try {
      await connection.agent.notify(methods.agent.session.cancel, { sessionId });
    } catch {
      this.logger.warn('acp cancel failed, terminating agent', { providerId: this.providerId });
      connection.close();
      await this.options.terminate();
      turn.queue.push({ kind: 'closed' });
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const registration = this.mcpRegistration;
    this.mcpRegistration = null;
    if (registration !== null) {
      await registration.dispose().catch(() => undefined);
    }
    const turn = this.active;
    this.active = null;
    if (turn) {
      for (const resolve of turn.approvals.values()) {
        resolve('deny');
      }
      turn.approvals.clear();
      turn.queue.close();
    }
    const connection = this.connection;
    this.connection = null;
    try {
      connection?.close();
    } catch {
      // The connection may already be closed.
    }
    await this.options.terminate();
  }

  private async ensureSession(ctx: TurnContext): Promise<string> {
    if (this.sessionId !== null && this.sessionCwd === ctx.cwd) {
      return this.sessionId;
    }
    const connection = this.connection;
    if (!connection) {
      throw new Error('ACP connection is not open');
    }
    // Register before session/new: the agent may list tools as soon as it connects,
    // and the declaration must already be live when the session names it.
    if (this.mcp !== null && this.mcpRegistration === null && this.serverTools.extra) {
      this.mcpCtx = ctx;
      this.mcpRegistration = this.mcp.registerServer(connection.agent, {
        name: TUFFCODE_SERVER_NAME,
        handler: this.handleMcpRequest,
      });
    }
    const mcpServers: NewSessionRequest['mcpServers'] = [];
    if (this.mcpRegistration !== null) {
      // The acp transport is unstable and absent from the stable `McpServer` union.
      mcpServers.push(
        this.mcpRegistration.declaration as unknown as NewSessionRequest['mcpServers'][number],
      );
    }
    const request: NewSessionRequest = { cwd: ctx.cwd, mcpServers };
    if (ctx.systemPrompt !== '' && this.agentCapabilities?.sessionCapabilities?.systemPrompt) {
      request.systemPrompt = {
        mode: 'append',
        content: [{ type: 'text', text: ctx.systemPrompt }],
      };
    }
    const response = await connection.agent.request(methods.agent.session.new, request);
    this.sessionId = response.sessionId;
    this.sessionCwd = ctx.cwd;
    this.translation = emptyTranslationState;
    this.logger.info('acp session created', { providerId: this.providerId });
    return response.sessionId;
  }

  async *send(text: string, ctx: TurnContext): AsyncIterable<AdapterEvent> {
    if (this.disposed) {
      throw new Error('ACP session is disposed');
    }
    if (this.active) {
      throw new Error('a turn is already running');
    }
    const sessionId = await this.ensureSession(ctx);
    const turn: ActiveTurn = {
      turnId: ctx.turnId,
      ctx,
      queue: new TurnQueue(),
      approvals: new Map(),
      interrupted: false,
    };
    this.active = turn;
    const onAbort = () => {
      void this.interrupt();
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    let settled = false;
    try {
      if (this.announcedSessionId !== sessionId) {
        this.announcedSessionId = sessionId;
        yield {
          type: 'session.started',
          sessionId,
          model: ctx.model,
          capabilities: {
            tools: this.capabilitiesValue.tools,
            approvals: this.capabilitiesValue.approvals,
            resume: this.capabilitiesValue.resume,
          },
        };
      }
      yield { type: 'turn.started', turnId: ctx.turnId };

      if (ctx.signal.aborted) {
        settled = true;
        yield { type: 'turn.finished', turnId: ctx.turnId, reason: 'interrupted' };
        return;
      }

      const connection = this.connection;
      if (!connection) {
        settled = true;
        yield { type: 'error', message: 'ACP connection is not open', retryable: false };
        yield { type: 'turn.finished', turnId: ctx.turnId, reason: 'error' };
        return;
      }

      let prompt: Promise<PromptResponse>;
      try {
        prompt = connection.agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: buildPromptBlocks(text, ctx.attachments, {
            imageCapable:
              ctx.vision && this.agentCapabilities?.promptCapabilities?.image === true,
          }),
        });
      } catch (error) {
        settled = true;
        yield { type: 'error', message: errorMessage(error), retryable: false };
        yield { type: 'turn.finished', turnId: ctx.turnId, reason: 'error' };
        return;
      }
      prompt.then(
        (response) => {
          turn.queue.push({ kind: 'stop', stopReason: response.stopReason });
        },
        (error: unknown) => {
          turn.queue.push({ kind: 'failure', error });
        },
      );

      for (;;) {
        const item = await turn.queue.next();
        if (item === null) {
          settled = true;
          yield { type: 'error', message: 'ACP agent connection closed', retryable: false };
          yield { type: 'turn.finished', turnId: ctx.turnId, reason: 'interrupted' };
          return;
        }
        switch (item.kind) {
          case 'update': {
            const result = translateSessionUpdate(item.update, turn.turnId, this.translation);
            this.translation = result.state;
            for (const event of result.events) {
              yield event;
            }
            break;
          }
          case 'approval': {
            yield item.event;
            break;
          }
          case 'stop': {
            settled = true;
            yield {
              type: 'turn.finished',
              turnId: ctx.turnId,
              reason: mapStopReason(item.stopReason, turn.interrupted),
            };
            return;
          }
          case 'failure': {
            settled = true;
            if (turn.interrupted) {
              yield { type: 'turn.finished', turnId: ctx.turnId, reason: 'interrupted' };
              return;
            }
            yield { type: 'error', message: errorMessage(item.error), retryable: false };
            yield { type: 'turn.finished', turnId: ctx.turnId, reason: 'error' };
            return;
          }
          case 'closed': {
            settled = true;
            yield { type: 'error', message: 'ACP agent connection closed', retryable: false };
            yield { type: 'turn.finished', turnId: ctx.turnId, reason: 'interrupted' };
            return;
          }
        }
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      for (const resolve of turn.approvals.values()) {
        resolve('deny');
      }
      turn.approvals.clear();
      const abandoned = !settled && this.active === turn;
      if (this.active === turn) {
        this.active = null;
      }
      turn.queue.close();
      if (abandoned) {
        void this.cancelTurn(turn);
      }
    }
  }
}

/**
 * Opens an ACP client connection, completes `initialize`, and returns an
 * `AdapterSession`. The ACP session itself is created lazily on the first
 * `send`, because the contract supplies `cwd` per turn.
 */
export async function openAcpSession(options: AcpSessionOptions): Promise<AdapterSession> {
  const mcp = options.tools === undefined ? null : new McpOverAcpProvider();
  const state = new AcpSession(options, mcp);
  const app = client({ name: 'Tuffcode' });
  app.onNotification(methods.client.session.update, ({ params }) => {
    state.onUpdate(params.sessionId, params.update);
  });
  app.onRequest(methods.client.session.requestPermission, ({ params }) =>
    state.onPermissionRequest(params),
  );
  if (mcp !== null) {
    app.onRequest(methods.client.mcp.message, mcp.handleRequest);
  }

  const connection = options.connect(app);
  state.attach(connection);
  try {
    const response = await withTimeout(
      connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'Tuffcode', title: 'Tuffcode', version: '0.0.0' },
      }),
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
      () => connection.close(),
    );
    state.onInitialize(response);
  } catch (error) {
    connection.close();
    try {
      await options.terminate();
    } catch {
      // The handshake error is the useful failure; keep it as the thrown cause.
    }
    throw error;
  }
  return state;
}
