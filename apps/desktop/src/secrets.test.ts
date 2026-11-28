import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSecretStore, SecretsCorruptError, SecretsUnavailableError } from './secrets';

const safeStorageMock = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn<() => boolean>(),
  getSelectedStorageBackend: vi.fn<() => string>(),
  encryptString: vi.fn<(value: string) => Buffer>(),
  decryptString: vi.fn<(value: Buffer) => string>(),
}));

vi.mock('electron', () => ({ safeStorage: safeStorageMock }));

const directories: string[] = [];

function temporaryStorePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'tuffcode-secrets-'));
  directories.push(directory);
  return join(directory, 'secrets.bin');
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
});

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('createSecretStore', () => {
  it('refuses to write when OS encryption is unavailable', () => {
    safeStorageMock.isEncryptionAvailable.mockReturnValue(false);
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath });

    expect(store.available()).toBe(false);
    expect(store.status()).toMatchObject({ available: false, backend: 'gnome_libsecret' });
    expect(() => store.write({ openai: 'sk-test' })).toThrow(SecretsUnavailableError);
    expect(() => store.write({ openai: 'sk-test' })).toThrow(/gnome_libsecret/);
    expect(() => store.write({ openai: 'sk-test' })).toThrow(/Start and unlock a keyring/);
    expect(existsSync(filePath)).toBe(false);
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
  });

  it('refuses the basic_text backend even when encryption reports available', () => {
    safeStorageMock.getSelectedStorageBackend.mockReturnValue('basic_text');
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath });

    expect(store.available()).toBe(false);
    expect(store.status()).toMatchObject({ available: false, backend: 'basic_text' });
    expect(store.status().error).toMatch(/basic_text/);
    expect(store.status().error).toMatch(/Start and unlock a keyring/);
    expect(() => store.write({ openai: 'sk-test' })).toThrow(/basic_text/);
    expect(existsSync(filePath)).toBe(false);
    expect(safeStorageMock.encryptString).not.toHaveBeenCalled();
  });

  it('refuses to read a basic_text store that already has a file', () => {
    const filePath = temporaryStorePath();
    createSecretStore({ filePath }).write({ openai: 'sk-test' });

    safeStorageMock.getSelectedStorageBackend.mockReturnValue('basic_text');
    const store = createSecretStore({ filePath });
    expect(() => store.read()).toThrow(/basic_text/);
  });

  it.each(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6', 'unknown'])(
    'accepts the %s backend when encryption is available',
    (backend) => {
      safeStorageMock.getSelectedStorageBackend.mockReturnValue(backend);
      const store = createSecretStore({ filePath: temporaryStorePath() });
      expect(store.status()).toEqual({ available: true, backend, error: null });
    },
  );

  it('reads the selected backend once per store', () => {
    safeStorageMock.getSelectedStorageBackend.mockClear();
    const store = createSecretStore({ filePath: temporaryStorePath() });
    expect(safeStorageMock.getSelectedStorageBackend).toHaveBeenCalledTimes(1);

    safeStorageMock.getSelectedStorageBackend.mockReturnValue('basic_text');
    expect(store.status()).toEqual({ available: true, backend: 'gnome_libsecret', error: null });
  });

  it('encrypts the payload instead of writing plaintext', () => {
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath });

    store.write({ openai: 'sk-test' });

    const onDisk = readFileSync(filePath, 'utf8');
    expect(onDisk).not.toContain('sk-test');
    expect(store.read()).toEqual({ openai: 'sk-test' });
  });

  it('returns an empty store when no file exists yet', () => {
    const store = createSecretStore({ filePath: temporaryStorePath() });
    expect(store.read()).toEqual({});
    expect(store.get('openai')).toBeUndefined();
  });

  it('refuses to read when encryption is unavailable and a file exists', () => {
    const filePath = temporaryStorePath();
    const store = createSecretStore({ filePath });
    store.write({ openai: 'sk-test' });

    safeStorageMock.isEncryptionAvailable.mockReturnValue(false);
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
