#!/usr/bin/env node
// Drives a real Android phone against the mobile test server. `devices` lists what adb
// sees with each device's Android, Chrome and WebView versions, `--serve` tunnels the
// served build over USB with `adb reverse`, and `--lan` serves the same build on a
// network interface for a phone on the same network.
//
// The module is importable on purpose: e2e/android.spec.ts uses the same detection and
// the same reverse command, so the no-device refusal the CLI prints is the skip reason
// the Playwright project records. Nothing here needs a secret, installs an APK, or
// changes a desktop setting; the only credentials it touches are the temporary test
// server's own bearer token, read from the state file that server just wrote.
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const SERVER_SCRIPT = join(ROOT, 'scripts', 'mobile-test-server.mjs');
const DEFAULT_PORT = Number(process.env.TUFFCODE_MOBILE_PORT ?? '4310');
/** The first run builds the server and the web app, so readiness gets a long budget. */
const READY_TIMEOUT_MS = 240_000;
const PROBE_TIMEOUT_MS = 5_000;
/** Interfaces a phone can normally reach, in the order the LAN pick prefers them. */
const WIRED_PREFIXES = ['en', 'eth', 'wlan', 'wl'];
const VIRTUAL_PREFIXES = ['lo', 'docker', 'veth', 'br-', 'virbr', 'vnet', 'tun', 'tap', 'zt'];
/** Playwright's Android driver needs Chrome 105 or newer. */
export const MIN_CHROME_MAJOR = 105;

export const NO_ADB =
  'adb is not installed. Install the Android platform tools and put adb on PATH.';
export const NO_DEVICE =
  'No Android device is in the "device" state. Connect a phone over USB with USB debugging on, or put it on the same network and use --lan.';
export const MANY_DEVICES =
  'More than one Android device is in the "device" state. Pass --serial <serial> to pick one.';

