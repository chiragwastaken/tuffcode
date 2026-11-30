import {
  AdapterUnavailableError,
  type AdapterLogger,
  type ProviderConfig,
  type ToolProfile,
  type TurnRetryBudget,
} from '@tuffcode/contracts';
import type { HarnessToolSchema, ToolListOptions } from '../tool-policy.js';
import { allowedToolSchemas } from '../tool-policy.js';
import {
  RetryBudget,
  attemptCount,
  classifyError,
  errorCode,
  isRetryableStatus,
  retryAfterMs,
  runWithRetry,
  statusClass,
  type AttemptResult,
  type RequestCallContext,
  type RetryFailure,
} from '../retry.js';

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** One part of a multimodal user message; images arrive as a base64 data URL. */
export interface ChatContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface ChatRequestBody {
  model: string;
  messages: ChatMessage[];
  /** Per-turn output cap; overrides the client config when set. */
  maxTokens?: number;
  /** Settings allowlist for this turn; unset offers every harness tool. */
  toolAllowlist?: string[];
  /** Server tools offered this turn; unset offers none. */
  toolOptions?: ToolListOptions;
  /** A subagent child's profile; unset offers the full harness list. */
  toolProfile?: ToolProfile;
  /** Reasoning level; `none` asks the provider not to think. Unset sends nothing. */
  reasoningEffort?: string;
}

/** OpenRouter takes a `reasoning` object; every other compatible server takes `reasoning_effort`. */
export function reasoningParams(baseUrl: string, effort: string | undefined): Record<string, unknown> {
  if (effort === undefined || effort.trim().length === 0) return {};
  if (/openrouter\.ai/i.test(baseUrl)) return { reasoning: { effort } };
  return { reasoning_effort: effort };
}

/** The output-token field a request carries; newer OpenAI models reject `max_tokens`. */
export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';

const NEWER_TOKEN_MODELS = /^(gpt-5|gpt-6|o1|o3|o4)/;

/**
 * Which output-token field the request must carry. Newer OpenAI models take
 * `max_completion_tokens`; every other compatible server still reads `max_tokens`.
 * An explicit `maxTokensField` in the provider config wins in either direction.
 */
export function maxTokensField(model: string, configured?: unknown): MaxTokensField {
  if (configured === 'max_completion_tokens' || configured === 'max_tokens') return configured;
  return NEWER_TOKEN_MODELS.test(model.trim().toLowerCase())
    ? 'max_completion_tokens'
    : 'max_tokens';
}

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface OpenAIClientConfig {
  /** The provider row this client speaks for; absent only in direct construction. */
  providerId?: string;
  baseUrl: string;
  headers: Record<string, string>;
  secret: string | null;
  maxTokens?: number;
  temperature?: number;
  maxTokensField?: MaxTokensField;
}

export interface OpenAIClientOptions {
  fetchFn?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  logger: AdapterLogger;
  /** Injectable jitter source for tests; defaults to Math.random. */
  random?: () => number;
}

export interface ChatStreamer {
  stream(
    request: ChatRequestBody,
    signal: AbortSignal,
    budget?: TurnRetryBudget,
    context?: RequestCallContext,
  ): Promise<ReadableStream<Uint8Array>>;
}

export class OpenAIRequestError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  /** The transport class, when a thrown fetch failure produced this error. */
  readonly errorClass: string | null;

  constructor(
    message: string,
    status: number,
    retryable: boolean,
    errorClass: string | null = null,
  ) {
    super(message);
    this.name = 'OpenAIRequestError';
    this.status = status;
    this.retryable = retryable;
    this.errorClass = errorClass;
  }
}

const MAX_ERROR_BYTES = 4096;

export function readClientConfig(provider: ProviderConfig): OpenAIClientConfig {
  const rawBase = provider.config.baseUrl;
  const baseUrl = typeof rawBase === 'string' ? rawBase.trim().replace(/\/+$/, '') : '';
  if (baseUrl.length === 0) {
    throw new AdapterUnavailableError(
      provider.id,
      'Set the provider baseUrl, for example http://127.0.0.1:1234/v1',
    );
  }

  const headers: Record<string, string> = {};
  const rawHeaders = provider.config.headers;
  if (typeof rawHeaders === 'object' && rawHeaders !== null) {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (typeof value === 'string') headers[key.toLowerCase()] = value;
    }
  }

  const secret =
    typeof provider.secret === 'string' && provider.secret.length > 0 ? provider.secret : null;
  const rawMaxTokens = provider.config.maxTokens;
  const rawTemperature = provider.config.temperature;
  const maxTokens =
    typeof rawMaxTokens === 'number' && Number.isFinite(rawMaxTokens) ? rawMaxTokens : undefined;
  const temperature =
    typeof rawTemperature === 'number' && Number.isFinite(rawTemperature)
      ? rawTemperature
      : undefined;
  const rawTokensField = provider.config.maxTokensField;
  const tokensField =
    rawTokensField === 'max_tokens' || rawTokensField === 'max_completion_tokens'
      ? rawTokensField
      : undefined;
  return {
    providerId: provider.id,
    baseUrl,
    headers,
    secret,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(tokensField !== undefined ? { maxTokensField: tokensField } : {}),
  };
}

