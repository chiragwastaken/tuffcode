import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encryptedRemoteCredentialsPath, type RemoteCredentialStore } from '@tuffcode/shared';
import { createSecretStore } from './secrets';

/** The two argv commands the installed binary answers before any window exists. */
const CLI_COMMANDS: Readonly<Record<string, true>> = {
  connect: true,
  serve: true,
};

/**
 * The arguments after the executable (and, when unpackaged, after the app path) when
 * the first one names a CLI command. Electron keeps its own switches in `argv`, so
 * only an exact command name in that position switches the process into CLI mode.
 */
export function cliInvocation(argv: readonly string[], packaged: boolean): string[] | undefined {
  // Electron keeps Chromium switches in argv ahead of the app path, so skip them
  // before locating the first user argument.
  let start = 1;
  while (start < argv.length && argv[start]?.startsWith('-') === true) start += 1;
  if (!packaged) start += 1;
  const command = argv[start];
  if (command === undefined || !Object.hasOwn(CLI_COMMANDS, command)) return undefined;
  return argv.slice(start);
}

/**
 * Linux without a display cannot start Electron's event loop at all, so CLI mode
 * re-execs the same binary as Node before the loop begins. Windows and macOS always
 * have a desktop session for an installed app.
 */
export function requiresNodeReExec(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform !== 'linux') return false;
  return (env['DISPLAY']?.length ?? 0) === 0 && (env['WAYLAND_DISPLAY']?.length ?? 0) === 0;
}

/**
 * `connect` runs inside Electron so safeStorage can seal the session credential, but
 * only where Electron can start. A displayless Linux host re-execs as Node instead,
 * which has no keyring to seal with and stores the credential in the 0600 file.
 */
export function shouldRunCliInProcess(
  command: string | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): boolean {
  if (command !== 'connect') return false;
  return !requiresNodeReExec(platform, env);
}

export interface CliEntryOptions {
  /** Value of `TUFFCODE_CLI_ENTRY`, if set. */
  envEntry?: string | undefined;
  packaged: boolean;
  resourcesPath: string;
  appPath: string;
}

/**
 * Resolution order mirrors `resolveServerEntry`: explicit env override, the packaged
 * `resources/server/cli.js`, then the workspace build.
 */
export function resolveCliEntry(options: CliEntryOptions): string {
  const envEntry = options.envEntry?.trim();
  if (envEntry !== undefined && envEntry.length > 0) return resolve(envEntry);
  if (options.packaged) return join(options.resourcesPath, 'server', 'cli.js');
  return resolve(options.appPath, '../../packages/server/dist/cli.js');
}

interface CliModule {
  runCli(
    argv: readonly string[],
    deps?: {
      io?: { stdout(text: string): void; stderr(text: string): void };
      credentials?: RemoteCredentialStore;
    },
  ): Promise<number>;
}

export interface RunCliInProcessOptions {
  entry: string;
  argv: readonly string[];
  io: { stdout(text: string): void; stderr(text: string): void };
  credentials?: RemoteCredentialStore;
}

/**
 * `connect` runs in the Electron main process so the session credential can be sealed
 * with safeStorage. The module is the same bundle the terminal runs, loaded by path so
 * the main bundle does not carry a second copy of the server.
 */
export async function runCliInProcess(options: RunCliInProcessOptions): Promise<number> {
  // The bundle is ours and its exported surface is the `runCli` above.
  const module = (await import(pathToFileURL(options.entry).href)) as CliModule;
  return module.runCli(options.argv, { io: options.io, credentials: options.credentials });
}

export interface SpawnCliOptions {
  entry: string;
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
}

export interface CliChild {
  readonly exited: Promise<number>;
  kill(): void;
}

/**
 * `serve` must survive without a display and must not be tied to the Electron app
 * lifecycle, so it runs as plain Node under the same binary. `ELECTRON_RUN_AS_NODE`
 * makes the installed executable behave as Node and keeps one install.
 */
export function spawnCli(options: SpawnCliOptions): CliChild {
  const child = spawn(process.execPath, [options.entry, ...options.argv], {
    env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
    windowsHide: false,
  });
  const { promise, resolve: settle } = Promise.withResolvers<number>();
  child.once('error', (error) => {
    process.stderr.write(`error: cannot start ${options.entry}: ${error.message}\n`);
    settle(1);
  });
  child.once('exit', (code) => settle(code ?? 1));
  return {
    exited: promise,
    kill: () => {
      child.kill();
    },
  };
}

/**
 * safeStorage-backed credential store for the in-process `connect`. Undefined when the
 * OS keyring is unreachable, which leaves the CLI on its 0600 plaintext fallback.
 */
export function createSafeStorageCredentials(): RemoteCredentialStore | undefined {
  const secrets = createSecretStore({ filePath: encryptedRemoteCredentialsPath() });
  if (!secrets.available()) return undefined;
  return {
    get: (origin) => {
      try {
        return secrets.get(origin);
      } catch {
        // A corrupt file must not block a fresh pairing.
        return undefined;
      }
    },
    set: (origin, token) => {
      secrets.set(origin, token);
    },
  };
}
