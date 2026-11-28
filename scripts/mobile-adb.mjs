#!/usr/bin/env node
// Drives a real Android phone against the mobile test server. `devices` lists what adb
// sees, `--serve` tunnels the served build over USB with `adb reverse`, and `--lan`
// serves the same build on a network interface for a phone on the same network.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SERVER_SCRIPT = join(ROOT, 'scripts', 'mobile-test-server.mjs');
const DEFAULT_PORT = Number(process.env.TUFFCODE_MOBILE_PORT ?? '4310');
/** The first run builds the server and the web app, so readiness gets a long budget. */
const READY_TIMEOUT_MS = 240_000;
const PROBE_TIMEOUT_MS = 5_000;
/** Interfaces a phone can normally reach, in the order the LAN pick prefers them. */
const WIRED_PREFIXES = ['en', 'eth', 'wlan', 'wl'];
const VIRTUAL_PREFIXES = ['lo', 'docker', 'veth', 'br-', 'virbr', 'vnet', 'tun', 'tap', 'zt'];

const NO_ADB =
  'adb is not installed. Install the Android platform tools and put adb on PATH.';
const NO_DEVICE =
  'No Android device is in the "device" state. Connect a phone over USB with USB debugging on, or put it on the same network and use --lan.';
const MANY_DEVICES =
  'More than one Android device is in the "device" state. Pass --serial <serial> to pick one.';

const HELP = `mobile-adb: drive a real Android phone against the Tuffcode mobile test server

Usage:
  node scripts/mobile-adb.mjs devices [--json]
  node scripts/mobile-adb.mjs --serve [--port 4310] [--serial SERIAL] [--json]
  node scripts/mobile-adb.mjs --lan [--port 4310] [--serial SERIAL] [--interface IFACE] [--json]
  node scripts/mobile-adb.mjs --help

Commands:
  devices        List every device adb sees with its state and model. Exits non-zero
                 when adb is missing or no device is in the "device" state.
  --serve        Start scripts/mobile-test-server.mjs, tunnel it over USB with
                 "adb reverse tcp:PORT tcp:PORT", open the pairing URL on the phone,
                 and print the reverse URL and the LAN URL. The reverse is removed on
                 exit and on Ctrl+C.
  --lan          Start the server on every interface, report the LAN interface and
                 whether the LAN URL answers from this host, then open the LAN pairing
                 URL on the phone. No adb reverse is made.

Options:
  --port N       Port for the served build. Default 4310, or TUFFCODE_MOBILE_PORT.
  --serial S     Pick one device when adb reports several in the "device" state.
  --interface I  Network interface for the LAN URL. Default: the first wired or
                 wireless interface with an IPv4 address.
  --json         Machine readable output: one JSON document for devices, one JSON
                 object per line for --serve and --lan.
  --help, -h     This text.

Exit codes:
  0 success, 1 failure, 2 bad usage.

Failures documented here:
  ${NO_ADB}
  ${NO_DEVICE}
  ${MANY_DEVICES}
`;

class CliError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function parseArgs(argv) {
  const options = {
    command: 'devices',
    json: false,
    help: false,
    port: undefined,
    serial: undefined,
    iface: undefined,
  };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
    } else if (argument === '--json') {
      options.json = true;
    } else if (argument === '--serve' || argument === '--lan' || argument === '--devices') {
      positional.push(argument.slice(2));
    } else if (argument === '--port' || argument === '--serial' || argument === '--interface') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new CliError('usage', argument + ' needs a value. Run --help.', 2);
      }
      index += 1;
      if (argument === '--port') options.port = Number(value);
      else if (argument === '--serial') options.serial = value;
      else options.iface = value;
    } else if (argument.startsWith('-')) {
      throw new CliError('usage', 'Unknown option ' + argument + '. Run --help.', 2);
    } else {
      positional.push(argument);
    }
  }
  if (positional.length > 1) {
    throw new CliError('usage', 'Run one command at a time, not ' + positional.join(' and ') + '.', 2);
  }
  if (positional.length === 1) {
    const command = positional[0];
    if (command !== 'devices' && command !== 'serve' && command !== 'lan') {
      throw new CliError('usage', 'Unknown command ' + command + '. Run --help.', 2);
    }
    options.command = command;
  }
  if (options.port === undefined) options.port = DEFAULT_PORT;
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65_535) {
    throw new CliError('usage', '--port must be a whole number from 1 to 65535.', 2);
  }
  return options;
}

function createReporter(json) {
  return {
    line(text) {
      if (!json) process.stdout.write(text + '\n');
    },
    event(name, fields) {
      if (json) process.stdout.write(JSON.stringify({ event: name, ...fields }) + '\n');
    },
  };
}

