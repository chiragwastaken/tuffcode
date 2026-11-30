import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, win32 } from 'node:path';
import { remoteCredentialsPath, type RemoteCredentialStore } from '@tuffcode/shared';

interface CredentialFile {
  version: 1;
  /** Peer origin to session token. The value is a credential and is never logged. */
  credentials: Record<string, string>;
}

/** What actually protects a plaintext credential file on this host. */
export type FileProtection =
  | { readonly kind: 'posix-mode'; readonly file: string; readonly mode: number }
  | { readonly kind: 'windows-acl'; readonly file: string; readonly directory: string };

export interface FileCredentialStore extends RemoteCredentialStore {
  readonly file: string;
  readonly protection: FileProtection;
}

export class CredentialFallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialFallbackError';
  }
}

const POSIX_MODE = 0o600;

function readFile(file: string): CredentialFile {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return { version: 1, credentials: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return { version: 1, credentials: {} };
    const credentials = (parsed as Record<string, unknown>)['credentials'];
    if (typeof credentials !== 'object' || credentials === null) {
      return { version: 1, credentials: {} };
    }
    const entries: Record<string, string> = {};
    for (const [origin, token] of Object.entries(credentials)) {
      if (typeof token === 'string' && token.length > 0) entries[origin] = token;
    }
    return { version: 1, credentials: entries };
  } catch {
    // A corrupt file must not block a fresh pairing, so it is treated as empty.
    return { version: 1, credentials: {} };
  }
}

function windowsUserRoots(env: NodeJS.ProcessEnv): string[] {
  return [env['USERPROFILE'], env['APPDATA'], env['LOCALAPPDATA']]
    .map((value) => value?.trim())
    .filter((value): value is string => value !== undefined && value.length > 0);
}

function isUnder(root: string, target: string): boolean {
  const base = win32.resolve(root).toLowerCase();
  const child = win32.resolve(target).toLowerCase();
  const relativePath = win32.relative(base, child);
  return relativePath === '' || (!relativePath.startsWith('..') && !win32.isAbsolute(relativePath));
}

/**
 * Says what protects the plaintext file, and refuses a location no user ACL covers.
 * POSIX relies on the 0600 mode, which is tightened here if an older file was wider.
 * Windows has no POSIX modes, so it relies on the per-user profile directory ACL and
 * the fallback is refused outside USERPROFILE, APPDATA and LOCALAPPDATA.
 */
export function ensureFileProtection(
  file: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): FileProtection {
  if (platform !== 'win32') {
    try {
      chmodSync(file, POSIX_MODE);
    } catch {
      // Missing file is expected before the first write; the write sets the mode.
    }
    let mode = POSIX_MODE;
    try {
      mode = statSync(file).mode & 0o777;
    } catch {
      mode = POSIX_MODE;
    }
    if (mode !== POSIX_MODE) {
      throw new CredentialFallbackError(
        `refusing to use the credential file at ${file}: its mode is ${mode.toString(8)} and it could not be tightened to 0600`,
      );
    }
    return { kind: 'posix-mode', file, mode };
  }

  const directory = win32.dirname(file);
  const roots = windowsUserRoots(env);
  if (roots.length === 0) {
    throw new CredentialFallbackError(
      `refusing to store a session credential in plain text at ${file}: the user profile is unknown (USERPROFILE, APPDATA and LOCALAPPDATA are unset), so no per-user ACL protects it. Run the desktop app so safeStorage can encrypt the credential`,
    );
  }
  if (!roots.some((root) => isUnder(root, directory))) {
    throw new CredentialFallbackError(
      `refusing to store a session credential in plain text at ${file}: ${directory} is outside the user profile (USERPROFILE, APPDATA, LOCALAPPDATA), so no per-user ACL protects it. Point TUFFCODE_HOME at a directory under your profile or run the desktop app so safeStorage can encrypt the credential`,
    );
  }
  return { kind: 'windows-acl', file, directory };
}

/** The warning `connect` prints when it has to fall back to the plaintext file. */
export function fallbackWarning(protection: FileProtection): string {
  if (protection.kind === 'windows-acl') {
    return `OS credential encryption is unavailable, so the session credential will be stored in plain text at ${protection.file}; Windows does not enforce POSIX file modes, so its protection is the per-user profile directory ACL on ${protection.directory}`;
  }
  return `OS credential encryption is unavailable, so the session credential will be stored in plain text at ${protection.file} with mode ${protection.mode.toString(8).padStart(4, '0')}`;
}

export interface FileCredentialOptions {
  readonly file?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

export function createFileCredentialStore(
  options: FileCredentialOptions = {},
): FileCredentialStore {
  const file = options.file ?? remoteCredentialsPath();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const protection = ensureFileProtection(file, platform, env);
  return {
    file,
    protection,
    get: (origin) => readFile(file).credentials[origin],
    set: (origin, token) => {
      const current = readFile(file);
      current.credentials[origin] = token;
      const temporary = `${file}.tmp`;
      mkdirSync(dirname(file), { recursive: true });
      try {
        writeFileSync(temporary, JSON.stringify(current, null, 2), {
          encoding: 'utf8',
          mode: POSIX_MODE,
        });
        chmodSync(temporary, POSIX_MODE);
        renameSync(temporary, file);
        if (platform !== 'win32') {
          const mode = statSync(file).mode & 0o777;
          if (mode !== POSIX_MODE) {
            throw new Error(`the credential file mode is ${mode.toString(8)}, expected 0600`);
          }
        }
      } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
      }
    },
  };
}

export interface CredentialSelection {
  readonly store: RemoteCredentialStore;
  readonly warning: string | null;
}

/**
 * safeStorage wins whenever the caller has it. The plaintext file is a last resort
 * for a process that cannot reach OS encryption, and its protection is described or
 * refused before anything is written.
 */
export function selectCredentialStore(input: {
  readonly safeStorage: RemoteCredentialStore | undefined;
  readonly file?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}): CredentialSelection {
  if (input.safeStorage !== undefined) return { store: input.safeStorage, warning: null };
  const store = createFileCredentialStore({
    file: input.file,
    platform: input.platform,
    env: input.env,
  });
  return { store, warning: fallbackWarning(store.protection) };
}
