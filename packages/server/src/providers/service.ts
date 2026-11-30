import {
  ModelIdSchema,
  type Model,
  type ProviderKind,
  type ProviderView,
} from '@tuffcode/contracts';
import type { ClaudeModelQueryFn } from '@tuffcode/adapters';
import { SECRETS_BACKEND_ENV_VAR } from '@tuffcode/contracts';
import { newId } from '@tuffcode/shared';
import type { Repos } from '../db/repos/index.js';
import { badRequest, notFound, RpcError } from '../errors.js';
import type { EventBus } from '../events.js';
import {
  EnvSecretMissingError,
  secretsBridgeUnavailableMessage,
  type Secrets,
} from '../secrets/bridge.js';
import type { ResolveCommand } from '../adapters/resolveCommand.js';
import { configuredCommand, resolveCliPath, runCommand, type RunCommand } from './command.js';
import { DEFAULT_ANTHROPIC_BASE_URL, validateProviderConfig } from './config.js';
import { fetchWithRetry, type RetrySeams } from './fetch-retry.js';
import { HINTS } from './hints.js';
import { createProviderLogins, type KillLoginTree, type SpawnLoginPty } from './login.js';
import {
  configuredModelInputs,
  openAiModelsUrls,
  providerModels,
  type CodexModelListFn,
  type ModelDiscoveryDeps,
  type ProviderModelsResult,
} from './models.js';
import { parseClaudeAuthStatus, parseCodexLoginStatus } from './status.js';

export interface ProvidersUpsertInput {
  id?: string;
  kind: ProviderKind;
  label: string;
  config: Record<string, unknown>;
  secret?: string;
  /**
   * The provider authenticates with a key that already lives in the environment
   * (`TUFFCODE_SECRETS_BACKEND=env`). Only the reference is recorded; no value is
   * written anywhere.
   */
  secretFromEnv?: boolean;
}

export interface ProviderTestResult {
  ok: boolean;
  detail: string;
  /** Subscription providers only: whether the vendor CLI is signed in. */
  signedIn?: boolean;
  /** Subscription providers only: the resolved CLI path. */
  cliPath?: string;
  /** API providers only: model ids reported by the endpoint, when cheap to read. */
  models?: string[];
}

export interface ProvidersService {
  list(): ProviderView[];
  upsert(input: ProvidersUpsertInput): Promise<ProviderView>;
  remove(id: string): Promise<void>;
  test(id: string): Promise<ProviderTestResult>;
  listModels(providerId: string): Model[];
  /** Discovers the provider's models, using the 24h cache unless `refresh` is set. */
  models(providerId: string, refresh?: boolean): Promise<ProviderModelsResult>;
  /** Persists one hand-typed model so discovery never drops it. Returns the full list. */
  addModel(providerId: string, modelId: string, label?: string): Model[];
  login(providerId: string): Promise<{ loginId: string }>;
  cancelLogin(loginId: string): Promise<void>;
}

/** Test seams for discovery; production uses the SDK, app-server, and `fetch`. */
export interface ProviderDiscoveryOverrides {
  queryFn?: ClaudeModelQueryFn;
  listCodexModels?: CodexModelListFn;
  now?: () => number;
  timeoutMs?: number;
}

export interface ProvidersServiceDeps {
  repos: Repos;
  bus: EventBus;
  secrets: Secrets;
  resolveCommand: ResolveCommand;
  fetchFn?: typeof fetch;
  runCommand?: RunCommand;
  spawnPty?: SpawnLoginPty;
  killTree?: KillLoginTree;
  discovery?: ProviderDiscoveryOverrides;
  /** Timing seams for the provider probes; production uses real waits. */
  retry?: RetrySeams;
  /** Where the model metadata index is cached; unset skips models.dev enrichment. */
  cacheDir?: string;
}

const ANTHROPIC_VERSION = '2023-06-01';
/** A vendor CLI status command may not block the test button longer than this. */
const TEST_TIMEOUT_MS = 5_000;

/** The bridge key for one provider. The database only ever stores this string. */
export function providerSecretKey(providerId: string): string {
  return `provider:${providerId}`;
}

function stringHeaders(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const headers: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') headers[key] = entry;
  }
  return headers;
}

