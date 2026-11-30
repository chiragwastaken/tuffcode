import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  AdapterUnavailableError,
  type AdapterDeps,
  type AdapterEvent,
  type AdapterSession,
  type ExtraToolName,
  type PermissionMode,
  type ProviderConfig,
  type TurnContext,
} from '@tuffcode/contracts';
import { newId } from '@tuffcode/shared';
import {
  SUBAGENT_TOOL,
  SUBAGENT_TOOL_NAME,
  TODO_TOOL,
  toolFunctionSpec,
  type ToolFunctionSpec,
} from '@tuffcode/prompt';
import {
  classifyExtraTool,
  classifySubagentTool,
  createToolSessionState,
  executeTool,
  type ToolSessionState,
} from '../openai/tools.js';
import {
  allowedToolSchemas,
  isServerToolOffered,
  NO_SERVER_TOOLS,
  profileAllows,
  resolveToolOptions,
} from '../tool-policy.js';
import { executeWithRetry } from '../tool-retry.js';
import {
  decideCodexAuth,
  type CodexAuthDecision,
  type CodexAuthReport,
  type CodexProviderAuth,
} from './auth.js';
import { asRecord, readString } from './guards.js';
import {
  createJsonlRpcClient,
  type JsonlRpcClient,
  type RpcId,
} from './jsonrpc.js';
import {
  createTurnState,
  isApprovalMethod,
  mapApprovalRequest,
  mapNotification,
  type ApprovalWireDecision,
  type CodexTurnState,
  type TurnReason,
} from './mapping.js';
import { CODEX_METHODS, UNSUPPORTED_SERVER_REQUEST } from './protocol.js';

/** Client identity reported in the app-server `initialize` handshake. */
const CLIENT_NAME = 'tuffcode';
const CLIENT_TITLE = 'Tuffcode';
const CLIENT_VERSION = '0.0.0';

/** `codex login status` exits within a moment; never block adapter creation longer. */
const LOGIN_PROBE_TIMEOUT_MS = 5_000;

/** Only classification needs stderr; the text is never logged or persisted. */
const STDERR_SNIFF_LIMIT = 4_096;

/**
 * The subset of a child process this adapter uses. Tests provide a fake with
 * in-memory streams so no real CLI is spawned.
 */
export interface CodexChild {
  readonly pid: number | null;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  onError(listener: (error: Error) => void): void;
}

export type CodexSpawn = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => CodexChild;

export interface CodexAdapterOverrides {
  /** Test seam: replace the real `child_process.spawn` wrapper. */
  spawn?: CodexSpawn;
  /** Skip the auth gate (tests, or offline local models). */
  skipLoginCheck?: boolean;
  requestTimeoutMs?: number;
}

class EventQueue<T> {
  private readonly items: T[] = [];
  private waitPromise: Promise<void> | null = null;
  private resolveWait: (() => void) | null = null;

  push(item: T): void {
    this.items.push(item);
    const resolve = this.resolveWait;
    this.waitPromise = null;
    this.resolveWait = null;
    resolve?.();
  }

  shift(): T | undefined {
    return this.items.shift();
  }

  wait(): Promise<void> {
    if (this.items.length > 0) return Promise.resolve();
    if (this.waitPromise === null) {
      this.waitPromise = new Promise<void>((resolve) => {
        this.resolveWait = resolve;
      });
    }
    return this.waitPromise;
  }
}

interface PendingApproval {
  rpcId: RpcId;
  method: string;
  turnId: string;
  kind: string | null;
}

interface ActiveTurn {
  turnId: string;
  mode: PermissionMode;
  ctx: TurnContext;
  state: CodexTurnState;
  queue: EventQueue<AdapterEvent>;
  interrupted: boolean;
}

interface PendingToolCall {
  rpcId: RpcId;
  turnId: string;
  name: string;
  args: Record<string, unknown>;
  ctx: TurnContext;
}

/** Approval policy values accepted by `thread/start` and `turn/start`. */
export type CodexApprovalPolicy = 'untrusted' | 'on-request' | 'never';

