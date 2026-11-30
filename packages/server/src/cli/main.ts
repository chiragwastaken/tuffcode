import type { RemoteCredentialStore } from '@tuffcode/shared';
import { CLI_USAGE, CliUsageError, parseCliArgs, type CliCommand } from './args.js';
import { ConnectError, connectToPeer, type ConnectFailure, type ConnectResult } from './connect.js';
import { selectCredentialStore } from './credentials.js';
import { serveCommand, type ServeIo } from './serve.js';

export type CliIo = ServeIo;

export interface CliDeps {
  /** Injected by tests; the entry point writes to the real streams. */
  readonly io?: CliIo;
  /** Injected by the Electron host so the credential is encrypted with safeStorage. */
  readonly credentials?: RemoteCredentialStore;
  /** Tests abort serve instead of sending a process signal. */
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

const CONNECT_EXIT: Readonly<Record<ConnectFailure, number>> = {
  unreachable: 2,
  'bad-code': 3,
  refused: 3,
  transport: 3,
  origin: 3,
  protocol: 4,
};

function defaultIo(): CliIo {
  return {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  };
}

function summarize(io: CliIo, result: ConnectResult): void {
  const platform = result.platform ?? 'unknown platform';
  const version = result.version === null ? '' : `, version ${result.version}`;
  io.stderr(`connected to ${result.host} (${platform}${version})\n`);
  io.stderr(`paired as ${result.deviceName}\n`);
  io.stderr(`${result.threads.length} thread${result.threads.length === 1 ? '' : 's'}\n`);
  if (result.note !== undefined) io.stderr(`note: ${result.note}\n`);
}

async function runConnect(
  command: Extract<CliCommand, { name: 'connect' }>,
  deps: CliDeps,
  io: CliIo,
): Promise<number> {
  try {
    const selection = selectCredentialStore({ safeStorage: deps.credentials });
    if (selection.warning !== null) io.stderr(`warning: ${selection.warning}\n`);
    const result = await connectToPeer({
      host: command.host,
      code: command.code,
      deviceName: command.deviceName,
      credentials: selection.store,
      fetchImpl: deps.fetchImpl,
      onWarning: (message) => io.stderr(`warning: ${message}\n`),
    });
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    if (!command.json) summarize(io, result);
    return 0;
  } catch (error) {
    if (error instanceof ConnectError) {
      io.stderr(`error: ${error.message}\n`);
      return CONNECT_EXIT[error.kind];
    }
    io.stderr(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/**
 * The terminal entry point. Returns a process exit code instead of exiting so the
 * Electron host can run it in process and keep safeStorage available.
 */
export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIo();
  let command: CliCommand;
  try {
    command = parseCliArgs(argv);
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
    io.stderr(`error: ${error.message}\n\n${CLI_USAGE}\n`);
    return 1;
  }
  if (command.name === 'help') {
    io.stdout(`${CLI_USAGE}\n`);
    return 0;
  }
  if (command.name === 'serve') {
    return serveCommand(command, { io, signal: deps.signal });
  }
  return runConnect(command, deps, io);
}