/** Reads the `data[].id` list both OpenAI and Anthropic model endpoints return. */
function modelIds(body: unknown): string[] {
  if (typeof body !== 'object' || body === null) return [];
  const data = (body as Record<string, unknown>)['data'];
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const entry of data) {
    if (typeof entry !== 'object' || entry === null) continue;
    const id = (entry as Record<string, unknown>)['id'];
    if (typeof id === 'string' && id.length > 0) ids.push(id);
  }
  return ids;
}

function configString(config: Record<string, unknown>, key: string): string | null {
  const value = config[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function createProvidersService(deps: ProvidersServiceDeps): ProvidersService {
  const fetchFn = deps.fetchFn ?? fetch;
  const runCommandFn = deps.runCommand ?? runCommand;
  const logins = createProviderLogins({
    repos: deps.repos,
    bus: deps.bus,
    resolveCommand: deps.resolveCommand,
    ...(deps.spawnPty === undefined ? {} : { spawnPty: deps.spawnPty }),
    ...(deps.killTree === undefined ? {} : { killTree: deps.killTree }),
  });

  function emitUpdated(): void {
    deps.bus.emit({
      kind: 'event',
      type: 'providers.updated',
      payload: deps.repos.providers.list(),
    });
  }

  async function secretFor(secretRef: string | null): Promise<string | null> {
    if (secretRef === null) return null;
    const secret = await deps.secrets.get(secretRef);
    return secret !== null && secret.length > 0 ? secret : null;
  }

  function discoveryFor(secret: string | null): ModelDiscoveryDeps {
    return {
      secret,
      fetchFn,
      resolveCommand: deps.resolveCommand,
      ...(deps.retry === undefined ? {} : { retry: deps.retry }),
      ...(deps.cacheDir === undefined ? {} : { cacheDir: deps.cacheDir }),
      ...deps.discovery,
    };
  }

  /**
   * `registry` allows the weekly models.dev download for metadata. Only an explicit
   * refresh from the UI sets it; the background refresh after a save does not.
   */
  async function discoverFor(
    providerId: string,
    refresh: boolean,
    registry = refresh,
  ): Promise<ProviderModelsResult> {
    const provider = deps.repos.providers.get(providerId);
    if (provider === undefined) throw notFound('provider not found');
    try {
      const secret = await secretFor(provider.secretRef);
      return await providerModels(
        deps.repos,
        provider,
        { ...discoveryFor(secret), allowRegistryFetch: registry },
        refresh,
      );
    } catch (error) {
      // A missing environment key is reported by name in the provider's card, not as a
      // masked internal error.
      if (error instanceof EnvSecretMissingError) {
        return { models: [], source: 'manual', error: error.message };
      }
      throw error;
    }
  }

  /**
   * Saving a provider refreshes its models without delaying the save. A failure is a
   * `server.warning`, never a failed upsert: the row is already committed.
   */
  function refreshModelsAfterSave(providerId: string): void {
    void (async () => {
      const result = await discoverFor(providerId, true, false);
      if (result.error !== undefined) {
        const provider = deps.repos.providers.get(providerId);
        deps.bus.emit({
          kind: 'event',
          type: 'server.warning',
          payload: {
            message: `model discovery failed for ${provider?.label ?? providerId}: ${result.error}`,
            code: 'providers.models',
          },
        });
        return;
      }
      emitUpdated();
    })().catch(() => undefined);
  }

  /**
   * One probe path for both API kinds. A transient 5xx or transport failure is retried
   * inside a fixed wall clock; a bad key or a missing route fails on the first answer.
   */
  async function probeModels(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ result: ProviderTestResult; status: number | null }> {
    const outcome = await fetchWithRetry({
      url,
      headers,
      fetchFn,
      ...(deps.retry === undefined ? {} : { retry: deps.retry }),
    });
    if (outcome.response === null) {
      return {
        result: { ok: false, detail: outcome.error ?? 'request failed' },
        status: outcome.status,
      };
    }
    const models = modelIds(await outcome.response.json().catch(() => null));
    return {
      result: { ok: true, detail: `${models.length} models available`, models },
      status: outcome.status,
    };
  }

  async function testOpenAI(
    config: Record<string, unknown>,
    secretRef: string | null,
  ): Promise<ProviderTestResult> {
    const baseUrl = String(config['baseUrl']);
    const headers: Record<string, string> = { accept: 'application/json' };
    const secret = await secretFor(secretRef);
    if (secret !== null) headers['authorization'] = `Bearer ${secret}`;
    Object.assign(headers, stringHeaders(config['headers']));
    let detail = 'no models endpoint to try';
    for (const url of openAiModelsUrls(baseUrl)) {
      const attempt = await probeModels(url, headers);
      if (attempt.result.ok) return attempt.result;
      detail = attempt.result.detail;
      if (attempt.status === 404) continue;
      return attempt.result;
    }
    return { ok: false, detail };
  }

  async function testAnthropic(
    config: Record<string, unknown>,
    secretRef: string | null,
  ): Promise<ProviderTestResult> {
    const secret = await secretFor(secretRef);
    if (secret === null) return { ok: false, detail: 'no API key stored' };
    const baseUrl = configString(config, 'baseUrl') ?? DEFAULT_ANTHROPIC_BASE_URL;
    const trimmed = baseUrl.replace(/\/+$/, '');
    const url = /\/v\d+$/.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1/models`;
    const headers: Record<string, string> = {
      accept: 'application/json',
      'anthropic-version': ANTHROPIC_VERSION,
      'x-api-key': secret,
    };
    Object.assign(headers, stringHeaders(config['headers']));
    return (await probeModels(url, headers)).result;
  }

  async function testCommand(
    name: string,
    hint: string,
    configured: string | null,
  ): Promise<ProviderTestResult> {
    const resolved = await resolveCliPath(deps.resolveCommand, configured, name);
    if (resolved !== null) return { ok: true, detail: resolved };
    return {
      ok: false,
      detail: configured === null ? hint : `${hint} (${configured} was not found)`,
    };
  }

  /** `claude auth status --json` reports `loggedIn`; the CLI path comes from resolution. */
  async function testClaude(configured: string | null): Promise<ProviderTestResult> {
    const cliPath = await resolveCliPath(deps.resolveCommand, configured, 'claude');
    if (cliPath === null) {
      return {
        ok: false,
        signedIn: false,
        detail:
          configured === null ? HINTS.claude : `${HINTS.claude} (${configured} was not found)`,
      };
    }
    const status = parseClaudeAuthStatus(
      await runCommandFn(cliPath, ['auth', 'status', '--json'], TEST_TIMEOUT_MS),
    );
    return { ok: status.signedIn, detail: status.detail, signedIn: status.signedIn, cliPath };
  }

  /** `codex login status` exits 0 only when signed in. */
  async function testCodex(configured: string | null): Promise<ProviderTestResult> {
    const cliPath = await resolveCliPath(deps.resolveCommand, configured, 'codex');
    if (cliPath === null) {
      return {
        ok: false,
        signedIn: false,
        detail: configured === null ? HINTS.codex : `${HINTS.codex} (${configured} was not found)`,
      };
    }
    const status = parseCodexLoginStatus(
      await runCommandFn(cliPath, ['login', 'status'], TEST_TIMEOUT_MS),
    );
    return { ok: status.signedIn, detail: status.detail, signedIn: status.signedIn, cliPath };
  }

  return {
    list: () => deps.repos.providers.list(),

    upsert: async (input) => {
      const config = validateProviderConfig(input.kind, input.config);
      const id = input.id ?? newId('prv');
      const existing = deps.repos.providers.get(id);
      const fromEnv = input.secretFromEnv === true;
      if (fromEnv && input.secret !== undefined) {
        throw badRequest('a provider cannot both store a secret and read one from the environment');
      }
      if (fromEnv && deps.secrets.backend !== 'env') {
        throw badRequest(`secretFromEnv requires ${SECRETS_BACKEND_ENV_VAR}=env`);
      }
      const willHaveSecret =
        fromEnv ||
        (input.secret === undefined
          ? existing !== undefined && existing.secretRef !== null
          : input.secret.length > 0);
      if (input.kind === 'anthropic' && !willHaveSecret) {
        throw badRequest('anthropic providers require an API key');
      }

      const key = providerSecretKey(id);
      let secretRef: string | null | undefined;
      if (input.secret !== undefined) {
        try {
          await deps.secrets.set(key, input.secret);
        } catch (error) {
          // The secret layer names the backend, the platform fix, or the variable to
          // set. Never replace that with a bare failure, and never include the value.
          const message = error instanceof Error ? error.message.trim() : '';
          throw new RpcError(
            'internal',
            message.length > 0 ? message : secretsBridgeUnavailableMessage(),
          );
        }
        secretRef = input.secret.length > 0 ? key : null;
      } else if (fromEnv) {
        // Only the reference is recorded. The key is read from the environment when
        // the provider is used, so nothing is written to the database or the keyring.
        secretRef = key;
      }

      const view = deps.repos.providers.upsert({
        id,
        kind: input.kind,
        label: input.label,
        config,
        ...(secretRef === undefined ? {} : { secretRef }),
      });
      const seeds = configuredModelInputs(config);
      if (seeds !== null) {
        const manual = deps.repos.providers.listManualModels(view.id);
        const manualById = new Map(manual.map((model) => [model.modelId, model]));
        const seeded = new Set(seeds.map((model) => model.modelId));
        const kept = seeds.map((seed) =>
          manualById.has(seed.modelId) ? { ...seed, manual: true } : seed,
        );
        const seedHasDefault = kept.some((seed) => seed.isDefault);
        const extra = manual
          .filter((model) => !seeded.has(model.modelId))
          .map((model) => ({
            modelId: model.modelId,
            label: model.label,
            contextWindow: model.contextWindow ?? null,
            maxOutputTokens: model.maxOutputTokens ?? null,
            capabilities: model.capabilities ?? null,
            reasoningEffort: model.reasoningEffort ?? null,
            source: 'manual',
            // The seed list owns the default. A manual row that used to be the default
            // must not survive beside the new one, or council can review on it.
            isDefault: seedHasDefault ? false : model.isDefault,
            stale: false,
            manual: true,
          }));
        deps.repos.providers.replaceModels(view.id, [...kept, ...extra]);
      }
      emitUpdated();
      refreshModelsAfterSave(view.id);
      return view;
    },

    remove: async (id) => {
      const provider = deps.repos.providers.get(id);
      if (provider !== undefined && provider.secretRef !== null) {
        await deps.secrets.set(provider.secretRef, '').catch(() => undefined);
      }
      deps.repos.providers.remove(id);
      emitUpdated();
    },

    test: async (id) => {
      const provider = deps.repos.providers.get(id);
      if (provider === undefined) throw notFound('provider not found');
      const config = provider.config;
      try {
        switch (provider.kind) {
          case 'claude':
            return await testClaude(configString(config, 'pathToClaudeCodeExecutable'));
          case 'codex':
            return await testCodex(configuredCommand(config['command']));
          case 'acp':
            return await testCommand(
              'agy',
              HINTS.acp,
              configuredCommand(config['command']) ?? configuredCommand(config['agentCommand']),
            );
          case 'opencode':
            return await testCommand(
              'opencode',
              HINTS.opencode,
              configuredCommand(config['command']) ?? configuredCommand(config['agentCommand']),
            );
          case 'openai-compatible':
            return await testOpenAI(config, provider.secretRef);
          case 'anthropic':
            return await testAnthropic(config, provider.secretRef);
          default:
            return { ok: false, detail: `unsupported provider kind: ${String(provider.kind)}` };
        }
      } catch (error) {
        // A missing environment key is an expected result of a test, not a crash: the
        // card shows the message, which names the variable to set.
        if (error instanceof EnvSecretMissingError) return { ok: false, detail: error.message };
        throw error;
      }
    },

    listModels: (providerId) => {
      if (deps.repos.providers.get(providerId) === undefined) {
        throw notFound('provider not found');
      }
      return deps.repos.providers.listModels(providerId);
    },

    models: (providerId, refresh = false) => discoverFor(providerId, refresh),

    addModel: (providerId, modelId, label) => {
      if (deps.repos.providers.get(providerId) === undefined) {
        throw notFound('provider not found');
      }
      const parsed = ModelIdSchema.safeParse(modelId.trim());
      if (!parsed.success) throw badRequest('model id is invalid');
      const cleaned = label?.trim();
      return deps.repos.providers.addManualModel(
        providerId,
        parsed.data,
        cleaned !== undefined && cleaned.length > 0 ? cleaned : parsed.data,
      );
    },

    login: (providerId) => logins.start(providerId),
    cancelLogin: (loginId) => logins.cancel(loginId),
  };
}
