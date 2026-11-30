import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  AdapterUnavailableError,
  type AdapterDeps,
  type AdapterEvent,
  type AdapterLogger,
  type AdapterSession,
  type ProviderConfig,
  type TurnContext,
} from '@tuffcode/contracts';
import { createCodexAdapter, type CodexChild, type CodexSpawn } from './adapter.js';

const provider: ProviderConfig = {
  id: 'prov_codex',
  kind: 'codex',
  label: 'Codex',
  config: {},
  secret: null,
};

const noopLogger: AdapterLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function makeDeps(
  resolved: string | null = 'C:/fake/codex.exe',
  env: Record<string, string | undefined> = {},
): AdapterDeps {
  return {
    logger: noopLogger,
    resolveCommand: async () => resolved,
    env,
  };
}

function makeToolDeps(
  options: {
    logger?: AdapterLogger;
    extraTool?: AdapterDeps['extraTool'];
    spawnSubagent?: AdapterDeps['spawnSubagent'];
  } = {},
): AdapterDeps {
  return {
    logger: options.logger ?? noopLogger,
    resolveCommand: async () => 'C:/fake/codex.exe',
    env: {},
    extraTool: options.extraTool ?? (async () => ({ output: 'todo: 1 pending', isError: false })),
    ...(options.spawnSubagent === undefined ? {} : { spawnSubagent: options.spawnSubagent }),
  };
}

const ALL_TOOL_OPTIONS = {
  subagent: true,
  extra: true,
  todo: true,
  skill: false,
  webFetch: false,
  webSearch: false,
  browser: false,
  mcp: false,
} as const;

function makeContext(turnId = 'turn-1', overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    turnId,
    cwd: 'C:/work/demo',
    systemPrompt: 'You are Tuffcode.',
    permissionMode: 'ask',
    model: 'gpt-5-codex',
    brainSlice: 'rules: be brief',
    attachments: [{ path: 'C:/work/demo/notes.md', kind: 'file' }],
    vision: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

interface FakeChild {
  child: CodexChild;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  writes: Record<string, unknown>[];
  kill: ReturnType<typeof vi.fn>;
  exit(code?: number): void;
  fail(error: Error): void;
}

function createFakeChild(): FakeChild {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const writes: Record<string, unknown>[] = [];

  let buffer = '';
  stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      writes.push(JSON.parse(line) as Record<string, unknown>);
      index = buffer.indexOf('\n');
    }
  });

  let exitListener: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  let errorListener: ((error: Error) => void) | null = null;
  const kill = vi.fn(() => true);

  const child: CodexChild = {
    pid: 4242,
    stdin,
    stdout,
    stderr,
    kill,
    onExit(listener) {
      exitListener = listener;
    },
    onError(listener) {
      errorListener = listener;
    },
  };

  return {
    child,
    stdin,
    stdout,
    stderr,
    writes,
    kill,
    exit(code = 0) {
      exitListener?.(code, null);
    },
    fail(error) {
      errorListener?.(error);
    },
  };
}

