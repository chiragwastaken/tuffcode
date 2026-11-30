import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSecretStore,
  secretStorageDiagnostic,
  SecretsCorruptError,
  SecretsUnavailableError,
  type SecretStoreOptions,
} from './secrets';

const safeStorageMock = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn<() => boolean>(),
  getSelectedStorageBackend: vi.fn<() => string>(),
  encryptString: vi.fn<(value: string) => Buffer>(),
  decryptString: vi.fn<(value: Buffer) => string>(),
  encryptStringAsync: vi.fn<(value: string) => Promise<Buffer>>(),
  decryptStringAsync:
    vi.fn<(value: Buffer) => Promise<{ shouldReEncrypt: boolean; result: string }>>(),
}));

vi.mock('electron', () => ({ safeStorage: safeStorageMock }));

const directories: string[] = [];

function temporaryStorePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'tuffcode-secrets-'));
  directories.push(directory);
  return join(directory, 'secrets.bin');
}

type TestBackend = NonNullable<SecretStoreOptions['backend']>;

/**
 * A backend injected directly, so the expectations do not depend on the host platform's
 * safeStorage backend. The production wrapper reports `os` off Linux; this helper lets a
 * test ask for `basic_text` or `dpapi` on any host.
 */
function backendWith(name: string, available = true): TestBackend {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => name,
    encryptString: (value) => safeStorageMock.encryptString(value),
    decryptString: (value) => safeStorageMock.decryptString(value),
    encryptStringAsync: (value) => safeStorageMock.encryptStringAsync(value),
    decryptStringAsync: (value) => safeStorageMock.decryptStringAsync(value),
  };
}

beforeEach(() => {
  safeStorageMock.isEncryptionAvailable.mockReturnValue(true);
  safeStorageMock.getSelectedStorageBackend.mockReturnValue('gnome_libsecret');
  safeStorageMock.encryptString.mockImplementation((value: string) =>
    Buffer.from(`encrypted:${Buffer.from(value, 'utf8').toString('base64')}`, 'utf8'),
  );
  safeStorageMock.decryptString.mockImplementation((value: Buffer) =>
    Buffer.from(value.toString('utf8').replace(/^encrypted:/, ''), 'base64').toString('utf8'),
  );
  safeStorageMock.encryptStringAsync.mockImplementation(async (value: string) =>
    safeStorageMock.encryptString(value),
  );
  safeStorageMock.decryptStringAsync.mockImplementation(async (value: Buffer) => ({
    shouldReEncrypt: false,
    result: safeStorageMock.decryptString(value),
  }));
});

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The cause and remedy each platform names. `secretStorageDiagnostic` falls through
 * to the Windows sentence for anything other than linux or darwin, so the lookup
 * below mirrors that branch instead of assuming linux.
 */
const platformDetail = {
  linux: {
    cause: 'no unlocked login keyring',
    remedy: 'Unlock your login keyring in GNOME Keyring or KWallet',
  },
  darwin: {
    cause: 'the macOS Keychain is unavailable',
    remedy: 'Unlock the login keychain in Keychain Access',
  },
  win32: {
    cause: 'Windows credential encryption (DPAPI) is unavailable',
    remedy: 'Sign in to Windows with your own user profile',
  },
} as const;

const platforms = ['linux', 'darwin', 'win32'] as const;