function adbVersion() {
  const result = spawnSync('adb', ['version'], { encoding: 'utf8' });
  if (result.error !== undefined) {
    if (result.error.code === 'ENOENT') return undefined;
    throw new CliError('adb-failed', 'adb version failed: ' + result.error.message);
  }
  if (result.status !== 0) {
    throw new CliError('adb-failed', 'adb version failed: ' + (result.stderr ?? '').trim());
  }
  const match = /Android Debug Bridge version (\S+)/.exec(result.stdout ?? '');
  return match?.[1] ?? (result.stdout ?? '').split('\n')[0].trim();
}

function requireAdb() {
  const version = adbVersion();
  if (version === undefined) throw new CliError('adb-missing', NO_ADB);
  return version;
}

/** Every row adb lists, including unauthorized and offline ones. */
function adbDevices() {
  const result = spawnSync('adb', ['devices', '-l'], { encoding: 'utf8' });
  if (result.error !== undefined) {
    if (result.error.code === 'ENOENT') throw new CliError('adb-missing', NO_ADB);
    throw new CliError('adb-failed', 'adb devices failed: ' + result.error.message);
  }
  if (result.status !== 0) {
    throw new CliError('adb-failed', 'adb devices failed: ' + (result.stderr ?? '').trim());
  }
  const devices = [];
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const text = line.trim();
    if (text.length === 0 || text.startsWith('List of devices') || text.startsWith('*')) continue;
    const [serial, state] = text.split(/\s+/);
    if (serial === undefined || state === undefined) continue;
    const model = /(?:^|\s)model:(\S+)/.exec(text)?.[1];
    devices.push({ serial, state, model: model ?? null });
  }
  return devices;
}

function readModel(serial) {
  const result = spawnSync('adb', ['-s', serial, 'shell', 'getprop', 'ro.product.model'], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return null;
  const model = (result.stdout ?? '').trim();
  return model.length === 0 ? null : model;
}

function fillModels(devices) {
  for (const device of devices) {
    if (device.state === 'device' && device.model === null) device.model = readModel(device.serial);
  }
  return devices;
}

function selectDevice(serial) {
  requireAdb();
  const devices = fillModels(adbDevices());
  const usable = devices.filter((device) => device.state === 'device');
  if (serial !== undefined) {
    const chosen = usable.find((device) => device.serial === serial);
    if (chosen === undefined) {
      throw new CliError('no-device', 'Device ' + serial + ' is not in the "device" state. ' + NO_DEVICE);
    }
    return chosen;
  }
  if (usable.length === 0) throw new CliError('no-device', NO_DEVICE);
  if (usable.length > 1) {
    const serials = usable.map((device) => device.serial).join(', ');
    throw new CliError('many-devices', MANY_DEVICES + ' Found: ' + serials);
  }
  return usable[0];
}

function rankInterface(candidate) {
  if (WIRED_PREFIXES.some((prefix) => candidate.name.startsWith(prefix))) return 0;
  if (VIRTUAL_PREFIXES.some((prefix) => candidate.name.startsWith(prefix))) return 2;
  return 1;
}

function pickLanInterface(preferred) {
  const candidates = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      candidates.push({ name, address: address.address });
    }
  }
  if (preferred !== undefined) {
    const match = candidates.find((candidate) => candidate.name === preferred);
    if (match === undefined) {
      const known = candidates.map((candidate) => candidate.name).join(', ');
      throw new CliError(
        'no-interface',
        'Interface ' + preferred + ' has no IPv4 address. Interfaces with one: ' + (known.length > 0 ? known : 'none'),
      );
    }
    return match;
  }
  candidates.sort((left, right) => rankInterface(left) - rankInterface(right));
  const best = candidates[0];
  if (best === undefined) {
    throw new CliError('no-interface', 'No network interface has an IPv4 address for a LAN URL.');
  }
  return best;
}

function onLines(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      onLine(line);
      index = buffer.indexOf('\n');
    }
  });
}

/**
 * Starts the Playwright webServer script in its own TMPDIR, so this run never reads or
 * overwrites the state file a concurrent `playwright test` uses in the shared temp dir.
 */