const HELP = `mobile-adb: drive a real Android phone against the Tuffcode mobile test server

Usage:
  node scripts/mobile-adb.mjs devices [--json]
  node scripts/mobile-adb.mjs --serve [--port 4310] [--serial SERIAL] [--json]
  node scripts/mobile-adb.mjs --lan [--port 4310] [--serial SERIAL] [--interface IFACE] [--json]
  node scripts/mobile-adb.mjs --help

Commands:
  devices        List every device adb sees with its state, model, Android version and,
                 for the usable device, whether Chrome and WebView are installed and
                 their versions. Exits non-zero when adb is missing or no device is in
                 the "device" state.
  --serve        Start scripts/mobile-test-server.mjs, tunnel it over USB with
                 "adb reverse tcp:PORT tcp:PORT", open the pairing URL on the phone,
                 and print the reverse URL and the LAN URL. The reverse is removed on
                 exit and on Ctrl+C.
  --lan          Start the server on every interface, report the LAN interface and
                 whether the LAN URL answers from this host, then open the LAN pairing
                 URL on the phone. No adb reverse is made.

Options:
  --port N       Port for the served build. Default 4310, or TUFFCODE_MOBILE_PORT.
  --serial S     Pick one device when adb reports several in the "device" state. The
                 Playwright android project reads the same choice from
                 TUFFCODE_ANDROID_SERIAL.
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
    throw new CliError(
      'usage',
      'Run one command at a time, not ' + positional.join(' and ') + '.',
      2,
    );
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

// ---------------------------------------------------------------------------
// adb resolution and execution
// ---------------------------------------------------------------------------

/** The executable names adb uses on a platform, in the order a PATH scan tries them. */
export function adbCandidates(platform = process.platform) {
  return platform === 'win32' ? ['adb.exe', 'adb.cmd', 'adb.bat', 'adb'] : ['adb'];
}

/**
 * Finds the first executable among `names` in the PATH of `env`. A PATH entry may be
 * quoted on Windows, so the surrounding quotes are stripped before joining.
 */
export function findOnPath(names, env = process.env) {
  const raw = env.PATH ?? env.Path ?? env.path ?? '';
  for (const entry of raw.split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (dir.length === 0) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not here; keep scanning.
      }
    }
  }
  return undefined;
}

/** The absolute path of the adb this process would run, or undefined when missing. */
export function resolveAdb(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  return findOnPath(adbCandidates(platform), env);
}

function quoteForCmd(value) {
  return /[\s"&|<>^]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

/**
 * The process to spawn for an adb path. A Windows `.cmd` shim cannot be executed
 * directly by spawn, so it goes through cmd.exe with the whole command as one string.
 */
export function adbInvocation(adbPath, args, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(adbPath)) {
    const command = [adbPath, ...args].map(quoteForCmd).join(' ');
    return {
      file: process.env.ComSpec ?? 'cmd.exe',
      // cmd /s strips the outer pair of quotes, so a quoted program path needs one more.
      args: ['/d', '/s', '/c', command.startsWith('"') ? '"' + command + '"' : command],
    };
  }
  return { file: adbPath, args };
}

/** Runs adb synchronously and returns its status and streams without throwing. */
export function runAdb(adbPath, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const invocation = adbInvocation(adbPath, args, platform);
  const result = spawnSync(invocation.file, invocation.args, {
    encoding: 'utf8',
    env: options.env ?? process.env,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

// ---------------------------------------------------------------------------
// Pure parsers and command builders (covered by scripts/mobile-adb.test.mjs)
// ---------------------------------------------------------------------------

/**
 * @typedef {object} AdbDevice
 * @property {string} serial
 * @property {string} state
 * @property {string | null} model
 * @property {string | null} product
 * @property {string | null} device
 * @property {string | null} transportId
 * @property {string | null} android
 * @property {string | null} sdk
 */

/**
 * Parses `adb devices` and `adb devices -l`. Daemon startup lines go to stderr in a
 * normal run, but a merged stream still contains them, so they are dropped here.
 * @param {string} text
 * @returns {AdbDevice[]}
 */
export function parseAdbDevices(text) {
  const devices = [];
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith('List of devices') ||
      trimmed.startsWith('*') ||
      trimmed.startsWith('adb server')
    ) {
      continue;
    }
    const [serial, state] = trimmed.split(/\s+/);
    if (serial === undefined || state === undefined) continue;
    const field = (name) => {
      const match = new RegExp('(?:^|\\s)' + name + ':(\\S+)').exec(trimmed);
      return match?.[1] ?? null;
    };
    devices.push({
      serial,
      state,
      model: field('model'),
      product: field('product'),
      device: field('device'),
      transportId: field('transport_id'),
      android: null,
      sdk: null,
    });
  }
  return devices;
}

/** The Android release from `getprop ro.build.version.release`, or null. */
export function parseAndroidRelease(text) {
  const value = String(text).trim();
  return value.length === 0 ? null : value;
}

/** The first versionName in `dumpsys package`, which is the package's own. */
export function parseChromeVersion(text) {
  return /versionName=(\S+)/.exec(String(text))?.[1] ?? null;
}

/**
 * The active WebView provider from `dumpsys webviewupdate`, for example
 * `Current WebView package (name, version): (com.google.android.webview, 140.0...)`.
 * @returns {{ package: string, version: string } | null}
 */
export function parseWebView(text) {
  const match = /Current WebView package \(name, version\):\s*\(([^,]+),\s*([^)]+)\)/.exec(
    String(text),
  );
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { package: match[1].trim(), version: match[2].trim() };
}

export function reverseArgs(serial, port) {
  return ['-s', serial, 'reverse', 'tcp:' + port, 'tcp:' + port];
}

export function reverseRemoveArgs(serial, port) {
  return ['-s', serial, 'reverse', '--remove', 'tcp:' + port];
}

export function openUrlArgs(serial, url) {
  return ['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url];
}

// ---------------------------------------------------------------------------
// Device detection
// ---------------------------------------------------------------------------

function shell(adbPath, serial, args, options) {
  return runAdb(adbPath, ['-s', serial, 'shell', ...args], options);
}

function readProp(adbPath, serial, name, options) {
  const result = shell(adbPath, serial, ['getprop', name], options);
  if (result.status !== 0) return null;
  return parseAndroidRelease(result.stdout);
}

function readModel(adbPath, serial, options) {
  const result = shell(adbPath, serial, ['getprop', 'ro.product.model'], options);
  if (result.status !== 0) return null;
  return parseAndroidRelease(result.stdout);
}

function probeChrome(adbPath, serial, options) {
  const listed = shell(adbPath, serial, ['pm', 'list', 'packages', 'com.android.chrome'], options);
  const present = listed.status === 0 && listed.stdout.includes('package:com.android.chrome');
  if (!present) return { present: false, version: null };
  const dump = shell(adbPath, serial, ['dumpsys', 'package', 'com.android.chrome'], options);
  return { present: true, version: dump.status === 0 ? parseChromeVersion(dump.stdout) : null };
}

function probeWebView(adbPath, serial, options) {
  const dump = shell(adbPath, serial, ['dumpsys', 'webviewupdate'], options);
  const active = dump.status === 0 ? parseWebView(dump.stdout) : null;
  if (active !== null) {
    return { present: true, package: active.package, version: active.version };
  }
  // Devices without the webviewupdate service still list a provider package.
  for (const pkg of ['com.google.android.webview', 'com.android.webview']) {
    const listed = shell(adbPath, serial, ['pm', 'list', 'packages', pkg], options);
    if (listed.status !== 0 || !listed.stdout.includes('package:' + pkg)) continue;
    const detail = shell(adbPath, serial, ['dumpsys', 'package', pkg], options);
    return {
      present: true,
      package: pkg,
      version: detail.status === 0 ? parseChromeVersion(detail.stdout) : null,
    };
  }
  return { present: false, package: null, version: null };
}

/**
 * @typedef {object} Detection
 * @property {boolean} ok
 * @property {'ok' | 'adb-missing' | 'adb-failed' | 'no-device' | 'serial-missing' | 'many-devices'} code
 * @property {string | null} adbPath
 * @property {string | null} adb
 * @property {AdbDevice[]} devices
 * @property {AdbDevice | null} device
 * @property {{ present: boolean, version: string | null } | null} chrome
 * @property {{ present: boolean, package: string | null, version: string | null } | null} webview
 * @property {string} message
 */

/**
 * Finds the one usable device and probes it. `ok` means the harness can drive exactly
 * one device: no adb, no device in the `device` state, or several without a serial all
 * produce `ok: false` with a message that names what is missing.
 * @param {{ serial?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} [options]
 * @returns {Detection}
 */
export function detectDevice(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const adbPath = resolveAdb({ env, platform });
  const empty = {
    ok: false,
    code: 'adb-missing',
    adbPath: null,
    adb: null,
    devices: [],
    device: null,
    chrome: null,
    webview: null,
    message: NO_ADB,
  };
  if (adbPath === undefined) return empty;

  const versionResult = runAdb(adbPath, ['version'], { env, platform });
  const versionText = versionResult.stdout.trim();
  const adbVersion =
    /Android Debug Bridge version (\S+)/.exec(versionText)?.[1] ??
    versionText.split(/\r?\n/)[0] ??
    '';
  if (versionResult.error !== undefined || versionResult.status !== 0) {
    const detail =
      versionResult.error !== undefined
        ? versionResult.error.message
        : versionResult.stderr.trim() || 'exit ' + String(versionResult.status);
    return {
      ...empty,
      code: 'adb-failed',
      adbPath,
      message: 'adb at ' + adbPath + ' could not report its version: ' + detail,
    };
  }

  const listResult = runAdb(adbPath, ['devices', '-l'], { env, platform });
  if (listResult.status !== 0) {
    return {
      ...empty,
      code: 'adb-failed',
      adbPath,
      adb: adbVersion,
      message:
        'adb at ' +
        adbPath +
        ' could not list devices: ' +
        (listResult.stderr.trim() || 'exit ' + String(listResult.status)),
    };
  }

  const devices = parseAdbDevices(listResult.stdout);
  const usable = devices.filter((device) => device.state === 'device');
  for (const device of usable) {
    if (device.model === null) device.model = readModel(adbPath, device.serial, { env, platform });
    device.android = readProp(adbPath, device.serial, 'ro.build.version.release', {
      env,
      platform,
    });
    device.sdk = readProp(adbPath, device.serial, 'ro.build.version.sdk', { env, platform });
  }

  let chosen = null;
  if (options.serial !== undefined) {
    chosen = usable.find((device) => device.serial === options.serial) ?? null;
  } else if (usable.length === 1) {
    chosen = usable[0] ?? null;
  }

  if (chosen === null) {
    const code =
      options.serial !== undefined
        ? 'serial-missing'
        : usable.length === 0
          ? 'no-device'
          : 'many-devices';
    let message =
      options.serial !== undefined
        ? 'Device ' + options.serial + ' is not in the "device" state. ' + NO_DEVICE
        : usable.length === 0
          ? NO_DEVICE
          : MANY_DEVICES + ' Found: ' + usable.map((device) => device.serial).join(', ');
    if (usable.length === 0 && devices.length > 0) {
      message +=
        ' adb sees: ' +
        devices.map((device) => device.serial + ' (' + device.state + ')').join(', ') +
        '.';
    }
    return {
      ok: false,
      code,
      adbPath,
      adb: adbVersion,
      devices,
      device: null,
      chrome: null,
      webview: null,
      message,
    };
  }

  return {
    ok: true,
    code: 'ok',
    adbPath,
    adb: adbVersion,
    devices,
    device: chosen,
    chrome: probeChrome(adbPath, chosen.serial, { env, platform }),
    webview: probeWebView(adbPath, chosen.serial, { env, platform }),
    message: '',
  };
}

/**
 * The Playwright project's selection rule. A host with no adb, or with adb but no
 * usable device, is a skip carrying the CLI's message. A device that is attached but
 * ambiguous, a named serial that is not attached, or a broken adb is a failure, not a
 * skip, because the operator can fix it.
 * @param {Detection} detection
 * @returns {{ skip: boolean, reason: string }}
 */
export function androidProjectDecision(detection) {
  if (detection.ok) return { skip: false, reason: '' };
  if (detection.code === 'adb-missing' || detection.code === 'no-device') {
    return { skip: true, reason: detection.message };
  }
  return { skip: false, reason: detection.message };
}

function requireAdbPath(options = {}) {
  const adbPath = resolveAdb(options);
  if (adbPath === undefined) throw new CliError('adb-missing', NO_ADB);
  return adbPath;
}

/** `adb reverse tcp:PORT tcp:PORT`, the tunnel the phone's loopback reaches. */
export function addReverse(serial, port, options = {}) {
  const adbPath = requireAdbPath(options);
  const result = runAdb(adbPath, reverseArgs(serial, port), options);
  if (result.error !== undefined) {
    throw new CliError('reverse-failed', 'adb reverse could not run: ' + result.error.message);
  }
  if (result.status !== 0) {
    throw new CliError(
      'reverse-failed',
      'adb reverse tcp:' +
        port +
        ' tcp:' +
        port +
        ' failed on ' +
        serial +
        ': ' +
        result.stderr.trim(),
    );
  }
}

/** Removes the reverse mapping. Best effort: a dead adb must not mask the real error. */
export function removeReverse(serial, port, options = {}) {
  const adbPath = resolveAdb(options);
  if (adbPath === undefined) return;
  runAdb(adbPath, reverseRemoveArgs(serial, port), options);
}

export function openOnDevice(serial, url, options = {}) {
  const adbPath = requireAdbPath(options);
  const result = runAdb(adbPath, openUrlArgs(serial, url), options);
  const output = (result.stdout + result.stderr).trim();
  if (result.error !== undefined || result.status !== 0 || /^Error/m.test(output)) {
    throw new CliError(
      'open-failed',
      'adb could not open ' +
        url +
        ' on ' +
        serial +
        ': ' +
        (output.length > 0 ? output : messageOf(result.error)),
    );
  }
}

// ---------------------------------------------------------------------------
// LAN interface selection
// ---------------------------------------------------------------------------

function rankInterface(candidate) {
  if (WIRED_PREFIXES.some((prefix) => candidate.name.startsWith(prefix))) return 0;
  if (VIRTUAL_PREFIXES.some((prefix) => candidate.name.startsWith(prefix))) return 2;
  return 1;
}

export function pickLanInterface(preferred, interfaces = networkInterfaces()) {
  const candidates = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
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
        'Interface ' +
          preferred +
          ' has no IPv4 address. Interfaces with one: ' +
          (known.length > 0 ? known : 'none'),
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

/**
 * The USB reverse path does not need a LAN address. A host with no non-internal IPv4
 * interface (a container, or networking off) still serves over the reverse tunnel, so
 * this returns null instead of failing. Only --lan requires an interface.
 * @returns {{ name: string, address: string } | null}
 */
export function optionalLanInterface(preferred, interfaces) {
  try {
    return pickLanInterface(preferred, interfaces);
  } catch (error) {
    // Only "this host has no LAN address" is optional. A named interface that does not
    // resolve is a typo the operator must see, not a silent reverse-only fallback.
    if (preferred === undefined && error instanceof CliError && error.code === 'no-interface') {
      return null;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Mobile test server lifecycle
// ---------------------------------------------------------------------------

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
      rejectReady(
        new CliError('server-failed', 'Could not start the mobile test server: ' + error.message),
      );
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(
        new CliError(
          'server-exited',
          'The mobile test server exited with code ' +
            String(code) +
            ' before it was ready.\n' +
            tail.join('\n'),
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
    throw new CliError(
      'state-missing',
      'The mobile test server did not write ' + statePath + ': ' + messageOf(error),
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError(
      'state-invalid',
      'The state file ' + statePath + ' is not JSON: ' + messageOf(error),
    );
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
    throw new CliError(
      'pairing-failed',
      'pair/create did not answer on port ' + port + ': ' + messageOf(error),
    );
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
    const response = await fetch(url + '/health', {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return {
      ok: response.ok,
      status: response.status,
      reason: response.ok ? '' : 'HTTP ' + response.status,
    };
  } catch (error) {
    return { ok: false, status: 0, reason: messageOf(error) };
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function describeDevice(device, detection) {
  const parts = [
    device.model ?? 'unknown model',
    device.android === null ? 'Android unknown' : 'Android ' + device.android,
  ];
  if (device.sdk !== null) parts.push('SDK ' + device.sdk);
  if (detection.chrome !== null) {
    parts.push(
      detection.chrome.present
        ? 'Chrome ' + (detection.chrome.version ?? 'unknown')
        : 'Chrome absent',
    );
  }
  return device.serial + ' (' + parts.join(', ') + ')';
}

function describeWebView(webview) {
  if (webview === null) return 'unknown';
  if (!webview.present) return 'absent';
  return (webview.package ?? 'unknown package') + ' ' + (webview.version ?? 'unknown version');
}

function cmdDevices(options) {
  const detection = detectDevice(options.serial === undefined ? {} : { serial: options.serial });
  const usable = detection.devices.filter((device) => device.state === 'device');
  const namedMissing = options.serial !== undefined && detection.device === null;
  const ok = usable.length > 0 && !namedMissing;

  if (options.json) {
    const body = {
      ok,
      adb: detection.adb,
      adbPath: detection.adbPath,
      devices: detection.devices,
      device: detection.device,
      chrome: detection.chrome,
      webview: detection.webview,
    };
    if (!ok) body.error = { code: detection.code, message: detection.message };
    process.stdout.write(JSON.stringify(body) + '\n');
    return ok ? 0 : 1;
  }

  if (detection.adbPath === null) {
    process.stderr.write(NO_ADB + '\n');
    return 1;
  }
  for (const device of detection.devices) {
    const columns = [device.serial, device.state, device.model ?? 'unknown model'];
    if (device.state === 'device') {
      columns.push(device.android === null ? 'Android unknown' : 'Android ' + device.android);
      if (device.sdk !== null) columns.push('SDK ' + device.sdk);
      if (detection.device !== null && detection.device.serial === device.serial) {
        columns.push(
          detection.chrome?.present
            ? 'chrome ' + (detection.chrome.version ?? 'unknown')
            : 'chrome absent',
        );
        columns.push('webview ' + describeWebView(detection.webview));
      }
    }
    process.stdout.write(columns.join('\t') + '\n');
  }
  if (namedMissing) {
    process.stderr.write(detection.message + '\n');
    return 1;
  }
  if (usable.length === 0) {
    process.stderr.write(detection.message + '\n');
    return 1;
  }
  return 0;
}

/** Shared server lifecycle: cleanup runs once, from a signal, a failure, or child exit. */
function createSession(server, reporter, deps = {}) {
  let stopping = false;
  let reverse = undefined;
  const remove = deps.removeReverse ?? removeReverse;
  const cleanup = () => {
    if (stopping) return;
    stopping = true;
    if (reverse !== undefined) remove(reverse.serial, reverse.port);
    if (server.child.exitCode === null && server.child.signalCode === null)
      server.child.kill('SIGTERM');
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

function requireDevice(serial) {
  const detection = detectDevice(serial === undefined ? {} : { serial });
  if (!detection.ok || detection.device === null) {
    throw new CliError(detection.code, detection.message);
  }
  return detection;
}

/**
 * The --serve path. It refuses before starting anything when no device is usable, then
 * reports the reverse URL, an optional LAN URL, and runs the tunnel. `deps` exists so
 * the no-LAN and reverse paths are testable without a phone or a server child; the CLI
 * passes nothing and gets the real implementations.
 */
export async function serveOverReverse(options, reporter, deps = {}) {
  // Refuse before starting anything: a phone that is not there is not a skip.
  const detection = deps.detection ?? requireDevice(options.serial);
  const device = detection.device;
  if (device === null) throw new CliError(detection.code, detection.message);
  // A USB reverse run does not need a LAN address. Containers and offline laptops have
  // no non-internal IPv4 interface, and that must not stop the reverse tunnel.
  const lan = optionalLanInterface(options.iface, deps.interfaces);
  const reverseUrl = 'http://127.0.0.1:' + options.port;
  const urls = { reverseUrl };
  reporter.line('Device: ' + describeDevice(device, detection));
  reporter.line('WebView: ' + describeWebView(detection.webview));
  reporter.line('Reverse URL: ' + reverseUrl);
  if (lan !== null) {
    urls.lanUrl = 'http://' + lan.address + ':' + options.port;
    urls.interface = lan.name;
    urls.address = lan.address;
    reporter.line('LAN URL: ' + urls.lanUrl + ' (' + lan.name + ')');
  }
  reporter.event('device', {
    serial: device.serial,
    model: device.model,
    android: device.android,
    sdk: device.sdk,
    chrome: detection.chrome,
    webview: detection.webview,
  });
  reporter.event('urls', urls);

  const server = (deps.startServer ?? startTestServer)({
    port: options.port,
    bindHost: '0.0.0.0',
    publicUrl: reverseUrl,
    insecure: true,
  });
  const session = createSession(server, reporter, { removeReverse: deps.removeReverse });
  try {
    await server.ready;
    const state = (deps.readState ?? readState)(server.statePath);
    const pairing = await (deps.createCode ?? createPairingCode)(options.port, state.token);
    (deps.reverse ?? addReverse)(device.serial, options.port);
    session.markReverse(device.serial, options.port);
    (deps.open ?? openOnDevice)(device.serial, pairing.url);
    reporter.line('Pairing URL: ' + pairing.url);
    reporter.event('pairing', { url: pairing.url, expiresAt: pairing.expiresAt });
    reporter.line('The server is running. Press Ctrl+C to stop.');
    reporter.event('ready', { port: options.port, serial: device.serial });
    await (deps.keepAlive ?? (() => new Promise(() => {})))();
    return session;
  } catch (error) {
    session.cleanup();
    throw error;
  }
}

/**
 * The --lan path. It requires a non-internal IPv4 interface because the mode is
 * meaningless without one; `deps` exists so that refusal is testable on a host that has
 * an interface.
 */
export async function serveOverLan(options, reporter, deps = {}) {
  const detection = deps.detection ?? requireDevice(options.serial);
  const device = detection.device;
  if (device === null) throw new CliError(detection.code, detection.message);
  const lan = pickLanInterface(options.iface, deps.interfaces);
  const lanUrl = 'http://' + lan.address + ':' + options.port;
  reporter.line('Device: ' + describeDevice(device, detection));
  reporter.line('WebView: ' + describeWebView(detection.webview));
  reporter.line('LAN interface: ' + lan.name + ' (' + lan.address + ')');
  reporter.line('LAN URL: ' + lanUrl);
  reporter.event('device', {
    serial: device.serial,
    model: device.model,
    android: device.android,
    sdk: device.sdk,
    chrome: detection.chrome,
    webview: detection.webview,
  });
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
      'LAN URL answered from the host: ' +
        (probe.ok ? 'yes (HTTP ' + probe.status + ')' : 'no (' + probe.reason + ')'),
    );
    reporter.event('lan-probe', {
      url: lanUrl,
      answered: probe.ok,
      status: probe.status,
      reason: probe.reason,
    });
    if (!probe.ok) {
      throw new CliError(
        'lan-unreachable',
        'The LAN URL did not answer from this host: ' +
          probe.reason +
          '. Check the bind address and the firewall.',
      );
    }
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
  if (options.command === 'serve') return serveOverReverse(options, reporter);
  return serveOverLan(options, reporter);
}

/** True when this file is the process entry point, false when a test imports it. */
function invokedDirectly() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return pathToFileURL(resolve(entry)).href === pathToFileURL(fileURLToPath(import.meta.url)).href;
}

if (invokedDirectly()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const known = error instanceof CliError;
      const code = known ? error.code : 'failed';
      if (process.argv.includes('--json')) {
        process.stdout.write(
          JSON.stringify({ event: 'error', code, message: messageOf(error) }) + '\n',
        );
      } else {
        process.stderr.write(messageOf(error) + '\n');
      }
      process.exitCode = known ? error.exitCode : 1;
    },
  );
}
