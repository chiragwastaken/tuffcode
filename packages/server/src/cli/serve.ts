import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PairCreateResultSchema, type PairCreateResult } from '@tuffcode/contracts';
import { serverJsonPath } from '@tuffcode/shared';
import { startServer, type RunningServer } from '../server.js';

export interface ServeOptions {
  readonly port: number;
  readonly bind: string;
  readonly publicUrl: string | undefined;
  readonly allowInsecureLan: boolean;
  readonly json: boolean;
}

export interface ServeIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface ServeDeps {
  readonly io: ServeIo;
  /** Tests abort this instead of sending a process signal. */
  readonly signal?: AbortSignal;
}

export interface ServeAnnouncement {
  readonly loopbackPort: number;
  readonly remotePort: number;
  readonly bind: string;
  readonly pairingUrl: string | null;
  readonly code: string | null;
  readonly expiresAt: string | null;
  readonly pairingError: string | null;
}

function errorOf(body: unknown): { code: string; message: string } | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const code = 'error' in body && typeof body.error === 'string' ? body.error : 'pairing-failed';
  const message =
    'message' in body && typeof body.message === 'string'
      ? body.message
      : 'the server refused to mint a code';
  return { code, message };
}

/**
 * The pairing URL points at the web app, so the remote listener needs its files. They
 * sit beside the packaged CLI (`resources/server` next to `resources/web`) or at the
 * workspace path when the bundle runs from `packages/server/dist`.
 */
function resolveWebAssets(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, '..', 'web'), join(here, '..', '..', '..', 'apps', 'web', 'dist')];
  return candidates.find((candidate) => existsSync(join(candidate, 'index.html')));
}

async function mintPairingCode(loopbackPort: number, token: string): Promise<PairCreateResult> {
  const response = await fetch(`http://127.0.0.1:${loopbackPort}/pair/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const error = errorOf(body);
    throw new Error(`${error?.code ?? 'pairing-failed'}: ${error?.message ?? response.statusText}`);
  }
  return PairCreateResultSchema.parse(body);
}

/** The pid in an existing server.json when that process is still alive. */
function liveServerOwner(file: string): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  if (!('pid' in parsed) || typeof parsed.pid !== 'number') return undefined;
  if (parsed.pid === process.pid) return undefined;
  try {
    process.kill(parsed.pid, 0);
    return parsed.pid;
  } catch {
    return undefined;
  }
}

function waitForShutdown(signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal.aborted) {
    resolve();
    return promise;
  }
  signal.addEventListener('abort', () => resolve(), { once: true });
  return promise;
}

/**
 * Headless half of the CLI: boots the real server with remote access on the requested
 * interface, writes `server.json` (including the remote port), mints one pairing code
 * over loopback, prints the pairing URL, and serves until the signal arrives.
 */
export async function serveCommand(options: ServeOptions, deps: ServeDeps): Promise<number> {
  const { io } = deps;
  // server.json and the database are one user's state. Two servers would share the
  // bearer token and run migrations against the same file, so an owner that is still
  // alive wins and the headless command refuses instead of overwriting it.
  const owner = liveServerOwner(serverJsonPath());
  if (owner !== undefined) {
    io.stderr(
      `error: another Tuffcode server (pid ${owner}) owns ${serverJsonPath()}. Close it before running serve, or point TUFFCODE_HOME at a separate directory.\n`,
    );
    return 1;
  }
  const publicUrl = options.publicUrl ?? '';
  let running: RunningServer;
  try {
    running = await startServer({
      webRoot: process.env['TUFFCODE_WEB_ROOT'] ?? resolveWebAssets(),
      remoteOverrides: {
        enabled: true,
        bindHost: options.bind,
        port: options.port,
        publicUrl,
        // The user declared this public address for this server, so the web app served
        // from it may open the socket. Nothing beyond that address is added.
        allowedOrigins: options.publicUrl === undefined ? [] : [options.publicUrl],
        allowInsecureLan: options.allowInsecureLan,
      },
    });
  } catch (error) {
    io.stderr(
      `error: the server did not start: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  if (running.remotePort === undefined) {
    io.stderr(
      `error: the remote listener did not open on ${options.bind}:${options.port}. Another process may hold that port.\n`,
    );
    await running.close();
    return 1;
  }

  let pairing: PairCreateResult | null = null;
  let pairingError: string | null = null;
  try {
    pairing = await mintPairingCode(running.port, running.token);
  } catch (error) {
    pairingError = error instanceof Error ? error.message : String(error);
  }

  const announcement: ServeAnnouncement = {
    loopbackPort: running.port,
    remotePort: running.remotePort,
    bind: options.bind,
    pairingUrl: pairing?.url ?? null,
    code: pairing?.code ?? null,
    expiresAt: pairing?.expiresAt ?? null,
    pairingError,
  };

  if (options.json) {
    io.stdout(`${JSON.stringify(announcement)}\n`);
  } else {
    io.stdout(`tuffcode serve\n`);
    io.stdout(`  desktop listener  http://127.0.0.1:${announcement.loopbackPort}\n`);
    io.stdout(`  remote listener   ${announcement.bind}:${announcement.remotePort}\n`);
    if (pairing !== null) {
      io.stdout(`  pairing url       ${pairing.url}\n`);
      io.stdout(`  pairing code      ${pairing.code} (expires ${pairing.expiresAt})\n`);
    }
  }
  if (pairingError !== null) {
    io.stderr(
      `warning: no pairing URL was minted (${pairingError}). Pass --public-url with the address a peer can reach, then run the command again.\n`,
    );
  }
  if (!options.json) io.stdout('  press Ctrl+C to stop\n');

  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  if (deps.signal === undefined) {
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }
  try {
    await waitForShutdown(deps.signal ?? controller.signal);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await running.close();
  }
  return 0;
}