function startTestServer({ port, bindHost, publicUrl, insecure }) {
  const runDir = mkdtempSync(join(tmpdir(), 'tuffcode-adb-'));
  const statePath = join(runDir, 'tuffcode-mobile-e2e.json');
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    cwd: ROOT,
    env: {
      ...process.env,
      TMPDIR: runDir,
      TMP: runDir,
      TEMP: runDir,
      TUFFCODE_MOBILE_PORT: String(port),
      TUFFCODE_MOBILE_BIND: bindHost,
      TUFFCODE_MOBILE_PUBLIC_URL: publicUrl,
      TUFFCODE_MOBILE_INSECURE: insecure ? '1' : '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tail = [];
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(
        new CliError(
          'server-timeout',
          'The mobile test server did not report MOBILE_READY within ' + READY_TIMEOUT_MS + ' ms.',
        ),
      );
    }, READY_TIMEOUT_MS);
    onLines(child.stdout, (line) => {
      if (line.startsWith('MOBILE_READY')) {
        clearTimeout(timer);
        resolveReady();
        return;
      }
      process.stderr.write(line + '\n');
    });
    onLines(child.stderr, (line) => {
      tail.push(line);
      if (tail.length > 20) tail.shift();
      process.stderr.write(line + '\n');
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      rejectReady(new CliError('server-failed', 'Could not start the mobile test server: ' + error.message));
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(
        new CliError(
          'server-exited',
          'The mobile test server exited with code ' + String(code) + ' before it was ready.\n' + tail.join('\n'),
        ),
      );
    });
  });
  return { child, runDir, statePath, ready, tail };
}

function readState(statePath) {
  let raw;
  try {
    raw = readFileSync(statePath, 'utf8');
  } catch (error) {
    throw new CliError('state-missing', 'The mobile test server did not write ' + statePath + ': ' + messageOf(error));
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError('state-invalid', 'The state file ' + statePath + ' is not JSON: ' + messageOf(error));
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.token !== 'string') {
    throw new CliError('state-invalid', 'The state file ' + statePath + ' has no bearer token.');
  }
  return parsed;
}

async function createPairingCode(port, token) {
  let response;
  try {
    response = await fetch('http://127.0.0.1:' + port + '/pair/create', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
    });
  } catch (error) {
    throw new CliError('pairing-failed', 'pair/create did not answer on port ' + port + ': ' + messageOf(error));
  }
  const body = await response.json().catch(() => undefined);
  if (
    response.status !== 201 ||
    typeof body !== 'object' ||
    body === null ||
    typeof body.code !== 'string' ||
    typeof body.url !== 'string'
  ) {
    throw new CliError(
      'pairing-failed',
      'pair/create answered HTTP ' + response.status + ': ' + JSON.stringify(body ?? null),
    );
  }
  return body;
}

async function probeHealth(url) {
  try {
    const response = await fetch(url + '/health', { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return { ok: response.ok, status: response.status, reason: response.ok ? '' : 'HTTP ' + response.status };
  } catch (error) {
    return { ok: false, status: 0, reason: messageOf(error) };
  }
}

function addReverse(serial, port) {
  const result = spawnSync('adb', ['-s', serial, 'reverse', 'tcp:' + port, 'tcp:' + port], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new CliError(
      'reverse-failed',
      'adb reverse tcp:' + port + ' tcp:' + port + ' failed on ' + serial + ': ' + (result.stderr ?? '').trim(),
    );
  }
}

function removeReverse(serial, port) {
  spawnSync('adb', ['-s', serial, 'reverse', '--remove', 'tcp:' + port], { stdio: 'ignore' });
}

function openOnDevice(serial, url) {
  const result = spawnSync(
    'adb',
    ['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url],
    { encoding: 'utf8' },
  );
  const output = ((result.stdout ?? '') + (result.stderr ?? '')).trim();
  if (result.status !== 0 || /^Error/m.test(output)) {
    throw new CliError(
      'open-failed',
      'adb could not open ' + url + ' on ' + serial + ': ' + (output.length > 0 ? output : 'exit ' + String(result.status)),
    );
  }
}

function cmdDevices(options) {
  const version = adbVersion();
  if (version === undefined) {
    if (options.json) {
      process.stdout.write(
        JSON.stringify({ ok: false, adb: null, devices: [], error: { code: 'adb-missing', message: NO_ADB } }) + '\n',
      );
      return 1;
    }
    process.stderr.write(NO_ADB + '\n');
    return 1;
  }
  let devices;
  try {
    devices = fillModels(adbDevices());
  } catch (error) {
    if (options.json) {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          adb: version,
          devices: [],
          error: { code: error instanceof CliError ? error.code : 'adb-failed', message: messageOf(error) },
        }) + '\n',
      );
      return 1;
    }
    throw error;
  }
  const usable = devices.filter((device) => device.state === 'device');
  if (options.json) {
    const body = { ok: usable.length > 0, adb: version, devices };
    if (usable.length === 0) body.error = { code: 'no-device', message: NO_DEVICE };
    process.stdout.write(JSON.stringify(body) + '\n');
    return usable.length > 0 ? 0 : 1;
  }
  if (devices.length === 0) {
    process.stderr.write(NO_DEVICE + '\n');
    return 1;
  }
  for (const device of devices) {
    process.stdout.write([device.serial, device.state, device.model ?? 'unknown model'].join('\t') + '\n');
  }
  if (usable.length === 0) {
    process.stderr.write(NO_DEVICE + '\n');
    return 1;
  }
  return 0;
}