describe('createSecretStore', () => {
  it('refuses to write when OS encryption is unavailable', () => {
    const filePath = temporaryStorePath();
    const store = createSecretStore({
      filePath,
      backend: backendWith('gnome_libsecret', false),
      platform: 'linux',
    });

    expect(store.available()).toBe(false);
    expect(store.status()).toMatchObject({
      mode: 'unavailable',
      backend: 'gnome_libsecret',
      encryptionAvailable: false,
    });
    expect(() => store.write({ openai: 'sk-test' })).toThrow(SecretsUnavailableError);
    expect(() => store.write({ openai: 'sk-test' })).toThrow(/gnome_libsecret/);
    expect(() => store.write({ openai: 'sk-test' })).toThrow(/cannot store keys/);
    expect(() => store.write({ openai: 'sk-test' })).toThrow(/unlock/i);
    expect(existsSync(filePath)).toBe(false);
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
  });

  it('refuses the basic_text backend even when encryption reports available', () => {
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath, backend: backendWith('basic_text') });

    expect(store.available()).toBe(false);
    expect(store.status()).toMatchObject({
      mode: 'unavailable',
      backend: 'basic_text',
      encryptionAvailable: false,
    });
    expect(store.status().detail).toMatch(/basic_text/);
    expect(store.status().detail).toMatch(/does not protect secrets/);
    expect(store.status().detail).toMatch(/unlock/i);
    expect(() => store.write({ openai: 'sk-test' })).toThrow(/basic_text/);
    expect(existsSync(filePath)).toBe(false);
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
  });

  it('refuses to read a basic_text store that already has a file', () => {
    const filePath = temporaryStorePath();
    createSecretStore({ filePath, backend: backendWith('gnome_libsecret') }).write({
      openai: 'sk-test',
    });

    const store = createSecretStore({ filePath, backend: backendWith('basic_text') });
    expect(() => store.read()).toThrow(/basic_text/);
  });

  it.each(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6', 'unknown'])(
    'accepts the %s backend when encryption is available',
    (backend) => {
      const store = createSecretStore({
        filePath: temporaryStorePath(),
        backend: backendWith(backend),
      });
      expect(store.status()).toEqual({
        mode: 'safeStorage',
        backend,
        encryptionAvailable: true,
        detail: null,
      });
    },
  );

  it('allows a win32 backend and a missing backend name', () => {
    for (const backend of ['dpapi', '']) {
      const store = createSecretStore({
        filePath: temporaryStorePath(),
        backend: backendWith(backend),
      });
      expect(store.status()).toEqual({
        mode: 'safeStorage',
        backend,
        encryptionAvailable: true,
        detail: null,
      });
      expect(store.available()).toBe(true);
    }
  });

  it('reads the selected backend once per store', () => {
    const getSelectedStorageBackend = vi.fn(() => 'gnome_libsecret');
    const store = createSecretStore({
      filePath: temporaryStorePath(),
      backend: { ...backendWith('gnome_libsecret'), getSelectedStorageBackend },
    });
    expect(getSelectedStorageBackend).toHaveBeenCalledTimes(1);

    getSelectedStorageBackend.mockReturnValue('basic_text');
    expect(store.status()).toEqual({
      mode: 'safeStorage',
      backend: 'gnome_libsecret',
      encryptionAvailable: true,
      detail: null,
    });
  });

  it.each(platforms)('names the unavailable %s store, the fix, and the env way out', (platform) => {
    safeStorageMock.isEncryptionAvailable.mockReturnValue(false);
    safeStorageMock.getSelectedStorageBackend.mockReturnValue('gnome_libsecret');
    const filePath = temporaryStorePath();
    const store = createSecretStore({
      filePath,
      platform,
      backend: backendWith('gnome_libsecret', false),
    });
    const expected = platformDetail[platform];

    expect(store.status()).toMatchObject({
      mode: 'unavailable',
      backend: 'gnome_libsecret',
      encryptionAvailable: false,
    });
    expect(store.status().detail).toContain(expected.cause);
    expect(store.status().detail).toContain(expected.remedy);
    let message = '';
    try {
      store.write({ openai: 'sk-test' });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('cannot store keys');
    expect(message).toContain(expected.cause);
    expect(message).toContain(expected.remedy);
    expect(message).toContain('gnome_libsecret');
    expect(message).toContain('TUFFCODE_SECRETS_BACKEND=env');
    expect(message).not.toContain('sk-test');
    for (const other of platforms) {
      if (other !== platform) expect(message).not.toContain(platformDetail[other].cause);
    }
    expect(existsSync(filePath)).toBe(false);
  });

  it('names the running platform store when no platform is injected', () => {
    safeStorageMock.isEncryptionAvailable.mockReturnValue(false);
    safeStorageMock.getSelectedStorageBackend.mockReturnValue('gnome_libsecret');
    const store = createSecretStore({
      filePath: temporaryStorePath(),
      backend: backendWith('gnome_libsecret', false),
    });
    const expected =
      process.platform === 'linux' || process.platform === 'darwin'
        ? platformDetail[process.platform]
        : platformDetail.win32;

    expect(store.status().detail).toContain(expected.cause);
    expect(store.status().detail).toContain(expected.remedy);
  });

  it('keeps the encryption result when the backend cannot be read', () => {
    const store = createSecretStore({
      filePath: temporaryStorePath(),
      backend: {
        ...backendWith('gnome_libsecret'),
        getSelectedStorageBackend: () => {
          throw new Error('not supported here');
        },
      },
    });

    expect(store.status()).toMatchObject({
      mode: 'safeStorage',
      backend: 'unknown',
      encryptionAvailable: true,
    });
  });

  it('reports env mode even when the keyring is locked', () => {
    safeStorageMock.isEncryptionAvailable.mockReturnValue(false);
    process.env['TUFFCODE_SECRETS_BACKEND'] = 'env';
    try {
      const store = createSecretStore({
        filePath: temporaryStorePath(),
        backend: backendWith('basic_text', false),
      });

      expect(store.status()).toMatchObject({
        mode: 'env',
        backend: 'basic_text',
        encryptionAvailable: false,
      });
      expect(store.status().detail).toContain('TUFFCODE_SECRETS_BACKEND=env');
    } finally {
      delete process.env['TUFFCODE_SECRETS_BACKEND'];
    }
  });

  it('names the platform store in the diagnostic', () => {
    const status = { backend: 'unknown', encryptionAvailable: false };
    expect(secretStorageDiagnostic(status, 'darwin')).toContain('macOS Keychain');
    expect(secretStorageDiagnostic(status, 'win32')).toContain('DPAPI');
    expect(secretStorageDiagnostic(status, 'linux')).toContain('GNOME Keyring');
  });

  it('encrypts the payload instead of writing plaintext', () => {
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath });

    store.write({ openai: 'sk-test' });

    const onDisk = readFileSync(filePath, 'utf8');
    expect(onDisk).not.toContain('sk-test');
    expect(store.read()).toEqual({ openai: 'sk-test' });
  });

  it('uses the async encryption APIs for async reads and writes', async () => {
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath });

    await store.writeAsync({ openai: 'sk-test' });
    expect(safeStorageMock.encryptStringAsync).toHaveBeenCalledTimes(1);
    expect(existsSync(filePath)).toBe(true);

    await expect(store.readAsync()).resolves.toEqual({ openai: 'sk-test' });
    expect(safeStorageMock.decryptStringAsync).toHaveBeenCalledTimes(1);
  });

  it('serializes overlapping async sets so both keys persist', async () => {
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath });
    const gate = Promise.withResolvers<void>();
    let writes = 0;
    safeStorageMock.encryptStringAsync.mockImplementation(async (value: string) => {
      writes += 1;
      if (writes === 1) await gate.promise;
      return safeStorageMock.encryptString(value);
    });

    const first = store.setAsync('openai', 'sk-a');
    const second = store.setAsync('anthropic', 'sk-b');
    await Promise.resolve();
    gate.resolve();
    await Promise.all([first, second]);

    await expect(store.readAsync()).resolves.toEqual({
      openai: 'sk-a',
      anthropic: 'sk-b',
    });
  });

  it('refuses an async write on basic_text without encrypting', async () => {
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath, backend: backendWith('basic_text') });

    await expect(store.writeAsync({ openai: 'sk-test' })).rejects.toThrow(/basic_text/);
    expect(safeStorageMock.encryptStringAsync).not.toHaveBeenCalled();
    expect(existsSync(filePath)).toBe(false);
  });

  it('returns an empty store when no file exists yet', () => {
    const store = createSecretStore({ filePath: temporaryStorePath() });
    expect(store.read()).toEqual({});
    expect(store.get('openai')).toBeUndefined();
  });

  it('refuses to read when encryption is unavailable and a file exists', () => {
    const filePath = temporaryStorePath();
    createSecretStore({ filePath, backend: backendWith('gnome_libsecret') }).write({
      openai: 'sk-test',
    });

    const store = createSecretStore({ filePath, backend: backendWith('gnome_libsecret', false) });
    expect(() => store.read()).toThrow(SecretsUnavailableError);
    expect(() => store.read()).toThrow(/gnome_libsecret/);
  });

  it('reports corrupt payloads instead of returning garbage', () => {
    const filePath = temporaryStorePath();
    writeFileSync(filePath, 'not encrypted at all', 'utf8');
    safeStorageMock.decryptString.mockReturnValue('{"openai":42}');

    expect(() => createSecretStore({ filePath }).read()).toThrow(SecretsCorruptError);
  });
});