/** Sandbox mode values accepted by `thread/start`. */
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/**
 * The server tools a Codex thread can receive as dynamic functions. Only todo and the
 * subagent tool qualify: Codex brings its own file and shell tools. The turn options and
 * the child profile decide what is offered, so a tool the turn denies is never advertised.
 */
function dynamicToolSpecs(ctx: TurnContext, deps: AdapterDeps): ToolFunctionSpec[] {
  const options = resolveToolOptions(ctx, deps);
  const offered = new Set(allowedToolSchemas(undefined, options, ctx.toolProfile).map((schema) => schema.name));
  const specs: ToolFunctionSpec[] = [];
  if (offered.has(TODO_TOOL.name)) specs.push(toolFunctionSpec(TODO_TOOL));
  if (offered.has(SUBAGENT_TOOL_NAME)) specs.push(toolFunctionSpec(SUBAGENT_TOOL));
  return specs;
}

/** The approval policy one Tuffcode mode maps to. */
export function codexApprovalPolicy(mode: PermissionMode): CodexApprovalPolicy {
  switch (mode) {
    case 'read-only':
      return 'never';
    case 'full-auto':
      return 'never';
    case 'ask':
    case 'accept-edits':
      return 'on-request';
  }
}

/** The sandbox mode one Tuffcode mode maps to. */
export function codexSandboxMode(mode: PermissionMode): CodexSandboxMode {
  switch (mode) {
    case 'read-only':
      return 'read-only';
    case 'ask':
    case 'accept-edits':
      return 'workspace-write';
    case 'full-auto':
      return 'danger-full-access';
  }
}

const CODEX_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

/** `turn/start` effort override; levels Codex does not know are left to its default. */
export function codexEffort(effort: string | undefined): { effort?: string } {
  return effort !== undefined && CODEX_EFFORTS.has(effort) ? { effort } : {};
}

