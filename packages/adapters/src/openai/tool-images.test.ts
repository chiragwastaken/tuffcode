import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdapterDeps, AdapterEvent, AdapterLogger, TurnContext } from '@tuffcode/contracts';
import type { ChatContentPart, ChatMessage, ChatRequestBody, ChatStreamer } from './client.js';
import { runTurn } from './loop.js';
import { createToolSessionState } from './tools.js';

const h = vi.hoisted(() => ({
  // A real 1x1 PNG, so the base64 path is the same one a screenshot takes.
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
}));

vi.mock('./tools.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tools.js')>();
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
const DONE = 'data: ' + String.fromCharCode(91, 68, 79, 78, 69, 93) + LF + LF;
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
    model: 'test-model',
    brainSlice: '',
    attachments: [],
    vision: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function streamOf(payloads: unknown[]): ReadableStream<Uint8Array> {
  const text = payloads.map((payload) => 'data: ' + JSON.stringify(payload) + LF + LF).join('');
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text + DONE));
      controller.close();
    },
  });
}

function toolCallPayload(): unknown[] {
  return [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                function: { name: 'read', arguments: JSON.stringify({ path: 'page.txt' }) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
  ];
}

function textPayload(): unknown[] {
  return [{ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }];
}

class FakeClient implements ChatStreamer {
  readonly requests: ChatRequestBody[] = [];
  private index = 0;

  constructor(private readonly streams: ReadableStream<Uint8Array>[]) {}

  async stream(request: ChatRequestBody): Promise<ReadableStream<Uint8Array>> {
    // Snapshot the request: the turn strips images from the live history when it settles.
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

function toolMessage(requests: readonly ChatRequestBody[]): ChatMessage {
  const messages = requests[1]?.messages ?? [];
  const last = messages.at(-1);
  if (last === undefined) throw new Error('no tool message');
  return last;
}

describe('openai tool result images', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tuffcode-openai-images-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('inlines the image as an image_url part when the turn has vision', async () => {
    const client = new FakeClient([streamOf(toolCallPayload()), streamOf(textPayload())]);
    const messages: ChatMessage[] = [{ role: 'user', content: 'take a screenshot' }];
    const events = await collect(
      runTurn({
        ctx: context({ vision: true }),
        client,
        messages,
        state: createToolSessionState(),
        deps,
        signal: new AbortController().signal,
        requestApproval: async () => 'allow',
      }),
    );

    const message = toolMessage(client.requests);
    expect(message.role).toBe('tool');
    expect(message.content).toEqual([
      { type: 'text', text: 'captured the page' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${h.png}` } },
    ] satisfies ChatContentPart[]);
    expect(JSON.stringify(events)).not.toContain(h.png);

    // The image is turn-only: the retained history keeps the text, never the image.
    const retained = messages.find((entry) => entry.role === 'tool');
    expect(retained?.content).toBe('captured the page');
    expect(
      messages.some(
        (entry) =>
          Array.isArray(entry.content) && entry.content.some((part) => part.type === 'image_url'),
      ),
    ).toBe(false);

    // A later non-vision turn replays that history without any image payload.
    const second = new FakeClient([streamOf(textPayload())]);
    await collect(
      runTurn({
        ctx: context({ vision: false }),
        client: second,
        messages,
        state: createToolSessionState(),
        deps,
        signal: new AbortController().signal,
        requestApproval: async () => 'allow',
      }),
    );
    const replay = second.requests[0]?.messages ?? [];
    expect(
      replay.some(
        (entry) =>
          Array.isArray(entry.content) && entry.content.some((part) => part.type === 'image_url'),
      ),
    ).toBe(false);
    expect(JSON.stringify(replay)).not.toContain('data:image/png');
  });

  it('names the skipped image when the turn has no vision', async () => {
    const client = new FakeClient([streamOf(toolCallPayload()), streamOf(textPayload())]);
    await collect(
      runTurn({
        ctx: context({ vision: false }),
        client,
        messages: [{ role: 'user', content: 'take a screenshot' }],
        state: createToolSessionState(),
        deps,
        signal: new AbortController().signal,
        requestApproval: async () => 'allow',
      }),
    );

    const message = toolMessage(client.requests);
    expect(message.content).toBe(
      'captured the page' +
        LF +
        LF +
        '[Image skipped: page.png (image/png); this model cannot receive images]',
    );
    expect(String(message.content)).not.toContain(h.png);
  });
});