export function toOpenAITools(
  allowlist?: readonly string[],
  options: ToolListOptions = {},
  profile?: ToolProfile,
): unknown[] {
  return allowedToolSchemas(allowlist, options, profile).map((schema: HarnessToolSchema) => ({
    type: 'function',
    function: {
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
    },
  }));
}

function buildBody(
  config: OpenAIClientConfig,
  request: ChatRequestBody,
  field: MaxTokensField,
): Record<string, unknown> {
  const tools = toOpenAITools(request.toolAllowlist, request.toolOptions ?? {}, request.toolProfile);
  const maxTokens = request.maxTokens ?? config.maxTokens;
  return {
    model: request.model,
    messages: request.messages,
    ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
    stream: true,
    stream_options: { include_usage: true },
    ...(maxTokens !== undefined ? { [field]: maxTokens } : {}),
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    ...reasoningParams(config.baseUrl, request.reasoningEffort),
  };
}

async function readExcerpt(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, MAX_ERROR_BYTES).trim();
  } catch {
    return '';
  }
}

/** A 400 that names both fields is the provider asking for the other output-token field. */
function rejectsTokenField(excerpt: string): boolean {
  return excerpt.includes('max_tokens') && excerpt.includes('max_completion_tokens');
}

function failureFor(response: Response, excerpt: string): RetryFailure {
  const status = response.status;
  const detail = excerpt.length > 0 ? ': ' + excerpt.slice(0, 300) : '';
  const retryable = isRetryableStatus(status);
  const message =
    status === 401 || status === 403
      ? 'unauthorized (check the provider key)'
      : 'request failed with status ' + status + (retryable ? '' : detail);
  const asked = retryAfterMs(response.headers.get('retry-after'));
  return {
    retryable,
    className: statusClass(status),
    ...(asked !== null ? { retryAfterMs: asked } : {}),
    status,
    terminal: (attempts) =>
      new OpenAIRequestError(
        attempts > 1 ? message + ' after ' + attempts + ' attempts' : message,
        status,
        retryable,
      ),
  };
}

export class OpenAIClient implements ChatStreamer {
  private readonly fetchFn: FetchFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: AdapterLogger;
  private readonly random: (() => number) | undefined;

  constructor(
    private readonly config: OpenAIClientConfig,
    options: OpenAIClientOptions,
  ) {
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.logger = options.logger;
    this.random = options.random;
  }

  async stream(
    request: ChatRequestBody,
    signal: AbortSignal,
    budget: TurnRetryBudget = new RetryBudget(),
    context: RequestCallContext = {},
  ): Promise<ReadableStream<Uint8Array>> {
    let field = maxTokensField(request.model, this.config.maxTokensField);
    let fieldRetried = false;
    return runWithRetry(
      {
        budget,
        sleep: this.sleep,
        logger: this.logger,
        label: 'openai',
        context: {
          providerId: this.config.providerId ?? null,
          model: request.model,
          turnId: context.turnId ?? null,
          threadId: context.threadId ?? null,
          requestKind: context.requestKind ?? 'turn',
        },
        random: this.random,
      },
      async (): Promise<AttemptResult<ReadableStream<Uint8Array>>> => {
        let response: Response;
        try {
          response = await this.fetchFn(this.config.baseUrl + '/chat/completions', {
            method: 'POST',
            headers: this.headers(),
            body: JSON.stringify(buildBody(this.config, request, field)),
            signal,
          });
        } catch (error) {
          if (signal.aborted) throw error;
          const classified = classifyError(error);
          if (classified === null) throw error;
          const code = errorCode(error);
          const label =
            classified.className + (code === null ? ' failure' : ' failure (' + code + ')');
          return {
            ok: false,
            failure: {
              retryable: true,
              className: classified.className,
              status: 0,
              terminal: (attempts) =>
                new OpenAIRequestError(
                  label + ' after ' + attemptCount(attempts),
                  0,
                  true,
                  classified.className,
                ),
            },
          };
        }
        if (response.ok) {
          if (!response.body) {
            return {
              ok: false,
              failure: {
                retryable: true,
                className: 'protocol',
                status: response.status,
                terminal: (attempts) =>
                  new OpenAIRequestError(
                    'response has no body after ' + attemptCount(attempts),
                    response.status,
                    true,
                  ),
              },
            };
          }
          return { ok: true, value: response.body };
        }
        const excerpt = await readExcerpt(response);
        if (response.status === 400 && !fieldRetried && rejectsTokenField(excerpt)) {
          fieldRetried = true;
          const from = field;
          field = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
          this.logger.warn('openai rejected the output token field, retrying with the alternate', {
            from,
            to: field,
          });
          const detail = excerpt.length > 0 ? ': ' + excerpt.slice(0, 300) : '';
          return {
            ok: false,
            failure: {
              retryable: true,
              className: 'token-field',
              immediate: true,
              status: 400,
              terminal: (attempts) =>
                new OpenAIRequestError(
                  'request failed with status 400 after ' + attemptCount(attempts) + detail,
                  400,
                  false,
                ),
            },
          };
        }
        return { ok: false, failure: failureFor(response, excerpt) };
      },
    );
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    if (this.config.secret !== null) {
      headers.authorization = 'Bearer ' + this.config.secret;
    }
    return { ...headers, ...this.config.headers };
  }
}