/** Sandbox policy object accepted by `turn/start` overrides. */
export function codexSandboxPolicy(mode: PermissionMode, cwd: string): Record<string, unknown> {
  switch (mode) {
    case 'read-only':
      return { type: 'readOnly', networkAccess: false };
    case 'ask':
    case 'accept-edits':
      return {
        type: 'workspaceWrite',
        writableRoots: [cwd],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    case 'full-auto':
      return { type: 'dangerFullAccess' };
  }
}

class CodexAdapter implements AdapterSession {
  readonly id: string;
  readonly providerId: string;
  readonly capabilities = { tools: true, approvals: true, resume: true, models: true };
  /**
   * Codex app-server may accept dynamic tools at `thread/start`, but the wire shape is
   * unverified against an installed CLI, so this session reports no server tools and
   * prompt planning never names one it cannot call. Tracked in #514.
   */
  readonly serverTools = NO_SERVER_TOOLS;

  private readonly client: JsonlRpcClient;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly closedPromise: Promise<void>;
  private closedResolve: () => void = () => {};
  private closed = false;
  private disposed = false;
  private started = false;
  private threadId: string | null = null;
  private activeTurn: ActiveTurn | null = null;
  private dynamicToolsUnsupported = false;
  private readonly toolState: ToolSessionState = createToolSessionState();
  private readonly pendingToolCalls = new Map<string, PendingToolCall>();
  private stderrBytes = 0;

  constructor(
    private readonly provider: ProviderConfig,
    private readonly deps: AdapterDeps,
    private readonly child: CodexChild,
    requestTimeoutMs?: number,
  ) {
    this.id = `sess_${randomUUID()}`;
    this.providerId = provider.id;
    this.closedPromise = new Promise<void>((resolve) => {
      this.closedResolve = resolve;
    });

    this.child.onExit((code, signal) => {
      this.markClosed(`app-server exited (${code ?? signal ?? 'unknown'})`);
    });
    this.child.onError(() => {
      this.markClosed('app-server failed to start');
    });
    this.watchStderr();

    this.client = createJsonlRpcClient({
      input: this.child.stdout,
      output: this.child.stdin,
      requestTimeoutMs,
      logger: deps.logger,
      handlers: {
        onNotification: (method, params) => this.handleNotification(method, params),
        onRequest: (id, method, params) => this.handleServerRequest(id, method, params),
        onClose: (reason) => this.markClosed(reason),
      },
    });
  }

  /** Send `initialize`, then the `initialized` notification the server expects. */
  async handshake(): Promise<void> {
    await this.client.request(CODEX_METHODS.initialize, {
      clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version: CLIENT_VERSION },
      // dynamicTools is an experimental field; the capability is required for thread/start.
      capabilities: { experimentalApi: true },
    });
    this.client.notify(CODEX_METHODS.initialized);
    this.deps.logger.debug('codex app-server initialized');
  }

  /**
   * Ask the app-server how the active model provider authenticates. Returns
   * null when the CLI does not answer `account/read` (older releases, or a
   * response without the fields read here), so the caller can fall back to the
   * `codex login status` probe.
   */
  async readAuthReport(): Promise<CodexAuthReport | null> {
    let result: unknown;
    try {
      result = await this.client.request(CODEX_METHODS.accountRead, {});
    } catch {
      return null;
    }

    const account = asRecord(result);
    const requiresOpenaiAuth = account?.['requiresOpenaiAuth'];
    if (typeof requiresOpenaiAuth !== 'boolean') return null;

    return {
      requiresOpenaiAuth,
      signedIn: asRecord(account?.['account']) !== null,
      provider: requiresOpenaiAuth ? null : await this.readActiveProvider(),
    };
  }

  /** The provider `model_provider` selects, with the auth mode it declares. */
  private async readActiveProvider(): Promise<CodexProviderAuth | null> {
    let result: unknown;
    try {
      result = await this.client.request(CODEX_METHODS.modelProviderList, {});
    } catch {
      return null;
    }

    const list = asRecord(result);
    const activeId = readString(list?.['defaultProviderId']);
    const entries = list?.['data'];
    if (activeId === null || !Array.isArray(entries)) return null;

    for (const entry of entries) {
      const provider = asRecord(entry);
      if (provider === null || readString(provider['id']) !== activeId) continue;
      const auth = asRecord(asRecord(provider['settings'])?.['auth']);
      return {
        id: activeId,
        mode: readString(auth?.['mode']),
        envKey: readString(auth?.['envKey']),
      };
    }
    return null;
  }

  async *send(text: string, ctx: TurnContext): AsyncIterable<AdapterEvent> {
    if (this.disposed) throw new Error('codex adapter disposed');
    if (this.activeTurn !== null) throw new Error('codex adapter already has an active turn');

    const state = createTurnState(ctx.turnId);
    state.threadId = this.threadId;
    const turn: ActiveTurn = {
      turnId: ctx.turnId,
      mode: ctx.permissionMode,
      ctx,
      state,
      queue: new EventQueue<AdapterEvent>(),
      interrupted: false,
    };
    this.activeTurn = turn;

    let sawFinish = false;
    let reason: TurnReason = 'complete';
    let abortHandler: (() => void) | null = null;
    const abortPromise = new Promise<void>((resolve) => {
      abortHandler = () => resolve();
      if (ctx.signal.aborted) {
        resolve();
        return;
      }
      ctx.signal.addEventListener('abort', abortHandler, { once: true });
    });

    try {
      if (!this.started) {
        this.started = true;
        yield {
          type: 'session.started',
          sessionId: this.id,
          model: this.modelFor(ctx) ?? 'codex',
          capabilities: { tools: true, approvals: true, resume: true },
        };
      }
      yield { type: 'turn.started', turnId: ctx.turnId };

      if (ctx.signal.aborted || turn.interrupted) {
        reason = 'interrupted';
      } else {
        const threadId = await this.ensureThread(ctx);
        state.threadId = threadId;

        if (ctx.signal.aborted || turn.interrupted) {
          reason = 'interrupted';
        } else {
          const startResult = await this.client.request(
            CODEX_METHODS.turnStart,
            this.turnParams(threadId, text, ctx),
          );
          const codexTurnId = readString(asRecord(asRecord(startResult)?.turn)?.id);
          if (codexTurnId !== null && state.codexTurnId === null) state.codexTurnId = codexTurnId;
          this.deps.logger.debug('codex turn started', { turnId: ctx.turnId });

          // interrupt() may have fired while turn/start was in flight, before
          // the vendor turn id was known.
          if (turn.interrupted) this.interruptTurn(turn);

          while (true) {
            const event = turn.queue.shift();
            if (event !== undefined) {
              yield event;
              if (event.type === 'turn.finished') {
                sawFinish = true;
                break;
              }
              continue;
            }

            if (ctx.signal.aborted || turn.interrupted) {
              reason = 'interrupted';
              break;
            }
            if (this.closed) {
              reason = 'error';
              break;
            }

            await Promise.race([turn.queue.wait(), abortPromise, this.closedPromise]);
          }

          if (ctx.signal.aborted || turn.interrupted) reason = 'interrupted';
        }
      }
    } catch (error) {
      if (ctx.signal.aborted || turn.interrupted) {
        reason = 'interrupted';
      } else {
        const message = error instanceof Error ? error.message : 'turn failed';
        this.deps.logger.warn('codex turn failed', { turnId: ctx.turnId });
        yield { type: 'error', message: `codex: ${message}`, retryable: false };
        reason = 'error';
      }
    } finally {
      if (abortHandler !== null) ctx.signal.removeEventListener('abort', abortHandler);
      this.denyPendingApprovals(turn.turnId);
      if (this.activeTurn === turn) this.activeTurn = null;
      if (!sawFinish && !turn.state.finished) {
        // The consumer stopped reading; stop the vendor turn too.
        this.interruptTurn(turn);
      }
    }

    if (!sawFinish) {
      yield { type: 'turn.finished', turnId: ctx.turnId, reason };
    }
  }

  approve(approvalId: string, decision: 'allow' | 'allow-thread' | 'deny'): void {
    const tool = this.pendingToolCalls.get(approvalId);
    if (tool !== undefined) {
      this.pendingToolCalls.delete(approvalId);
      if (decision === 'deny') {
        this.respondDynamicTool(tool.rpcId, 'denied by user', true);
      } else {
        void this.runDynamicTool(tool.rpcId, tool.name, tool.args, tool.ctx);
      }
      return;
    }
    const pending = this.pendingApprovals.get(approvalId);
    if (pending === undefined) return;
    this.pendingApprovals.delete(approvalId);

    const wire: ApprovalWireDecision =
      decision === 'allow' ? 'accept' : decision === 'allow-thread' ? 'acceptForSession' : 'decline';
    this.respondApproval(pending, wire);
  }

  async interrupt(): Promise<void> {
    const turn = this.activeTurn;
    if (turn === null || this.disposed) return;

    turn.interrupted = true;
    this.denyPendingApprovals(turn.turnId);
    this.interruptTurn(turn);
    turn.queue.push({ type: 'turn.finished', turnId: turn.turnId, reason: 'interrupted' });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const turn = this.activeTurn;
    if (turn !== null) {
      this.denyPendingApprovals(turn.turnId);
      turn.queue.push({ type: 'turn.finished', turnId: turn.turnId, reason: 'interrupted' });
    }
    this.activeTurn = null;
    this.closed = true;
    this.closedResolve();
    this.client.dispose('codex adapter disposed');

    try {
      this.child.kill();
    } catch {
      // The process is already gone.
    }
    if (this.stderrBytes > 0) {
      this.deps.logger.debug('codex app-server stderr discarded', { bytes: this.stderrBytes });
    }
  }

  private async ensureThread(ctx: TurnContext): Promise<string> {
    if (this.threadId !== null) return this.threadId;

    const model = this.modelFor(ctx);
    const specs = dynamicToolSpecs(ctx, this.deps);
    const result = await this.requestThreadStart({
      cwd: ctx.cwd,
      approvalPolicy: codexApprovalPolicy(ctx.permissionMode),
      sandbox: codexSandboxMode(ctx.permissionMode),
      ...(model === null ? {} : { model }),
      ...(ctx.systemPrompt.trim().length === 0 ? {} : { baseInstructions: ctx.systemPrompt }),
      ...(ctx.brainSlice.trim().length === 0 ? {} : { developerInstructions: ctx.brainSlice }),
      ...(specs.length === 0 ? {} : { dynamicTools: specs }),
    });

    const threadId = readString(asRecord(asRecord(result)?.thread)?.id);
    if (threadId === null) {
      throw new Error('app-server did not return a thread id');
    }
    this.threadId = threadId;
    this.deps.logger.debug('codex thread created');
    return threadId;
  }

  /**
   * Starts the thread, dropping `dynamicTools` once if this app-server build rejects
   * the experimental field. The prompt already names the todo list and delegation, so
   * the fallback stays prompt-only; one warning records why the tools are not callable.
   */
  private async requestThreadStart(params: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.client.request(CODEX_METHODS.threadStart, params);
    } catch (error) {
      if (this.dynamicToolsUnsupported || params['dynamicTools'] === undefined) throw error;
      this.dynamicToolsUnsupported = true;
      this.deps.logger.warn('codex app-server rejected dynamic tools; todo and subagent stay prompt-only', {
        providerId: this.providerId,
      });
      const { dynamicTools: _dropped, ...without } = params;
      return await this.client.request(CODEX_METHODS.threadStart, without);
    }
  }

  private turnParams(threadId: string, text: string, ctx: TurnContext): Record<string, unknown> {
    const input: Record<string, unknown>[] = [{ type: 'text', text }];
    for (const attachment of ctx.attachments) {
      if (attachment.kind === 'image') {
        // Inline bytes travel as a data URL; a path is read by the app-server itself.
        if (attachment.data !== undefined && ctx.vision) {
          input.push({
            type: 'image',
            url: `data:${attachment.mimeType ?? 'image/png'};base64,${attachment.data}`,
          });
        } else if (attachment.data !== undefined) {
          input.push({
            type: 'text',
            text: `[Image attached: ${attachment.name ?? 'image'} - this model cannot view images]`,
          });
        } else if (attachment.path !== undefined) {
          input.push({ type: 'localImage', path: attachment.path });
        }
        continue;
      }
      if (attachment.path !== undefined) {
        input.push({ type: 'mention', name: basename(attachment.path), path: attachment.path });
      }
    }

    const model = this.modelFor(ctx);
    return {
      threadId,
      input,
      cwd: ctx.cwd,
      approvalPolicy: codexApprovalPolicy(ctx.permissionMode),
      sandboxPolicy: codexSandboxPolicy(ctx.permissionMode, ctx.cwd),
      ...(model === null ? {} : { model }),
      ...codexEffort(ctx.reasoningEffort),
    };
  }

  private modelFor(ctx: TurnContext): string | null {
    return ctx.model.trim().length > 0 ? ctx.model : readString(this.provider.config.model);
  }

  private interruptTurn(turn: ActiveTurn): void {
    const threadId = turn.state.threadId ?? this.threadId;
    const codexTurnId = turn.state.codexTurnId;
    if (threadId === null || codexTurnId === null) return;

    this.client.request(CODEX_METHODS.turnInterrupt, { threadId, turnId: codexTurnId }).catch(() => {
      this.deps.logger.warn('codex turn interrupt failed', { turnId: turn.turnId });
    });
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === CODEX_METHODS.serverRequestResolved) {
      const requestId = asRecord(params)?.requestId;
      if (typeof requestId === 'number' || typeof requestId === 'string') {
        this.resolvePendingByRpcId(requestId);
      }
      return;
    }

    const turn = this.activeTurn;
    if (turn === null) return;

    for (const event of mapNotification(method, params, turn.state)) {
      turn.queue.push(event);
    }
  }

  private handleServerRequest(id: RpcId, method: string, params: unknown): void {
    const turn = this.activeTurn;
    if (turn === null) {
      this.client.respondError(id, UNSUPPORTED_SERVER_REQUEST, `unsupported server request: ${method}`);
      return;
    }
    if (method === CODEX_METHODS.toolCall) {
      this.handleDynamicToolCall(id, params, turn);
      return;
    }
    if (!isApprovalMethod(method)) {
      this.client.respondError(id, UNSUPPORTED_SERVER_REQUEST, `unsupported server request: ${method}`);
      return;
    }

    const mapping = mapApprovalRequest(method, params, turn.mode, turn.turnId);
    if (mapping === null) {
      this.client.respondError(id, UNSUPPORTED_SERVER_REQUEST, `unsupported server request: ${method}`);
      return;
    }

    const kind = readString(asRecord(params)?.kind);
    if (mapping.autoDecision !== null) {
      this.respondApproval({ rpcId: id, method, turnId: turn.turnId, kind }, mapping.autoDecision);
      return;
    }

    let approvalId = mapping.approvalId;
    if (this.pendingApprovals.has(approvalId)) {
      approvalId = `${approvalId}:${String(id)}`;
    }
    this.pendingApprovals.set(approvalId, { rpcId: id, method, turnId: turn.turnId, kind });

    if (mapping.event !== null && mapping.event.type === 'approval.requested') {
      turn.queue.push({ ...mapping.event, approvalId });
    }
  }

  /**
   * One `item/tool/call` from the app-server. Offering a dynamic tool is not permission
   * to use it: the turn options, the child profile and the permission mode are checked
   * here before anything runs, and a refusal answers the vendor call with an error.
   */
  private handleDynamicToolCall(rpcId: RpcId, params: unknown, turn: ActiveTurn): void {
    const record = asRecord(params);
    const name = readString(record?.tool);
    const namespace = readString(record?.namespace);
    const args = asRecord(record?.arguments) ?? {};
    if (namespace !== null) {
      this.respondDynamicTool(rpcId, 'namespaced dynamic tools are not supported', true);
      return;
    }
    if (name !== TODO_TOOL.name && name !== SUBAGENT_TOOL_NAME) {
      this.respondDynamicTool(rpcId, `unknown dynamic tool: ${name ?? ''}`, true);
      return;
    }
    const options = resolveToolOptions(turn.ctx, this.deps);
    if (!isServerToolOffered(name, options)) {
      this.respondDynamicTool(rpcId, `tool "${name}" is not available in this turn`, true);
      return;
    }
    if (turn.ctx.toolProfile !== undefined) {
      const verdict = profileAllows(name, args, turn.ctx.toolProfile, turn.ctx.cwd);
      if (!verdict.allowed) {
        this.respondDynamicTool(rpcId, verdict.reason, true);
        return;
      }
    }
    const decision =
      name === SUBAGENT_TOOL_NAME
        ? classifySubagentTool(turn.ctx.permissionMode, args)
        : classifyExtraTool(name as ExtraToolName, args, turn.ctx.permissionMode);
    if (decision === 'deny') {
      this.respondDynamicTool(
        rpcId,
        `tool "${name}" is refused in ${turn.ctx.permissionMode} mode`,
        true,
      );
      return;
    }
    if (decision === 'approve') {
      let approvalId = newId('apr');
      while (this.pendingApprovals.has(approvalId) || this.pendingToolCalls.has(approvalId)) {
        approvalId = newId('apr');
      }
      this.pendingToolCalls.set(approvalId, {
        rpcId,
        turnId: turn.turnId,
        name,
        args,
        ctx: turn.ctx,
      });
      turn.queue.push({
        type: 'approval.requested',
        turnId: turn.turnId,
        approvalId,
        toolCallId: readString(record?.callId) ?? approvalId,
        name,
        input: args,
      });
      return;
    }
    void this.runDynamicTool(rpcId, name, args, turn.ctx);
  }

  private runDynamicTool(
    rpcId: RpcId,
    name: string,
    args: Record<string, unknown>,
    ctx: TurnContext,
  ): Promise<void> {
    // The same rule the harness loops use: a result the tool marks retryable is tried
    // again with backoff, while a refusal or a validation error is answered at once.
    // The budget is per tool call, so two calls in one turn get ten attempts each.
    return executeWithRetry(
      name,
      () => executeTool(name, args, ctx, this.toolState, this.deps, this.deps.extraTool),
      { signal: ctx.signal },
    ).then(
      (result) => {
        this.respondDynamicTool(rpcId, result.output, result.isError);
      },
      (error: unknown) => {
        this.respondDynamicTool(
          rpcId,
          error instanceof Error ? error.message : 'dynamic tool failed',
          true,
        );
      },
    );
  }

  private respondDynamicTool(rpcId: RpcId, text: string, isError: boolean): void {
    if (isError) {
      this.client.respond(rpcId, { errorMessage: text, success: false });
      return;
    }
    this.client.respond(rpcId, {
      contentItems: [{ type: 'inputText', text }],
      success: true,
    });
  }

  private respondApproval(pending: PendingApproval, decision: ApprovalWireDecision): void {
    if (pending.method === CODEX_METHODS.legacyExecApproval || pending.method === CODEX_METHODS.legacyPatchApproval) {
      const legacyDecision =
        decision === 'accept'
          ? 'approved'
          : decision === 'acceptForSession'
            ? 'approved_for_session'
            : decision === 'cancel'
              ? 'abort'
              : { denied: { rejection: 'denied by user' } };
      this.client.respond(pending.rpcId, { decision: legacyDecision });
      return;
    }

    const wireDecision = pending.kind === 'humanCommand' && decision === 'acceptForSession' ? 'accept' : decision;
    this.client.respond(pending.rpcId, { decision: wireDecision });
  }

  private denyPendingApprovals(turnId: string): void {
    for (const [approvalId, pending] of this.pendingApprovals) {
      if (pending.turnId !== turnId) continue;
      this.pendingApprovals.delete(approvalId);
      this.respondApproval(pending, 'decline');
    }
    for (const [approvalId, tool] of this.pendingToolCalls) {
      if (tool.turnId !== turnId) continue;
      this.pendingToolCalls.delete(approvalId);
      this.respondDynamicTool(tool.rpcId, 'denied by user', true);
    }
  }

  private resolvePendingByRpcId(requestId: RpcId): void {
    for (const [approvalId, pending] of this.pendingApprovals) {
      if (pending.rpcId !== requestId) continue;
      this.pendingApprovals.delete(approvalId);
      return;
    }
  }

  private markClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closedResolve();

    const turn = this.activeTurn;
    if (turn !== null && !turn.state.finished) {
      turn.queue.push({ type: 'error', message: `codex: ${reason}`, retryable: false });
    }
  }

  private watchStderr(): void {
    const stderr = this.child.stderr;
    if (stderr === null) return;

    stderr.on('data', (chunk: Buffer | string) => {
      this.stderrBytes += typeof chunk === 'string' ? chunk.length : chunk.byteLength;
    });
    stderr.on('error', () => {
      // A broken stderr pipe must not take the adapter down.
    });
  }
}

