import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdapterDeps, AdapterEvent, AdapterLogger, TurnContext } from '@tuffcode/contracts';
import type {
  AnthropicContentBlock,
  AnthropicMessage,
  AnthropicRequestBody,
  AnthropicToolResultBlock,
  MessagesStreamer,
} from './client.js';
import { runTurn } from './loop.js';
import { createToolSessionState } from '../openai/tools.js';

const h = vi.hoisted(() => ({
  // A real 1x1 PNG, so the base64 path is the same one a screenshot takes.
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
}));

vi.mock('../openai/tools.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../openai/tools.js')>();
  return {
    ...actual,
    executeTool: async () => ({
      output: 'captured the page',
      isError: false,
      images: [{ name: 'page.png', mediaType: 'image/png', data: h.png }],
    }),
  };
});

const LF = String.fromCharCode(10);
const encoder = new TextEncoder();
const logger: AdapterLogger = { debug() {}, info() {}, warn() {}, error() {} };
const deps: AdapterDeps = { logger, resolveCommand: async () => null, env: {} };

let root: string;

function context(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    turnId: 'turn_1',
    cwd: root,
    systemPrompt: 'You are Tuffcode.',
    permissionMode: 'full-auto',
    model: 'claude-test',
    brainSlice: '',
    attachments: [],
    vision: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

interface FixtureEvent {
  event: string;
  data: unknown;
}

function fixture(name: string): FixtureEvent[] {
  const url = new URL('../fixtures/anthropic/' + name + '.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as FixtureEvent[];
}

function streamOf(events: FixtureEvent[]): ReadableStream<Uint8Array> {
  const text = events
    .map((entry) => 'event: ' + entry.event + LF + 'data: ' + JSON.stringify(entry.data) + LF + LF)
    .join('');
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

class FakeClient implements MessagesStreamer {
  readonly requests: AnthropicRequestBody[] = [];
  private index = 0;

  constructor(private readonly streams: ReadableStream<Uint8Array>[]) {}

  async stream(request: AnthropicRequestBody): Promise<ReadableStream<Uint8Array>> {
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    const next = this.streams[this.index];
    this.index += 1;
    if (next === undefined) throw new Error('unexpected request');
    return next;
  }
}

async function collect(iterable: AsyncIterable<AdapterEvent>): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

function toolResultMessage(requests: readonly AnthropicRequestBody[]): AnthropicMessage {
  const messages = requests[1]?.messages ?? [];
  const last = messages.at(-1);
  if (last === undefined) throw new Error('no tool result message');
  return last;
}

describe('anthropic tool result images', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tuffcode-anthropic-images-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('puts the image inside the tool_result block of the same user message', async () => {
    const client = new FakeClient([
      streamOf(fixture('tool-use-stream')),
      streamOf(fixture('text-stream')),
    ]);
    const messages: AnthropicMessage[] = [{ role: 'user', content: 'take a screenshot' }];
    const events = await collect(
      runTurn({
        ctx: context({ vision: true }),
        client,
        messages,
        state: createToolSessionState(),
        deps,
        signal: new AbortController().signal,
        maxTokens: 256,
        requestApproval: async () => 'allow',
      }),
    );

    const last = toolResultMessage(client.requests);
    expect(last.role).toBe('user');
    const blocks = last.content as AnthropicContentBlock[];
    expect(blocks).toHaveLength(1);
    const result = blocks[0] as AnthropicToolResultBlock;
    expect(result.type).toBe('tool_result');
    expect(result.content).toEqual([
      { type: 'text', text: 'captured the page' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: h.png } },
    ]);

    // The image accompanies the text in the tool result; it is never its own message.
    const separateImageMessages = client.requests[1]?.messages.filter(
      (message) =>
        Array.isArray(message.content) && message.content.some((block) => block.type === 'image'),
    );
    expect(separateImageMessages).toEqual([]);
    expect(JSON.stringify(events)).not.toContain(h.png);

    // The image is turn-only: the retained tool_result keeps the text, never the image.
    expect(
      messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === 'image'),
      ),
    ).toBe(false);
    const retained = messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((block) => block.type === 'tool_result') as AnthropicToolResultBlock;
    expect(retained.content).toBe('captured the page');

    // A later non-vision turn replays that history without any image payload.
    const second = new FakeClient([streamOf(fixture('text-stream'))]);
    await collect(
      runTurn({
        ctx: context({ vision: false }),
        client: second,
        messages,
        state: createToolSessionState(),
        deps,
        signal: new AbortController().signal,
        maxTokens: 256,
        requestApproval: async () => 'allow',
      }),
    );
    const replay = second.requests[0]?.messages ?? [];
    expect(
      replay.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === 'image'),
      ),
    ).toBe(false);
    expect(JSON.stringify(replay)).not.toContain('base64');
  });

  it('names the skipped image when the turn has no vision', async () => {
    const client = new FakeClient([
      streamOf(fixture('tool-use-stream')),
      streamOf(fixture('text-stream')),
    ]);
    await collect(
      runTurn({
        ctx: context({ vision: false }),
        client,
        messages: [{ role: 'user', content: 'take a screenshot' }],
        state: createToolSessionState(),
        deps,
        signal: new AbortController().signal,
        maxTokens: 256,
        requestApproval: async () => 'allow',
      }),
    );

    const last = toolResultMessage(client.requests);
    const blocks = last.content as AnthropicContentBlock[];
    const result = blocks[0] as AnthropicToolResultBlock;
    expect(result.content).toBe(
      'captured the page' +
        LF +
        LF +
        '[Image skipped: page.png (image/png); this model cannot receive images]',
    );
    expect(String(result.content)).not.toContain(h.png);
  });
});
