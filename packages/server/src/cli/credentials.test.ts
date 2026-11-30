import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { remoteCredentialsPath, type RemoteCredentialStore } from '@tuffcode/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempEnv, type TempEnv } from '../test-support.js';
import {
  CredentialFallbackError,
  createFileCredentialStore,
  selectCredentialStore,
} from './credentials.js';

let env: TempEnv | undefined;

afterEach(() => {
  env?.dispose();
  env = undefined;
});

/** The temp root is the simulated profile, so a Windows fallback stays user scoped. */
function userScopedEnv(root: string): NodeJS.ProcessEnv {
  return { ...process.env, USERPROFILE: root };
}

function memoryStore(): RemoteCredentialStore {
  return { get: () => undefined, set: () => undefined };
}

const WINDOWS_FILE = 'C:\\Users\\ada\\.tuffcode\\remote-credentials.json';
const WINDOWS_ENV: NodeJS.ProcessEnv = {
  USERPROFILE: 'C:\\Users\\ada',
  APPDATA: 'C:\\Users\\ada\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local',
};

describe('file credential store', () => {
  it('writes a 0600 file keyed by peer origin', () => {
    env = createTempEnv();
    const store = createFileCredentialStore({ env: userScopedEnv(env.root) });
    store.set('http://192.168.1.20:4310', 'a'.repeat(64));

    expect(store.get('http://192.168.1.20:4310')).toBe('a'.repeat(64));
    expect(store.get('http://other.test:4310')).toBeUndefined();
    const raw = readFileSync(store.file, 'utf8');
    expect(raw).toContain('192.168.1.20:4310');
    if (process.platform !== 'win32') {
      expect(statSync(store.file).mode & 0o777).toBe(0o600);
    }

    const reopened = createFileCredentialStore({
      file: store.file,
      env: userScopedEnv(env.root),
    });
    expect(reopened.get('http://192.168.1.20:4310')).toBe('a'.repeat(64));
  });

  it('treats a corrupt file as empty so a fresh pairing still works', () => {
    env = createTempEnv();
    const store = createFileCredentialStore({ env: userScopedEnv(env.root) });
    store.set('http://peer.test:4310', 'b'.repeat(64));
    // Overwrite through the same path with a value no reader can parse.
    writeFileSync(store.file, '{not json', 'utf8');
    expect(store.get('http://peer.test:4310')).toBeUndefined();
  });
});

describe('credential selection', () => {
  it('prefers safeStorage over the plaintext file', () => {
    const safeStorage = memoryStore();
    const selection = selectCredentialStore({
      safeStorage,
      file: WINDOWS_FILE,
      platform: 'win32',
      env: WINDOWS_ENV,
    });

    expect(selection.store).toBe(safeStorage);
    expect(selection.warning).toBeNull();
  });

  it('names the Windows profile ACL, not a POSIX mode, when safeStorage is unavailable', () => {
    const selection = selectCredentialStore({
      safeStorage: undefined,
      file: WINDOWS_FILE,
      platform: 'win32',
      env: WINDOWS_ENV,
    });

    expect(selection.warning).toContain('per-user profile directory ACL');
    expect(selection.warning).toContain(WINDOWS_FILE);
    expect(selection.warning).not.toContain('0600');
  });

  it('refuses a Windows fallback outside the user profile', () => {
    expect(() =>
      selectCredentialStore({
        safeStorage: undefined,
        file: 'C:\\ProgramData\\Tuffcode\\remote-credentials.json',
        platform: 'win32',
        env: WINDOWS_ENV,
      }),
    ).toThrow(CredentialFallbackError);
  });

  it('reports the POSIX mode and path when safeStorage is unavailable', () => {
    env = createTempEnv();
    const selection = selectCredentialStore({ safeStorage: undefined, platform: 'linux' });

    expect(selection.warning).toContain(remoteCredentialsPath());
    expect(selection.warning).toContain('mode 0600');
  });
});