/**
 * Create a Codex adapter backed by the installed `codex` executable. The
 * app-server child is spawned immediately and `initialize` is awaited, so a
 * broken install or a provider that cannot authenticate surfaces as
 * `AdapterUnavailableError` instead of a failing first turn.
 */
export async function createCodexAdapter(
  provider: ProviderConfig,
  deps: AdapterDeps,
  overrides: CodexAdapterOverrides = {},
): Promise<AdapterSession> {
  const configured = readString(provider.config.command);
  const command = configured ?? (await deps.resolveCommand('codex'));
  if (command === null) {
    throw new AdapterUnavailableError(
      provider.id,
      'Codex CLI not found. Install it with `npm install -g @openai/codex`, then run `codex login`.',
    );
  }

  const spawnChild = overrides.spawn ?? spawnCodex;
  const env = mergeEnv(deps.env);

  const child = spawnChild(command, ['app-server'], env);
  const adapter = new CodexAdapter(provider, deps, child, overrides.requestTimeoutMs);
  try {
    await adapter.handshake();
  } catch (error) {
    await adapter.dispose();
    const message = error instanceof Error ? error.message : 'unknown error';
    throw new AdapterUnavailableError(
      provider.id,
      `Codex app-server handshake failed: ${message.slice(0, 300)}`,
    );
  }

  if (overrides.skipLoginCheck !== true) {
    const decision = await authDecision(adapter, spawnChild, command, env);
    if (decision.state === 'blocked') {
      await adapter.dispose();
      throw new AdapterUnavailableError(provider.id, decision.message);
    }
  }
  return adapter;
}