/** Shared server lifecycle: cleanup runs once, from a signal, a failure, or child exit. */
function createSession(server, reporter) {
  let stopping = false;
  let reverse = undefined;
  const cleanup = () => {
    if (stopping) return;
    stopping = true;
    if (reverse !== undefined) removeReverse(reverse.serial, reverse.port);
    if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGTERM');
    rmSync(server.runDir, { recursive: true, force: true });
  };
  const stop = (signal) => {
    cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
  server.child.once('exit', (code) => {
    if (stopping) return;
    cleanup();
    const text = 'The mobile test server exited with code ' + String(code) + '.';
    if (reporter !== undefined) reporter.event('error', { code: 'server-exited', message: text });
    process.stderr.write(text + '\n');
    process.exit(1);
  });
  return {
    markReverse(serial, port) {
      reverse = { serial, port };
    },
    cleanup,
  };
}

async function cmdServe(options, reporter) {
  const lan = pickLanInterface(options.iface);
  const reverseUrl = 'http://127.0.0.1:' + options.port;
  const lanUrl = 'http://' + lan.address + ':' + options.port;
  reporter.line('Reverse URL: ' + reverseUrl);
  reporter.line('LAN URL: ' + lanUrl + ' (' + lan.name + ')');
  reporter.event('urls', { reverseUrl, lanUrl, interface: lan.name, address: lan.address });

  const device = selectDevice(options.serial);
  reporter.line('Device: ' + device.serial + (device.model === null ? '' : ' (' + device.model + ')'));
  reporter.event('device', { serial: device.serial, model: device.model });

  const server = startTestServer({
    port: options.port,
    bindHost: '0.0.0.0',
    publicUrl: reverseUrl,
    insecure: true,
  });
  const session = createSession(server, reporter);
  try {
    await server.ready;
    const state = readState(server.statePath);
    const pairing = await createPairingCode(options.port, state.token);
    addReverse(device.serial, options.port);
    session.markReverse(device.serial, options.port);
    openOnDevice(device.serial, pairing.url);
    reporter.line('Pairing URL: ' + pairing.url);
    reporter.event('pairing', { url: pairing.url, expiresAt: pairing.expiresAt });
    reporter.line('The server is running. Press Ctrl+C to stop.');
    reporter.event('ready', { port: options.port, serial: device.serial });
    await new Promise(() => {});
  } catch (error) {
    session.cleanup();
    throw error;
  }
}

async function cmdLan(options, reporter) {
  const lan = pickLanInterface(options.iface);
  const lanUrl = 'http://' + lan.address + ':' + options.port;
  reporter.line('LAN interface: ' + lan.name + ' (' + lan.address + ')');
  reporter.line('LAN URL: ' + lanUrl);
  reporter.event('lan', { interface: lan.name, address: lan.address, url: lanUrl });

  const server = startTestServer({
    port: options.port,
    bindHost: '0.0.0.0',
    publicUrl: lanUrl,
    insecure: true,
  });
  const session = createSession(server, reporter);
  try {
    await server.ready;
    const probe = await probeHealth(lanUrl);
    reporter.line(
      'LAN URL answered from the host: ' + (probe.ok ? 'yes (HTTP ' + probe.status + ')' : 'no (' + probe.reason + ')'),
    );
    reporter.event('lan-probe', { url: lanUrl, answered: probe.ok, status: probe.status, reason: probe.reason });
    if (!probe.ok) {
      throw new CliError(
        'lan-unreachable',
        'The LAN URL did not answer from this host: ' + probe.reason + '. Check the bind address and the firewall.',
      );
    }
    const device = selectDevice(options.serial);
    reporter.line('Device: ' + device.serial + (device.model === null ? '' : ' (' + device.model + ')'));
    reporter.event('device', { serial: device.serial, model: device.model });
    const state = readState(server.statePath);
    const pairing = await createPairingCode(options.port, state.token);
    openOnDevice(device.serial, pairing.url);
    reporter.line('Pairing URL: ' + pairing.url);
    reporter.event('pairing', { url: pairing.url, expiresAt: pairing.expiresAt });
    reporter.line('The server is running. Press Ctrl+C to stop.');
    reporter.event('ready', { port: options.port, serial: device.serial });
    await new Promise(() => {});
  } catch (error) {
    session.cleanup();
    throw error;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const reporter = createReporter(options.json);
  if (options.command === 'devices') return cmdDevices(options);
  if (options.command === 'serve') return cmdServe(options, reporter);
  return cmdLan(options, reporter);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    const known = error instanceof CliError;
    const code = known ? error.code : 'failed';
    if (process.argv.includes('--json')) {
      process.stdout.write(JSON.stringify({ event: 'error', code, message: messageOf(error) }) + '\n');
    } else {
      process.stderr.write(messageOf(error) + '\n');
    }
    process.exitCode = known ? error.exitCode : 1;
  },
);
