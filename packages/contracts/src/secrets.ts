/**
 * The read-only environment backend for API keys. Opt-in only: nothing here is used
 * unless `TUFFCODE_SECRETS_BACKEND=env` is set, and the backend never writes a key.
 *
 * The variable name is derived from the bridge key so the same rule works for every
 * consumer (server, desktop, and the Settings UI that shows the exact name):
 * `provider:prv_1` becomes `TUFFCODE_SECRET_PROVIDER_PRV_1`.
 */
export const SECRETS_BACKEND_ENV_VAR = 'TUFFCODE_SECRETS_BACKEND';

export const SECRETS_ENV_PREFIX = 'TUFFCODE_SECRET_';

export function envSecretName(key: string): string {
  return `${SECRETS_ENV_PREFIX}${key.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`;
}

/** True when the environment opts into the read-only env backend. */
export function envSecretsSelected(env: Record<string, string | undefined>): boolean {
  return (env[SECRETS_BACKEND_ENV_VAR] ?? '').trim().toLowerCase() === 'env';
}
