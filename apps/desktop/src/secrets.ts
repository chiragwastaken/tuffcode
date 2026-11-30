import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { safeStorage } from 'electron';
import { SECRETS_BACKEND_ENV_VAR, envSecretsSelected } from '@tuffcode/contracts';
import { secretsPath } from '@tuffcode/shared';

export type Secrets = Record<string, string>;

/** How this process can obtain API keys; the renderer renders it verbatim. */
export type SecretsMode = 'safeStorage' | 'env' | 'unavailable';

/**
 * What Electron reports about secret storage, resolved into the one shape the bridge
 * and the Settings UI use. `detail` is the sentence shown instead of a bare failure;
 * it is null only when keys can be stored.
 */
export type SecretsStatus =
  | { mode: 'safeStorage'; backend: string; encryptionAvailable: true; detail: null }
  | { mode: 'unavailable'; backend: string; encryptionAvailable: false; detail: string }
  | { mode: 'env'; backend: string; encryptionAvailable: boolean; detail: string };

export class SecretsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretsUnavailableError';
  }
}

export class SecretsCorruptError extends Error {
  constructor(filePath: string, options?: ErrorOptions) {
    super(`The secret store at ${filePath} could not be decrypted.`, options);
    this.name = 'SecretsCorruptError';
  }
}

interface SecretBackend {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend(): string;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>;
}

export interface SecretStoreOptions {
  filePath?: string;
  backend?: SecretBackend;
  /** Overrides `process.platform` for the diagnostic sentence; tests inject it. */
  platform?: NodeJS.Platform;
}

export interface SecretStore {
  status(): SecretsStatus;
  available(): boolean;
  read(): Secrets;
  write(secrets: Secrets): void;
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  /** Non-blocking variants used by the utility-process bridge. */
  readAsync(): Promise<Secrets>;
  writeAsync(secrets: Secrets): Promise<void>;
  getAsync(key: string): Promise<string | undefined>;
  setAsync(key: string, value: string): Promise<void>;
  deleteAsync(key: string): Promise<void>;
}

const electronBackend: SecretBackend = {
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  // safeStorage documents this as Linux-only; other platforms keep their old behavior.
  getSelectedStorageBackend: () =>
    process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : 'os',
  encryptString: (value) => safeStorage.encryptString(value),
  decryptString: (value) => safeStorage.decryptString(value),
  encryptStringAsync: (value) => safeStorage.encryptStringAsync(value),
  decryptStringAsync: (value) => safeStorage.decryptStringAsync(value),
};

/**
 * Reads both facts Electron exposes about secret storage. `getSelectedStorageBackend`
 * only answers meaningfully on Linux, so any failure degrades to `unknown` rather than
 * hiding the encryption result. `TUFFCODE_SECRETS_BACKEND=env` wins: in that mode the
 * server reads keys from the environment, so a locked keyring is not a problem.
 */
export function secretStorageStatus(
  backend: SecretBackend = electronBackend,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): SecretsStatus {
  let selected = 'unknown';
  try {
    selected = backend.getSelectedStorageBackend();
  } catch {
    selected = 'unknown';
  }
  let encryptionAvailable = false;
  try {
    encryptionAvailable = backend.isEncryptionAvailable();
  } catch {
    encryptionAvailable = false;
  }
  if (envSecretsSelected(env)) {
    return {
      mode: 'env',
      backend: selected,
      encryptionAvailable,
      detail: `Tuffcode cannot store keys because it is running with ${SECRETS_BACKEND_ENV_VAR}=env. Set the key in the environment of the Tuffcode process instead; nothing is written to disk.`,
    };
  }
  // `basic_text` means Electron found no keyring and is about to store the key in
  // plaintext-equivalent form; encryption reports available there, so refuse it too.
  if (!encryptionAvailable || selected === 'basic_text') {
    return {
      mode: 'unavailable',
      backend: selected,
      encryptionAvailable: false,
      detail: secretStorageDiagnostic({ backend: selected, encryptionAvailable: false }, platform),
    };
  }
  return { mode: 'safeStorage', backend: selected, encryptionAvailable: true, detail: null };
}

/**
 * The sentence the user sees instead of a bare failure. It names the cause for this
 * platform and the fix, then offers the way to run without storing keys at all.
 * Every variant contains `cannot store keys`, the marker the tool layer matches.
 */
export function secretStorageDiagnostic(
  status: { backend: string; encryptionAvailable: boolean },
  platform: NodeJS.Platform = process.platform,
): string {
  const backend = status.backend === 'unknown' ? 'no keyring backend' : status.backend;
  const envHint = `To run without storing keys, start Tuffcode with ${SECRETS_BACKEND_ENV_VAR}=env and set each key in its environment.`;
  if (status.backend === 'basic_text') {
    return `Tuffcode cannot store keys because the secret backend is "basic_text", which does not protect secrets. Unlock your login keyring in GNOME Keyring or KWallet, or set a keyring password, then try again. ${envHint}`;
  }
  if (platform === 'linux') {
    return `Tuffcode cannot store keys because no unlocked login keyring is available (safeStorage backend: ${backend}). Unlock your login keyring in GNOME Keyring or KWallet, or set a keyring password, then try again. ${envHint}`;
  }
  if (platform === 'darwin') {
    return `Tuffcode cannot store keys because the macOS Keychain is unavailable (safeStorage backend: ${backend}). Unlock the login keychain in Keychain Access, then try again. ${envHint}`;
  }
  return `Tuffcode cannot store keys because Windows credential encryption (DPAPI) is unavailable (safeStorage backend: ${backend}). Sign in to Windows with your own user profile, then try again. ${envHint}`;
}