function frame(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor<T>(probe: () => T | undefined, label = 'condition'): Promise<T> {
  for (let attempt = 0; attempt < 5_000; attempt += 1) {
    const value = probe();
    if (value !== undefined) return value;
    await flush();
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * Like `waitFor`, but yields to the timer queue. The retry backoff is a real timeout,
 * and a microtask-only loop would starve it.
 */
async function waitForTimer<T>(probe: () => T | undefined, label = 'condition'): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = probe();
    if (value !== undefined) return value;
    // The package targets ES2023, which has no Promise.withResolvers.
    let resolve!: () => void;
    const tick = new Promise<void>((done) => {
      resolve = done;
    });
    setTimeout(resolve, 10);
    await tick;
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function openSession(
  deps: AdapterDeps = makeDeps(),
): Promise<{ fake: FakeChild; session: AdapterSession }> {
  const fake = createFakeChild();
  const sessionPromise = createCodexAdapter(provider, deps, {
    spawn: () => fake.child,
    skipLoginCheck: true,
  });

  const init = await waitFor(() => fake.writes.find((entry) => entry.method === 'initialize'));
  fake.stdout.write(
    frame({
      id: init.id,
      result: {
        userAgent: 'codex/0.0.0',
        codexHome: 'C:/codex',
        platformFamily: 'windows',
        platformOs: 'windows',
      },
    }),
  );

  const session = await sessionPromise;
  return { fake, session };
}

/** Answer `initialize` on a fake app-server. */
async function handshake(fake: FakeChild): Promise<void> {
  const init = await waitFor(() => fake.writes.find((entry) => entry.method === 'initialize'));
  fake.stdout.write(
    frame({
      id: init.id,
      result: {
        userAgent: 'codex/0.0.0',
        codexHome: 'C:/codex',
        platformFamily: 'windows',
        platformOs: 'windows',
      },
    }),
  );
}

/** Answer `account/read` with the auth facts the running CLI would report. */
async function answerAccount(fake: FakeChild, result: Record<string, unknown>): Promise<void> {
  const request = await waitFor(() => fake.writes.find((entry) => entry.method === 'account/read'));
  fake.stdout.write(frame({ id: request.id, result }));
}

/** Answer `account/read` as a CLI that predates the method. */
async function answerAccountUnsupported(fake: FakeChild): Promise<void> {
  const request = await waitFor(() => fake.writes.find((entry) => entry.method === 'account/read'));
  fake.stdout.write(frame({ id: request.id, error: { code: -32601, message: 'method not found' } }));
}

/** Answer `modelProvider/list` with one active provider and its auth mode. */
async function answerProviders(fake: FakeChild, provider: Record<string, unknown>): Promise<void> {
  const request = await waitFor(() =>
    fake.writes.find((entry) => entry.method === 'modelProvider/list'),
  );
  fake.stdout.write(
    frame({
      id: request.id,
      result: { defaultProviderId: provider['id'], data: [provider] },
    }),
  );
}

/**
 * Async generators only advance when pulled, so the driver keeps one
 * outstanding `next()` while the test answers requests and emits frames.
 */
class TurnDriver {
  private pending: Promise<IteratorResult<AdapterEvent>>;

  constructor(private readonly iterator: AsyncIterator<AdapterEvent>) {
    this.pending = iterator.next();
  }

  async next(): Promise<AdapterEvent> {
    const result = await this.pending;
    this.pending = this.iterator.next();
    if (result.done === true) throw new Error('generator finished before turn.finished');
    return result.value;
  }

  async drain(): Promise<AdapterEvent[]> {
    const events: AdapterEvent[] = [];
    while (true) {
      const event = await this.next();
      events.push(event);
      if (event.type === 'turn.finished') return events;
    }
  }

  async isDone(): Promise<boolean> {
    return (await this.pending).done === true;
  }
}

function turnStartFrames(fake: FakeChild, count: number): Record<string, unknown> | undefined {
  const frames = fake.writes.filter((entry) => entry.method === 'turn/start');
  return frames.length >= count ? frames[count - 1] : undefined;
}

describe('createCodexAdapter', () => {
  it('spawns app-server and performs the initialize handshake', async () => {
    const { fake, session } = await openSession();

    expect(fake.writes[0]).toEqual({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'tuffcode', title: 'Tuffcode', version: '0.0.0' },
        capabilities: { experimentalApi: true },
      },
    });
    expect(fake.writes[1]).toEqual({ method: 'initialized' });
    expect(session.id).toMatch(/^sess_/);
    expect(session.providerId).toBe('prov_codex');
    expect(session.capabilities).toEqual({ tools: true, approvals: true, resume: true, models: true });

    await session.dispose();
  });

  it('throws AdapterUnavailableError when the CLI cannot be resolved', async () => {
    const spawn = vi.fn();
    const error = await createCodexAdapter(provider, makeDeps(null), { spawn }).catch((reason) => reason);

    expect(error).toBeInstanceOf(AdapterUnavailableError);
    expect((error as AdapterUnavailableError).providerId).toBe('prov_codex');
    expect((error as AdapterUnavailableError).hint).toContain('Codex CLI not found');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('runs a custom model provider that supplies its own key without a ChatGPT login', async () => {
    const appFake = createFakeChild();
    const loginFake = createFakeChild();
    const spawn = vi.fn<CodexSpawn>((_command, args) =>
      args[0] === 'login' ? loginFake.child : appFake.child,
    );
    const sessionPromise = createCodexAdapter(
      provider,
      makeDeps('C:/fake/codex.exe', { NVIDIA_PROXY_KEY: 'dummy' }),
      { spawn },
    );

    await handshake(appFake);
    await answerAccount(appFake, { account: null, userId: null, requiresOpenaiAuth: false });
    await answerProviders(appFake, {
      id: 'nvidia',
      name: 'Local proxy',
      baseUrl: 'http://127.0.0.1:8899/v1',
      settings: {
        type: 'customGateway',
        auth: { mode: 'environmentVariable', envKey: 'NVIDIA_PROXY_KEY' },
      },
    });

    const session = await sessionPromise;
    expect(session.providerId).toBe('prov_codex');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[1]).toEqual(['app-server']);
    await session.dispose();
  });

  it('refuses a default OpenAI provider with no login and names the remedy', async () => {
    const appFake = createFakeChild();
    const spawn = vi.fn<CodexSpawn>(() => appFake.child);
    const sessionPromise = createCodexAdapter(provider, makeDeps(), { spawn });
    const settled = sessionPromise.catch((reason) => reason);

    await handshake(appFake);
    await answerAccount(appFake, { account: null, userId: null, requiresOpenaiAuth: true });

    const error = await settled;
    expect(error).toBeInstanceOf(AdapterUnavailableError);
    expect((error as AdapterUnavailableError).hint).toContain('codex login');
    expect(appFake.kill).toHaveBeenCalledTimes(1);
  });

  it('refuses a custom provider whose key variable is missing and names it', async () => {
    const appFake = createFakeChild();
    const spawn = vi.fn<CodexSpawn>(() => appFake.child);
    const sessionPromise = createCodexAdapter(provider, makeDeps(), { spawn });
    const settled = sessionPromise.catch((reason) => reason);

    await handshake(appFake);
    await answerAccount(appFake, { account: null, userId: null, requiresOpenaiAuth: false });
    await answerProviders(appFake, {
      id: 'nvidia',
      settings: {
        type: 'customGateway',
        auth: { mode: 'environmentVariable', envKey: 'MISSING_PROXY_KEY' },
      },
    });

    const error = await settled;
    expect(error).toBeInstanceOf(AdapterUnavailableError);
    const hint = (error as AdapterUnavailableError).hint;
    expect(hint).toContain('MISSING_PROXY_KEY');
    expect(hint).toContain('nvidia');
    expect(appFake.kill).toHaveBeenCalledTimes(1);
  });

  it('refuses a custom provider whose env_key is empty', async () => {
    const appFake = createFakeChild();
    const spawn = vi.fn<CodexSpawn>(() => appFake.child);
    const sessionPromise = createCodexAdapter(provider, makeDeps(), { spawn });
    const settled = sessionPromise.catch((reason) => reason);

    await handshake(appFake);
    await answerAccount(appFake, { account: null, userId: null, requiresOpenaiAuth: false });
    await answerProviders(appFake, {
      id: 'nvidia',
      settings: {
        type: 'customGateway',
        auth: { mode: 'environmentVariable', envKey: '' },
      },
    });

    const error = await settled;
    expect(error).toBeInstanceOf(AdapterUnavailableError);
    const hint = (error as AdapterUnavailableError).hint;
    expect(hint).toContain('names no variable');
    expect(hint).toContain('nvidia');
    expect(appFake.kill).toHaveBeenCalledTimes(1);
  });

  it('falls back to codex login status when the CLI cannot answer account/read', async () => {
    const appFake = createFakeChild();
    const loginFake = createFakeChild();
    const spawn = vi.fn<CodexSpawn>((_command, args) =>
      args[0] === 'login' ? loginFake.child : appFake.child,
    );
    const sessionPromise = createCodexAdapter(provider, makeDeps(), { spawn });
    const settled = sessionPromise.catch((reason) => reason);

    await handshake(appFake);
    await answerAccountUnsupported(appFake);
    await waitFor(() => spawn.mock.calls.find((call) => call[1][0] === 'login'));

    loginFake.stderr.write('Not logged in\n');
    await flush();
    loginFake.exit(1);

    const error = await settled;
    expect(error).toBeInstanceOf(AdapterUnavailableError);
    expect((error as AdapterUnavailableError).hint).toContain('codex login');
  });

  it('refuses when the login fallback cannot classify the CLI', async () => {
    const appFake = createFakeChild();
    const loginFake = createFakeChild();
    const spawn = vi.fn<CodexSpawn>((_command, args) =>
      args[0] === 'login' ? loginFake.child : appFake.child,
    );
    const sessionPromise = createCodexAdapter(provider, makeDeps(), { spawn });
    const settled = sessionPromise.catch((reason) => reason);

    await handshake(appFake);
    await answerAccountUnsupported(appFake);
    await waitFor(() => spawn.mock.calls.find((call) => call[1][0] === 'login'));

    loginFake.stderr.write('login status unavailable\n');
    await flush();
    loginFake.exit(2);

    const error = await settled;
    expect(error).toBeInstanceOf(AdapterUnavailableError);
    expect((error as AdapterUnavailableError).hint).toContain('codex login status');
    expect(appFake.kill).toHaveBeenCalledTimes(1);
  });

  it('keeps a logged in CLI running when the account probe is unavailable', async () => {
    const appFake = createFakeChild();
    const loginFake = createFakeChild();
    const spawn = vi.fn<CodexSpawn>((_command, args) =>
      args[0] === 'login' ? loginFake.child : appFake.child,
    );
    const sessionPromise = createCodexAdapter(provider, makeDeps(), { spawn });

    await handshake(appFake);
    await answerAccountUnsupported(appFake);
    await waitFor(() => spawn.mock.calls.find((call) => call[1][0] === 'login'));

    loginFake.exit(0);

    const session = await sessionPromise;
    expect(session.providerId).toBe('prov_codex');
    await session.dispose();
  });

  it('surfaces a handshake failure as provider-unavailable and kills the child', async () => {
    const fake = createFakeChild();
    const sessionPromise = createCodexAdapter(provider, makeDeps(), {
      spawn: () => fake.child,
      skipLoginCheck: true,
    });

    const init = await waitFor(() => fake.writes.find((entry) => entry.method === 'initialize'));
    fake.stdout.write(frame({ id: init.id, error: { code: -32600, message: 'unknown method' } }));

    const error = await sessionPromise.catch((reason) => reason);
    expect(error).toBeInstanceOf(AdapterUnavailableError);
    expect((error as AdapterUnavailableError).hint).toContain('handshake failed');
    expect(fake.kill).toHaveBeenCalledTimes(1);
  });
});

describe('send', () => {
  it('creates the thread once and streams a full turn', async () => {
    const { fake, session } = await openSession();
    const turn = new TurnDriver(session.send('hi', makeContext())[Symbol.asyncIterator]());

    expect(await turn.next()).toMatchObject({
      type: 'session.started',
      sessionId: session.id,
      model: 'gpt-5-codex',
      capabilities: { tools: true, approvals: true, resume: true },
    });
    expect(await turn.next()).toEqual({ type: 'turn.started', turnId: 'turn-1' });

    const threadFrame = await waitFor(() => fake.writes.find((entry) => entry.method === 'thread/start'));
    expect(threadFrame.params).toMatchObject({
      cwd: 'C:/work/demo',
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      baseInstructions: 'You are Tuffcode.',
      developerInstructions: 'rules: be brief',
      model: 'gpt-5-codex',
    });
    fake.stdout.write(frame({ id: threadFrame.id, result: { thread: { id: 'th_1' } } }));

    const turnFrame = await waitFor(() => turnStartFrames(fake, 1));
    expect(turnFrame.params).toMatchObject({
      threadId: 'th_1',
      cwd: 'C:/work/demo',
      model: 'gpt-5-codex',
      approvalPolicy: 'on-request',
    });
    expect((turnFrame.params as Record<string, unknown>).input).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'mention', name: 'notes.md', path: 'C:/work/demo/notes.md' },
    ]);
    fake.stdout.write(frame({ id: turnFrame.id, result: { turn: { id: 'codex-turn-1' } } }));

    fake.stdout.write(
      frame({
        method: 'item/started',
        params: {
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          item: { type: 'commandExecution', id: 'call_1', command: 'npm test', cwd: 'C:/work/demo' },
        },
      }) +
        frame({
          method: 'item/commandExecution/outputDelta',
          params: { threadId: 'th_1', turnId: 'codex-turn-1', itemId: 'call_1', delta: 'ok\n' },
        }) +
        frame({
          method: 'item/completed',
          params: {
            threadId: 'th_1',
            turnId: 'codex-turn-1',
            item: {
              type: 'commandExecution',
              id: 'call_1',
              status: 'completed',
              aggregatedOutput: 'ok\n',
              exitCode: 0,
            },
          },
        }) +
        frame({
          method: 'item/agentMessage/delta',
          params: { threadId: 'th_1', turnId: 'codex-turn-1', itemId: 'msg_1', delta: 'done' },
        }) +
        frame({
          method: 'turn/completed',
          params: { threadId: 'th_1', turn: { id: 'codex-turn-1', status: 'completed', error: null } },
        }),
    );

    const events = await turn.drain();
    expect(events.map((event) => event.type)).toEqual([
      'tool.started',
      'tool.delta',
      'tool.finished',
      'text.delta',
      'turn.finished',
    ]);
    expect(events[0]).toMatchObject({ name: 'command', toolCallId: 'call_1' });
    expect(events[3]).toEqual({ type: 'text.delta', turnId: 'turn-1', text: 'done' });
    expect(events[4]).toEqual({ type: 'turn.finished', turnId: 'turn-1', reason: 'complete' });

    const second = new TurnDriver(session.send('again', makeContext('turn-2'))[Symbol.asyncIterator]());
    expect(await second.next()).toEqual({ type: 'turn.started', turnId: 'turn-2' });
    expect(fake.writes.filter((entry) => entry.method === 'thread/start')).toHaveLength(1);

    const secondTurn = await waitFor(() => turnStartFrames(fake, 2));
    fake.stdout.write(frame({ id: secondTurn.id, result: { turn: { id: 'codex-turn-2' } } }));
    fake.stdout.write(
      frame({
        method: 'turn/completed',
        params: { threadId: 'th_1', turn: { id: 'codex-turn-2', status: 'completed', error: null } },
      }),
    );

    expect(await second.drain()).toEqual([
      { type: 'turn.finished', turnId: 'turn-2', reason: 'complete' },
    ]);

    await session.dispose();
  });

  it('round-trips an approval request through approve()', async () => {
    const { fake, session } = await openSession();
    const turn = new TurnDriver(session.send('run it', makeContext())[Symbol.asyncIterator]());

    await turn.next();
    await turn.next();

    const threadFrame = await waitFor(() => fake.writes.find((entry) => entry.method === 'thread/start'));
    fake.stdout.write(frame({ id: threadFrame.id, result: { thread: { id: 'th_1' } } }));

    const turnFrame = await waitFor(() => turnStartFrames(fake, 1));
    fake.stdout.write(frame({ id: turnFrame.id, result: { turn: { id: 'codex-turn-1' } } }));

    fake.stdout.write(
      frame({
        id: 900,
        method: 'item/commandExecution/requestApproval',
        params: {
          kind: 'command',
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          itemId: 'call_9',
          approvalId: 'ap_9',
          command: 'rm -rf build',
          cwd: 'C:/work/demo',
        },
      }),
    );

    const approval = await turn.next();
    expect(approval).toMatchObject({
      type: 'approval.requested',
      turnId: 'turn-1',
      approvalId: 'ap_9',
      toolCallId: 'call_9',
      name: 'command',
    });

    session.approve('missing', 'allow');
    expect(fake.writes.some((entry) => entry.id === 900)).toBe(false);

    session.approve('ap_9', 'allow');
    const response = await waitFor(() => fake.writes.find((entry) => entry.id === 900));
    expect(response).toEqual({ id: 900, result: { decision: 'accept' } });

    fake.stdout.write(
      frame({
        method: 'turn/completed',
        params: { threadId: 'th_1', turn: { id: 'codex-turn-1', status: 'completed', error: null } },
      }),
    );

    expect(await turn.drain()).toEqual([
      { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' },
    ]);

    await session.dispose();
  });

  it('interrupts the vendor turn and ends the stream', async () => {
    const { fake, session } = await openSession();
    const turn = new TurnDriver(session.send('long job', makeContext())[Symbol.asyncIterator]());

    await turn.next();
    await turn.next();

    const threadFrame = await waitFor(() => fake.writes.find((entry) => entry.method === 'thread/start'));
    fake.stdout.write(frame({ id: threadFrame.id, result: { thread: { id: 'th_1' } } }));

    const turnFrame = await waitFor(() => turnStartFrames(fake, 1));
    fake.stdout.write(frame({ id: turnFrame.id, result: { turn: { id: 'codex-turn-1' } } }));

    await session.interrupt();

    const interruptFrame = await waitFor(() => fake.writes.find((entry) => entry.method === 'turn/interrupt'));
    expect(interruptFrame.params).toEqual({ threadId: 'th_1', turnId: 'codex-turn-1' });
    expect(await turn.next()).toEqual({
      type: 'turn.finished',
      turnId: 'turn-1',
      reason: 'interrupted',
    });
    expect(await turn.isDone()).toBe(true);

    await session.dispose();
  });

  it('does not start a vendor turn when interrupted during thread creation', async () => {
    const { fake, session } = await openSession();
    const turn = new TurnDriver(session.send('long job', makeContext())[Symbol.asyncIterator]());

    await turn.next();
    await turn.next();

    const threadFrame = await waitFor(() => fake.writes.find((entry) => entry.method === 'thread/start'));
    await session.interrupt();
    fake.stdout.write(frame({ id: threadFrame.id, result: { thread: { id: 'th_1' } } }));

    expect(await turn.next()).toEqual({
      type: 'turn.finished',
      turnId: 'turn-1',
      reason: 'interrupted',
    });
    expect(fake.writes.some((entry) => entry.method === 'turn/start')).toBe(false);
    expect(fake.writes.some((entry) => entry.method === 'turn/interrupt')).toBe(false);

    await session.dispose();
  });

  it('ends the turn with an error when the child exits', async () => {
    const { fake, session } = await openSession();
    const turn = new TurnDriver(session.send('hi', makeContext())[Symbol.asyncIterator]());

    await turn.next();
    await turn.next();

    const threadFrame = await waitFor(() => fake.writes.find((entry) => entry.method === 'thread/start'));
    fake.stdout.write(frame({ id: threadFrame.id, result: { thread: { id: 'th_1' } } }));

    const turnFrame = await waitFor(() => turnStartFrames(fake, 1));
    fake.stdout.write(frame({ id: turnFrame.id, result: { turn: { id: 'codex-turn-1' } } }));

    fake.exit(1);

    const events = await turn.drain();
    expect(events[0]).toMatchObject({ type: 'error', retryable: false });
    expect(events[1]).toEqual({ type: 'turn.finished', turnId: 'turn-1', reason: 'error' });

    await session.dispose();
  });
});

