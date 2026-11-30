import { PairingCodeSchema } from '@tuffcode/contracts';

/**
 * Argument parsing for the terminal entry point. Nothing here reads a session
 * credential: the only secret a user may pass is the short lived pairing code, and
 * the session token that comes back is stored by `connect` and never accepted again
 * as an argument.
 */
export type CliCommand =
  | {
      readonly name: 'connect';
      readonly host: string;
      readonly code: string | undefined;
      readonly deviceName: string | undefined;
      readonly json: boolean;
    }
  | {
      readonly name: 'serve';
      readonly port: number;
      readonly bind: string;
      readonly publicUrl: string | undefined;
      readonly allowInsecureLan: boolean;
      readonly json: boolean;
    }
  | { readonly name: 'help' };

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export const CLI_USAGE = `tuffcode <command> [options]

Commands:
  connect --host <url> [--code <code>] [--device-name <name>] [--json]
      Claim a pairing code on a peer, open its socket, and print its threads.
      Without --code, the session stored for that host is reused.

  serve --port <n> --bind <host> [--public-url <url>] [--allow-insecure-lan] [--json]
      Start a headless server with remote access, print the pairing URL, and keep
      serving until Ctrl+C.

Options:
  --json     Suppress the human summary. The JSON document is always on stdout.
  --help     Show this text.

Exit codes: 0 ok, 1 usage, 2 unreachable host, 3 refused, 4 protocol mismatch.`;

const CONNECT_FLAGS: Readonly<Record<string, 'value' | 'boolean'>> = {
  '--host': 'value',
  '--code': 'value',
  '--device-name': 'value',
  '--json': 'boolean',
  '--help': 'boolean',
};

const SERVE_FLAGS: Readonly<Record<string, 'value' | 'boolean'>> = {
  '--port': 'value',
  '--bind': 'value',
  '--public-url': 'value',
  '--allow-insecure-lan': 'boolean',
  '--json': 'boolean',
  '--help': 'boolean',
};

/** Flags that would put a credential on the command line. They are refused by name. */
const CREDENTIAL_FLAGS: Readonly<Record<string, true>> = {
  '--token': true,
  '--session': true,
  '--session-token': true,
  '--credential': true,
  '--credentials': true,
  '--password': true,
  '--secret': true,
};

function flagNameOf(token: string): { name: string; inline: string | undefined } {
  const separator = token.indexOf('=');
  if (separator === -1) return { name: token, inline: undefined };
  return { name: token.slice(0, separator), inline: token.slice(separator + 1) };
}

function takeValue(
  flag: string,
  inline: string | undefined,
  argv: readonly string[],
  index: number,
): { value: string; next: number } {
  if (inline !== undefined) {
    if (inline.length === 0) throw new CliUsageError(`${flag} needs a value`);
    return { value: inline, next: index + 1 };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new CliUsageError(`${flag} needs a value`);
  }
  return { value, next: index + 2 };
}

function parseHttpOrigin(flag: string, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliUsageError(`${flag} must be an http or https URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliUsageError(`${flag} must be an http or https URL`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new CliUsageError(`${flag} must not carry a user or password`);
  }
  if (parsed.pathname !== '/' || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new CliUsageError(`${flag} must be an origin such as http://192.168.1.20:4310`);
  }
  return parsed.origin;
}

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) throw new CliUsageError('--port must be a whole number');
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new CliUsageError('--port must be between 1 and 65535');
  }
  return port;
}

function parseCode(value: string): string {
  const parsed = PairingCodeSchema.safeParse(value);
  if (!parsed.success) {
    throw new CliUsageError(
      '--code must be the 8 character code shown by the peer, without spaces or punctuation',
    );
  }
  return parsed.data;
}

function parseDeviceName(value: string): string {
  const name = value.trim();
  if (name.length === 0 || name.length > 120) {
    throw new CliUsageError('--device-name must be between 1 and 120 characters');
  }
  return name;
}

function parseFlags(
  argv: readonly string[],
  flags: Readonly<Record<string, 'value' | 'boolean'>>,
): Map<string, string | true> {
  const values = new Map<string, string | true>();
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) break;
    if (!token.startsWith('--')) {
      throw new CliUsageError(`unexpected argument: ${token}`);
    }
    const { name, inline } = flagNameOf(token);
    if (Object.hasOwn(CREDENTIAL_FLAGS, name)) {
      throw new CliUsageError(
        `${name} is not accepted: a session credential is never read from the command line. Pair with --code instead.`,
      );
    }
    const kind = flags[name];
    if (kind === undefined) throw new CliUsageError(`unknown flag: ${name}`);
    if (values.has(name)) throw new CliUsageError(`${name} was given twice`);
    if (kind === 'boolean') {
      if (inline !== undefined) throw new CliUsageError(`${name} takes no value`);
      values.set(name, true);
      index += 1;
      continue;
    }
    const { value, next } = takeValue(name, inline, argv, index);
    values.set(name, value);
    index = next;
  }
  return values;
}

function stringOf(values: Map<string, string | true>, flag: string): string | undefined {
  const value = values.get(flag);
  return typeof value === 'string' ? value : undefined;
}

function parseConnect(argv: readonly string[]): CliCommand {
  const values = parseFlags(argv, CONNECT_FLAGS);
  const host = stringOf(values, '--host');
  if (host === undefined) throw new CliUsageError('connect needs --host <url>');
  const rawCode = stringOf(values, '--code');
  const rawName = stringOf(values, '--device-name');
  return {
    name: 'connect',
    host: parseHttpOrigin('--host', host),
    code: rawCode === undefined ? undefined : parseCode(rawCode),
    deviceName: rawName === undefined ? undefined : parseDeviceName(rawName),
    json: values.get('--json') === true,
  };
}

function parseServe(argv: readonly string[]): CliCommand {
  const values = parseFlags(argv, SERVE_FLAGS);
  const rawPort = stringOf(values, '--port');
  const bind = stringOf(values, '--bind');
  if (rawPort === undefined) throw new CliUsageError('serve needs --port <n>');
  if (bind === undefined) throw new CliUsageError('serve needs --bind <host>');
  const bindHost = bind.trim();
  if (bindHost.length === 0) throw new CliUsageError('--bind must name an interface');
  const rawPublicUrl = stringOf(values, '--public-url');
  return {
    name: 'serve',
    port: parsePort(rawPort),
    bind: bindHost,
    publicUrl:
      rawPublicUrl === undefined ? undefined : parseHttpOrigin('--public-url', rawPublicUrl),
    allowInsecureLan: values.get('--allow-insecure-lan') === true,
    json: values.get('--json') === true,
  };
}

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const command = argv[0];
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    return { name: 'help' };
  }
  if (argv.includes('--help') || argv.includes('-h')) return { name: 'help' };
  if (command === 'connect') {
    return parseConnect(argv.slice(1));
  }
  if (command === 'serve') {
    return parseServe(argv.slice(1));
  }
  throw new CliUsageError(`unknown command: ${command}`);
}