function isSecrets(value: unknown): value is Secrets {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

/**
 * safeStorage-backed secret store (D12). Never writes plaintext: a missing keyring or the
 * Linux `basic_text` backend is refused instead of silently storing a weakly protected
 * value, and the error names the backend and the remedy.
 */
export function createSecretStore(options: SecretStoreOptions = {}): SecretStore {
  const filePath = options.filePath ?? secretsPath();
  const backend = options.backend ?? electronBackend;
  const platform = options.platform ?? process.platform;
  // Read once: safeStorage selects the backend for the life of the process. A backend
  // that cannot answer on this platform degrades to `unknown` instead of failing the store.
  const selectedBackend = (() => {
    try {
      return backend.getSelectedStorageBackend();
    } catch {
      return 'unknown';
    }
  })();
  const statusBackend: SecretBackend = {
    ...backend,
    getSelectedStorageBackend: () => selectedBackend,
  };

  const currentStatus = (): SecretsStatus =>
    secretStorageStatus(statusBackend, process.env, platform);

  const ensureAvailable = (): void => {
    const current = currentStatus();
    if (current.mode !== 'safeStorage') throw new SecretsUnavailableError(current.detail);
  };

  const read = (): Secrets => {
    if (!existsSync(filePath)) return {};
    ensureAvailable();

    let decrypted: string;
    try {
      decrypted = backend.decryptString(readFileSync(filePath));
    } catch (error) {
      throw new SecretsCorruptError(filePath, { cause: error });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(decrypted);
    } catch (error) {
      throw new SecretsCorruptError(filePath, { cause: error });
    }
    if (!isSecrets(parsed)) throw new SecretsCorruptError(filePath);
    return parsed;
  };

  const write = (secrets: Secrets): void => {
    ensureAvailable();

    const encrypted = backend.encryptString(JSON.stringify(secrets));
    const temporaryPath = `${filePath}.tmp`;
    mkdirSync(dirname(filePath), { recursive: true });
    try {
      writeFileSync(temporaryPath, encrypted, { mode: 0o600 });
      chmodSync(temporaryPath, 0o600);
      renameSync(temporaryPath, filePath);
    } catch (error) {
      rmSync(temporaryPath, { force: true });
      throw error;
    }
  };

  const readAsync = async (): Promise<Secrets> => {
    if (!existsSync(filePath)) return {};
    ensureAvailable();

    let decrypted: string;
    try {
      const encrypted = await readFile(filePath);
      decrypted = (await backend.decryptStringAsync(encrypted)).result;
    } catch (error) {
      throw new SecretsCorruptError(filePath, { cause: error });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(decrypted);
    } catch (error) {
      throw new SecretsCorruptError(filePath, { cause: error });
    }
    if (!isSecrets(parsed)) throw new SecretsCorruptError(filePath);
    return parsed;
  };

  const writeSecrets = async (secrets: Secrets): Promise<void> => {
    ensureAvailable();

    const encrypted = await backend.encryptStringAsync(JSON.stringify(secrets));
    const temporaryPath = `${filePath}.tmp`;
    await mkdir(dirname(filePath), { recursive: true });
    try {
      await writeFile(temporaryPath, encrypted, { mode: 0o600 });
      await chmod(temporaryPath, 0o600);
      await rename(temporaryPath, filePath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  };

  // Two overlapping set/delete calls would otherwise both read the same file and the
  // later rename would drop the other key. Every async mutation runs through this queue.
  let writeQueue: Promise<void> = Promise.resolve();
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = writeQueue.then(work, work);
    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    status: currentStatus,
    available: () => currentStatus().mode === 'safeStorage',
    read,
    write,
    get: (key) => read()[key],
    set: (key, value) => {
      const secrets = read();
      secrets[key] = value;
      write(secrets);
    },
    delete: (key) => {
      const secrets = read();
      if (!(key in secrets)) return;
      delete secrets[key];
      write(secrets);
    },
    readAsync,
    writeAsync: (secrets) => enqueue(() => writeSecrets(secrets)),
    getAsync: async (key) => (await readAsync())[key],
    setAsync: (key, value) =>
      enqueue(async () => {
        const secrets = await readAsync();
        secrets[key] = value;
        await writeSecrets(secrets);
      }),
    deleteAsync: (key) =>
      enqueue(async () => {
        const secrets = await readAsync();
        if (!(key in secrets)) return;
        delete secrets[key];
        await writeSecrets(secrets);
      }),
  };
}
