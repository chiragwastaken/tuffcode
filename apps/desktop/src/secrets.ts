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
import { secretsPath } from '@tuffcode/shared';

export type Secrets = Record<string, string>;

const KEYRING_REMEDY =
  process.platform === 'linux'
    ? 'Start and unlock a keyring (gnome-keyring or KWallet), then restart Tuffcode.'
    : 'Unlock the OS credential store, then restart Tuffcode.';

function unavailableMessage(backend: string): string {
  if (backend === 'basic_text') {
    return `The secret backend is "${backend}", which does not protect secrets. ${KEYRING_REMEDY}`;
  }
  return `The secret backend "${backend}" cannot encrypt secrets. ${KEYRING_REMEDY}`;
}

export class SecretsUnavailableError extends Error {
  readonly backend: string;

  constructor(backend: string) {
    super(unavailableMessage(backend));
    this.name = 'SecretsUnavailableError';
    this.backend = backend;
  }
}

/** What the renderer needs to explain a disabled secret store. Never contains a secret. */
export interface SecretStatus {
  available: boolean;
  backend: string;
  /** The user-facing remedy when unavailable, or null when secrets work. */
  error: string | null;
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
}

export interface SecretStore {
  status(): SecretStatus;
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
  // Read once: safeStorage selects the backend for the life of the process.
  const selectedBackend = backend.getSelectedStorageBackend();

  const status = (): SecretStatus => {
    const available = backend.isEncryptionAvailable() && selectedBackend !== 'basic_text';
    return {
      available,
      backend: selectedBackend,
      error: available ? null : unavailableMessage(selectedBackend),
    };
  };

  const ensureAvailable = (): void => {
    if (!status().available) throw new SecretsUnavailableError(selectedBackend);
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
    status,
    available: () => status().available,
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
