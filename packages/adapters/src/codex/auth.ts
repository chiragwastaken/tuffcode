/**
 * The auth facts a running Codex app-server reports about the active model
 * provider. Codex resolves `model_provider` itself, including profiles and
 * managed policy, so the adapter asks the CLI instead of re-reading
 * `config.toml` (which would need a TOML parser and would miss `-c` overrides).
 */
export interface CodexAuthReport {
  /** `account/read.requiresOpenaiAuth`: the active provider needs OpenAI credentials. */
  requiresOpenaiAuth: boolean;
  /** `account/read.account` is an object: a Codex login or API key is stored. */
  signedIn: boolean;
  /** The active provider from `modelProvider/list`; null when the list omits it. */
  provider: CodexProviderAuth | null;
}

/** How the active provider authenticates: `none`, `environmentVariable` or `externallyConfigured`. */
export interface CodexProviderAuth {
  id: string;
  mode: string | null;
  /** The variable the provider reads its key from, when `mode` is `environmentVariable`. */
  envKey: string | null;
}

export type CodexAuthDecision = { state: 'ready' } | { state: 'blocked'; message: string };

/** The refusal for a provider that really does need a Codex login, with the remedy. */
export const CODEX_LOGIN_REMEDY =
  'Codex CLI is not logged in. Run `codex login`, or configure a model provider that supplies its own base URL and key.';

/**
 * Decide whether the CLI can authenticate a turn from what it reports about the
 * active provider. A provider that supplies its own endpoint and key is not
 * gated on a ChatGPT login; a provider that needs OpenAI auth still is. Every
 * other outcome blocks, so a mode or key this adapter does not understand is
 * refused instead of being trusted.
 */
export function decideCodexAuth(
  report: CodexAuthReport,
  env: NodeJS.ProcessEnv,
): CodexAuthDecision {
  if (report.requiresOpenaiAuth) {
    return report.signedIn ? { state: 'ready' } : { state: 'blocked', message: CODEX_LOGIN_REMEDY };
  }

  const provider = report.provider;
  if (provider === null) return { state: 'ready' };

  switch (provider.mode) {
    case 'none':
    case 'externallyConfigured':
      return { state: 'ready' };
    case 'environmentVariable':
      return environmentKeyDecision(provider, env);
    default: {
      const mode = provider.mode === null ? 'not reported' : `"${provider.mode}"`;
      return {
        state: 'blocked',
        message:
          `Codex CLI cannot authenticate model provider "${provider.id}": ` +
          `its auth mode is ${mode} and this adapter does not trust it. ` +
          'Run `codex login` or configure a provider with a known auth mode.',
      };
    }
  }
}

/** A provider that reads its key from the environment is ready only when that variable holds a value. */
function environmentKeyDecision(
  provider: CodexProviderAuth,
  env: NodeJS.ProcessEnv,
): CodexAuthDecision {
  const envKey = provider.envKey;
  if (envKey === null) {
    return {
      state: 'blocked',
      message:
        `Codex CLI cannot authenticate model provider "${provider.id}": ` +
        'its environmentVariable auth mode names no variable. Set `env_key` on the provider in the Codex config.',
    };
  }

  // Only an own string property counts, so an inherited name such as `__proto__` cannot be read.
  const value = Object.prototype.hasOwnProperty.call(env, envKey) ? env[envKey] : undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    return {
      state: 'blocked',
      message:
        `Codex CLI cannot authenticate model provider "${provider.id}": ` +
        `${envKey} is not set. Set ${envKey} in the environment that launches Codex.`,
    };
  }

  return { state: 'ready' };
}