describe('dispose', () => {
  it('kills the child once and refuses further turns', async () => {
    const { fake, session } = await openSession();

    await session.dispose();
    expect(fake.kill).toHaveBeenCalledTimes(1);

    await session.dispose();
    expect(fake.kill).toHaveBeenCalledTimes(1);

    const next = session.send('x', makeContext())[Symbol.asyncIterator]().next();
    await expect(next).rejects.toThrow('codex adapter disposed');
  });
});

describe('dynamic tools', () => {
  async function startTurn(
    fake: FakeChild,
    session: AdapterSession,
    ctx: TurnContext,
  ): Promise<{ turn: TurnDriver; threadFrame: Record<string, unknown> }> {
    const turn = new TurnDriver(session.send('hi', ctx)[Symbol.asyncIterator]());
    await turn.next();
    await turn.next();
    const threadFrame = await waitFor(() => fake.writes.find((entry) => entry.method === 'thread/start'));
    return { turn, threadFrame };
  }

  async function answerThreadAndTurn(
    fake: FakeChild,
    threadFrame: Record<string, unknown>,
  ): Promise<void> {
    fake.stdout.write(frame({ id: threadFrame.id, result: { thread: { id: 'th_1' } } }));
    const turnFrame = await waitFor(() => turnStartFrames(fake, 1));
    fake.stdout.write(frame({ id: turnFrame.id, result: { turn: { id: 'codex-turn-1' } } }));
  }

  async function finishTurn(fake: FakeChild, turn: TurnDriver): Promise<void> {
    fake.stdout.write(
      frame({
        method: 'turn/completed',
        params: { threadId: 'th_1', turn: { id: 'codex-turn-1', status: 'completed', error: null } },
      }),
    );
    await turn.drain();
  }

  it('offers todo and subagent as dynamic tools when the turn allows them', async () => {
    const { fake, session } = await openSession(
      makeToolDeps({ spawnSubagent: vi.fn(async () => ({ childId: 'sub_1', status: 'running' })) }),
    );
    const ctx = makeContext('turn-1', { toolOptions: ALL_TOOL_OPTIONS });
    const { turn, threadFrame } = await startTurn(fake, session, ctx);

    const specs = (threadFrame.params as Record<string, unknown>)['dynamicTools'] as Array<
      Record<string, unknown>
    >;
    expect(specs.map((spec) => spec['name'])).toEqual(['todo', 'subagent']);
    expect(specs[0]).toMatchObject({ type: 'function', name: 'todo', inputSchema: { type: 'object' } });
    expect(specs[1]).toMatchObject({ type: 'function', name: 'subagent' });

    await answerThreadAndTurn(fake, threadFrame);
    await finishTurn(fake, turn);
    await session.dispose();
  });

  it('omits dynamic tools when the turn offers neither', async () => {
    const { fake, session } = await openSession();
    const { turn, threadFrame } = await startTurn(fake, session, makeContext());

    expect(threadFrame.params).not.toHaveProperty('dynamicTools');

    await answerThreadAndTurn(fake, threadFrame);
    await finishTurn(fake, turn);
    await session.dispose();
  });

  it('falls back to prompt-only when the app-server rejects dynamic tools', async () => {
    const warnings: string[] = [];
    const logger: AdapterLogger = {
      ...noopLogger,
      warn: (message) => {
        warnings.push(message);
      },
    };
    const { fake, session } = await openSession(
      makeToolDeps({
        logger,
        spawnSubagent: vi.fn(async () => ({ childId: 'sub_1', status: 'running' })),
      }),
    );
    const ctx = makeContext('turn-1', { toolOptions: ALL_TOOL_OPTIONS });
    const { turn, threadFrame } = await startTurn(fake, session, ctx);
    expect((threadFrame.params as Record<string, unknown>)['dynamicTools']).toBeDefined();

    fake.stdout.write(
      frame({ id: threadFrame.id, error: { code: -32602, message: 'unknown field `dynamicTools`' } }),
    );
    const retry = await waitFor(() => fake.writes.filter((entry) => entry.method === 'thread/start')[1]);
    expect(retry.params).not.toHaveProperty('dynamicTools');
    expect(warnings.filter((message) => message.includes('dynamic tools'))).toHaveLength(1);

    fake.stdout.write(frame({ id: retry.id, result: { thread: { id: 'th_1' } } }));
    const turnFrame = await waitFor(() => turnStartFrames(fake, 1));
    fake.stdout.write(frame({ id: turnFrame.id, result: { turn: { id: 'codex-turn-1' } } }));
    await finishTurn(fake, turn);
    await session.dispose();
  });

  it('answers item/tool/call with content items and maps the row', async () => {
    const extraTool = vi.fn(async () => ({ output: 'todo: 1 pending', isError: false }));
    const { fake, session } = await openSession(makeToolDeps({ extraTool }));
    const ctx = makeContext('turn-1', { toolOptions: ALL_TOOL_OPTIONS });
    const { turn, threadFrame } = await startTurn(fake, session, ctx);
    await answerThreadAndTurn(fake, threadFrame);

    fake.stdout.write(
      frame({
        id: 900,
        method: 'item/tool/call',
        params: {
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          callId: 'call_9',
          tool: 'todo',
          arguments: { op: 'view' },
        },
      }),
    );
    const response = await waitFor(() => fake.writes.find((entry) => entry.id === 900));
    expect(response.result).toEqual({
      contentItems: [{ type: 'inputText', text: 'todo: 1 pending' }],
      success: true,
    });
    expect(extraTool).toHaveBeenCalledWith('todo', { op: 'view' }, { cwd: 'C:/work/demo' });

    fake.stdout.write(
      frame({
        method: 'item/completed',
        params: {
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          item: {
            type: 'dynamicToolCall',
            id: 'call_9',
            tool: 'todo',
            arguments: { op: 'view' },
            contentItems: [{ type: 'inputText', text: 'todo: 1 pending' }],
            success: true,
            status: 'completed',
          },
        },
      }),
    );
    expect(await turn.next()).toMatchObject({
      type: 'tool.finished',
      toolCallId: 'call_9',
      output: expect.stringContaining('todo: 1 pending'),
      isError: false,
    });

    await finishTurn(fake, turn);
    await session.dispose();
  });

  it('retries a transient subagent spawn twice, then answers the success', async () => {
    let attempts = 0;
    const spawnSubagent = vi.fn(async () => {
      attempts += 1;
      if (attempts <= 2) throw new Error('worktree creation failed');
      return { childId: 'sub_1', status: 'running' as const };
    });
    const { fake, session } = await openSession(makeToolDeps({ spawnSubagent }));
    const ctx = makeContext('turn-1', {
      permissionMode: 'full-auto',
      toolOptions: ALL_TOOL_OPTIONS,
    });
    const { turn, threadFrame } = await startTurn(fake, session, ctx);
    await answerThreadAndTurn(fake, threadFrame);

    fake.stdout.write(
      frame({
        id: 903,
        method: 'item/tool/call',
        params: {
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          callId: 'call_12',
          tool: 'subagent',
          arguments: { action: 'spawn', type: 'explorer', task: 'map the repo' },
        },
      }),
    );
    const response = await waitForTimer(() => fake.writes.find((entry) => entry.id === 903));

    expect(response.result).toMatchObject({
      contentItems: [{ type: 'inputText', text: expect.stringContaining('subagent sub_1') }],
      success: true,
    });
    expect(spawnSubagent).toHaveBeenCalledTimes(3);
    expect(attempts).toBe(3);

    await finishTurn(fake, turn);
    await session.dispose();
  });

  it('answers a refused subagent spawn after one attempt', async () => {
    const spawnSubagent = vi.fn(async () => {
      const error = new Error('subagents cannot spawn their own subagents');
      Object.assign(error, { code: 'permission-denied' });
      throw error;
    });
    const { fake, session } = await openSession(makeToolDeps({ spawnSubagent }));
    const ctx = makeContext('turn-1', {
      permissionMode: 'full-auto',
      toolOptions: ALL_TOOL_OPTIONS,
    });
    const { turn, threadFrame } = await startTurn(fake, session, ctx);
    await answerThreadAndTurn(fake, threadFrame);

    fake.stdout.write(
      frame({
        id: 904,
        method: 'item/tool/call',
        params: {
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          callId: 'call_13',
          tool: 'subagent',
          arguments: { action: 'spawn', type: 'explorer', task: 'map the repo' },
        },
      }),
    );
    const response = await waitFor(() => fake.writes.find((entry) => entry.id === 904));

    expect(response.result).toEqual({
      errorMessage: 'subagents cannot spawn their own subagents',
      success: false,
    });
    expect(spawnSubagent).toHaveBeenCalledTimes(1);

    await finishTurn(fake, turn);
    await session.dispose();
  });

  it('stops retrying a dynamic tool when the turn is aborted', async () => {
    const controller = new AbortController();
    let attempts = 0;
    const spawnSubagent = vi.fn(async () => {
      attempts += 1;
      controller.abort();
      throw new Error('worktree creation failed');
    });
    const { fake, session } = await openSession(makeToolDeps({ spawnSubagent }));
    const ctx = makeContext('turn-1', {
      permissionMode: 'full-auto',
      toolOptions: ALL_TOOL_OPTIONS,
      signal: controller.signal,
    });
    const { turn, threadFrame } = await startTurn(fake, session, ctx);
    await answerThreadAndTurn(fake, threadFrame);

    fake.stdout.write(
      frame({
        id: 905,
        method: 'item/tool/call',
        params: {
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          callId: 'call_14',
          tool: 'subagent',
          arguments: { action: 'spawn', type: 'explorer', task: 'map the repo' },
        },
      }),
    );
    const response = await waitFor(() => fake.writes.find((entry) => entry.id === 905));

    expect(response.result).toEqual({
      errorMessage: 'worktree creation failed',
      success: false,
    });
    expect(spawnSubagent).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(1);

    await finishTurn(fake, turn);
    await session.dispose();
  });

  it('refuses a subagent spawn in a read-only turn', async () => {
    const spawnSubagent = vi.fn(async () => ({ childId: 'sub_1', status: 'running' }));
    const { fake, session } = await openSession(makeToolDeps({ spawnSubagent }));
    const ctx = makeContext('turn-1', {
      permissionMode: 'read-only',
      toolOptions: ALL_TOOL_OPTIONS,
    });
    const { turn, threadFrame } = await startTurn(fake, session, ctx);
    await answerThreadAndTurn(fake, threadFrame);

    fake.stdout.write(
      frame({
        id: 901,
        method: 'item/tool/call',
        params: {
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          callId: 'call_10',
          tool: 'subagent',
          arguments: { action: 'spawn', type: 'explorer', task: 'map the repo' },
        },
      }),
    );
    const response = await waitFor(() => fake.writes.find((entry) => entry.id === 901));
    expect(response.result).toEqual({
      errorMessage: 'tool "subagent" is refused in read-only mode',
      success: false,
    });
    expect(spawnSubagent).not.toHaveBeenCalled();

    await finishTurn(fake, turn);
    await session.dispose();
  });

  it('asks before a subagent spawn and runs it on approval', async () => {
    const spawnSubagent = vi.fn(async () => ({ childId: 'sub_7', status: 'running' }));
    const { fake, session } = await openSession(makeToolDeps({ spawnSubagent }));
    const ctx = makeContext('turn-1', { toolOptions: ALL_TOOL_OPTIONS });
    const { turn, threadFrame } = await startTurn(fake, session, ctx);
    await answerThreadAndTurn(fake, threadFrame);

    fake.stdout.write(
      frame({
        id: 902,
        method: 'item/tool/call',
        params: {
          threadId: 'th_1',
          turnId: 'codex-turn-1',
          callId: 'call_11',
          tool: 'subagent',
          arguments: { action: 'spawn', type: 'explorer', task: 'map the repo' },
        },
      }),
    );
    const approval = await turn.next();
    expect(approval).toMatchObject({ type: 'approval.requested', name: 'subagent' });
    if (approval.type !== 'approval.requested') throw new Error('expected an approval');

    session.approve(approval.approvalId, 'allow');
    const response = await waitFor(() => fake.writes.find((entry) => entry.id === 902));
    expect(spawnSubagent).toHaveBeenCalledTimes(1);
    expect(response.result).toMatchObject({ success: true });

    await finishTurn(fake, turn);
    await session.dispose();
  });
});