/**
 * Decide whether the CLI can authenticate a turn. The app-server resolves
 * `model_provider` itself, so a provider with its own base URL and key is not
 * gated on a ChatGPT login. A CLI too old to answer `account/read` falls back
 * to the `codex login status` probe, and an unclassified probe blocks: the
 * handshake has already succeeded by the time this runs, so there is no later
 * step that could catch it.
 */
async function authDecision(
  adapter: CodexAdapter,
  spawnChild: CodexSpawn,
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<CodexAuthDecision> {
  const report = await adapter.readAuthReport();
  if (report !== null) return decideCodexAuth(report, env);

  const login = await probeLogin(spawnChild, command, env);
  switch (login) {
    case 'authenticated':
      return { state: 'ready' };
    case 'unauthenticated':
      return { state: 'blocked', message: 'Codex CLI is not logged in. Run `codex login`.' };
    default:
      return {
        state: 'blocked',
        message:
          'Codex CLI did not report its login state. Run `codex login status` to check it, ' +
          'then run `codex login` if it reports signed out.',
      };
  }
}

function mergeEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Fallback for a CLI that cannot answer `account/read`: probe
 * `codex login status`. Exit code 0 means authenticated; the verified
 * "Not logged in" stderr line means unauthenticated. Anything else (spawn
 * failure, timeout, unrecognized stderr) is unknown and blocks the gate.
 */
async function probeLogin(
  spawnChild: CodexSpawn,
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<'authenticated' | 'unauthenticated' | 'unknown'> {
  let child: CodexChild;
  try {
    child = spawnChild(command, ['login', 'status'], env);
  } catch {
    return 'unknown';
  }

  const resultPromise = new Promise<'authenticated' | 'unauthenticated' | 'unknown'>((resolve) => {
    let stderrText = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: 'authenticated' | 'unauthenticated' | 'unknown') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderrText.length >= STDERR_SNIFF_LIMIT) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrText += text.slice(0, STDERR_SNIFF_LIMIT - stderrText.length);
    });
    child.stderr?.on('error', () => {});
    child.onError(() => finish('unknown'));
    child.onExit((code) => {
      if (code === 0) {
        finish('authenticated');
        return;
      }
      finish(stderrText.includes('Not logged in') ? 'unauthenticated' : 'unknown');
    });

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
      finish('unknown');
    }, LOGIN_PROBE_TIMEOUT_MS);
    timer.unref?.();
  });

  return resultPromise;
}

function spawnCodex(command: string, args: string[], env: NodeJS.ProcessEnv): CodexChild {
  const isBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  const comspec = process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe';
  const child = isBatch
    ? spawn(comspec, ['/d', '/s', '/c', `""${command}" ${args.join(' ')}"`], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    : spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

  if (child.stdin === null || child.stdout === null) {
    child.kill();
    throw new Error('codex app-server did not expose stdio pipes');
  }

  return {
    pid: child.pid ?? null,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill(signal) {
      return child.kill(signal);
    },
    onExit(listener) {
      child.once('exit', listener);
    },
    onError(listener) {
      child.once('error', listener);
    },
  };
}
