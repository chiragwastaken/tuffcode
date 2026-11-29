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
 * gated on a ChatGPT login; a provider that needs OpenAI auth still is, and a
 * provider whose key variable is missing is refused by name.
 */
export function decideCodexAuth(
  report: CodexAuthReport,
  env: NodeJS.ProcessEnv,
): CodexAuthDecision {
  if (report.requiresOpenaiAuth) {
    return report.signedIn ? { state: 'ready' } : { state: 'blocked', message: CODEX_LOGIN_REMEDY };
  }

  const provider = report.provider;
  if (provider !== null && provider.mode === 'environmentVariable' && provider.envKey !== null) {
    const value = env[provider.envKey];
    if (value === undefined || value.trim().length === 0) {
      return {
        state: 'blocked',
        message:
          `Codex CLI cannot authenticate model provider "${provider.id}": ` +
          `${provider.envKey} is not set. Set ${provider.envKey} in the environment that launches Codex.`,
      };
    }
  }

  return { state: 'ready' };
}
