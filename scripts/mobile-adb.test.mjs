// Self-test for scripts/mobile-adb.mjs. It never needs a phone: a fake adb on PATH
// answers the same commands a real one would, so the parsing, the adb reverse argv and
// the Playwright project's selection rule are all exercised on a host with no device.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  NO_ADB,
  NO_DEVICE,
  adbCandidates,
  adbInvocation,
  addReverse,
  androidProjectDecision,
  detectDevice,
  openOnDevice,
  openUrlArgs,
  optionalLanInterface,
  parseAdbDevices,
  parseChromeVersion,
  parseWebView,
  pickLanInterface,
  removeReverse,
  reverseArgs,
  reverseRemoveArgs,
  serveOverLan,
  serveOverReverse,
} from './mobile-adb.mjs';

const SCRIPT = resolve(import.meta.dirname, 'mobile-adb.mjs');

const FAKE_ADB = `
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const mode = process.env.FAKE_ADB_MODE ?? 'device';
const log = process.env.FAKE_ADB_LOG;
const record = () => {
  if (log !== undefined && log.length > 0) {
    appendFileSync(log, JSON.stringify(args) + '\\n');
  }
};
const out = (text) => process.stdout.write(text);
if (args[0] === 'version') {
  out('Android Debug Bridge version 1.0.41\\n');
  process.exit(0);
}
if (args[0] === 'devices') {
  if (mode === 'none') {
    out('List of devices attached\\n\\n');
  } else if (mode === 'unauthorized') {
    out('List of devices attached\\nZY22\\tunauthorized usb:1-2 transport_id:2\\n\\n');
  } else if (mode === 'multi') {
    out(
      'List of devices attached\\n' +
        'R58M1234\\tdevice product:beyond1qltesq model:SM-G973U1 device:beyond1qlte transport_id:1\\n' +
        'EMU5554\\tdevice product:sdk_gphone model:sdk_gphone64 device:emu64 transport_id:3\\n\\n',
    );
  } else {
    out(
      'List of devices attached\\n' +
        'R58M1234\\tdevice product:beyond1qltesq model:SM-G973U1 device:beyond1qlte transport_id:1\\n\\n',
    );
  }
  process.exit(0);
}
if (args[0] === '-s') {
  const rest = args.slice(2);
  if (rest[0] === 'reverse' || rest[0] === 'forward') {
    record();
    process.exit(0);
  }
  if (rest[0] === 'shell') {
    const command = rest.slice(1);
    record();
    if (command[0] === 'getprop' && command[1] === 'ro.build.version.release') {
      out('13\\n');
    } else if (command[0] === 'getprop' && command[1] === 'ro.build.version.sdk') {
      out('33\\n');
    } else if (command[0] === 'getprop' && command[1] === 'ro.product.model') {
      out('Pixel 7\\n');
    } else if (command[0] === 'pm' && command[3] === 'com.android.chrome') {
      out('package:com.android.chrome\\n');
    } else if (command[0] === 'pm' && command[3] === 'com.google.android.webview') {
      out('package:com.google.android.webview\\n');
    } else if (command[0] === 'dumpsys' && command[1] === 'webviewupdate') {
      out('Current WebView package (name, version): (com.google.android.webview, 140.0.7339.207)\\n');
    } else if (command[0] === 'dumpsys' && command[1] === 'package' && command[2] === 'com.android.chrome') {
      out('Packages:\\n  Package [com.android.chrome]\\n    versionName=140.0.7339.207\\n');
    } else if (command[0] === 'am' && command[1] === 'start') {
      out('Starting: Intent { act=android.intent.action.VIEW }\\n');
    }
    process.exit(0);
  }
  record();
  process.exit(0);
}
process.exit(1);
`;

const tempDirs = [];

function makeFakeAdb(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'tuffcode-fake-adb-'));
  tempDirs.push(dir);
  const fakePath = join(dir, 'fake-adb.mjs');
  writeFileSync(fakePath, FAKE_ADB, 'utf8');
  const node = process.execPath;
  // The POSIX launcher is a shell script; Windows cannot execute it, so it also gets a
  // .cmd shim that delegates to the same Node fake.
  const shell = join(dir, 'adb');
  writeFileSync(shell, '#!/bin/sh\nexec "' + node + '" "' + fakePath + '" "$@"\n', 'utf8');
  chmodSync(shell, 0o755);
  writeFileSync(
    join(dir, 'adb.cmd'),
    '@echo off\r\n"' + node + '" "' + fakePath + '" %*\r\n',
    'utf8',
  );
  const log = join(dir, 'calls.log');
  writeFileSync(log, '', 'utf8');
  const env = { ...process.env };
  delete env['Path'];
  delete env['path'];
  env['PATH'] = dir + delimiter + (process.env['PATH'] ?? process.env['Path'] ?? '');
  env['FAKE_ADB_MODE'] = mode;
  env['FAKE_ADB_LOG'] = log;
  return { dir, env, log };
}

function emptyPathEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'tuffcode-no-adb-'));
  tempDirs.push(dir);
  const env = { ...process.env };
  delete env['Path'];
  delete env['path'];
  env['PATH'] = dir;
  return env;
}

function calls(log) {
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

function runCli(args, env) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('parseAdbDevices', () => {
  it('parses the plain adb devices shape', () => {
    const devices = parseAdbDevices(
      'List of devices attached\nemulator-5554\tdevice\n0123456789ABCDEF\toffline\n\n',
    );
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({ serial: 'emulator-5554', state: 'device', model: null });
    expect(devices[1]).toMatchObject({ serial: '0123456789ABCDEF', state: 'offline' });
  });

  it('parses the -l shape with daemon noise, a model and an unauthorized row', () => {
    const devices = parseAdbDevices(
      [
        '* daemon not running; starting now at tcp:5037',
        '* daemon started successfully',
        'List of devices attached',
        'R58M1234\tdevice product:beyond1qltesq model:SM-G973U1 device:beyond1qlte transport_id:1',
        'ZY22\tunauthorized usb:1-2 transport_id:2',
        '',
      ].join('\n'),
    );
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({
      serial: 'R58M1234',
      state: 'device',
      model: 'SM-G973U1',
      product: 'beyond1qltesq',
      device: 'beyond1qlte',
      transportId: '1',
    });
    expect(devices[1]).toMatchObject({ serial: 'ZY22', state: 'unauthorized', transportId: '2' });
  });

  it('reads the active WebView and the package version', () => {
    expect(
      parseWebView(
        'Current WebView package (name, version): (com.google.android.webview, 140.0.1)\n',
      ),
    ).toEqual({ package: 'com.google.android.webview', version: '140.0.1' });
    expect(
      parseChromeVersion('  Package [com.android.chrome]\n    versionName=140.0.7339.207\n'),
    ).toBe('140.0.7339.207');
  });
});

describe('command construction', () => {
  it('builds the exact adb argv for reverse, removal and the VIEW intent', () => {
    expect(reverseArgs('R58M1234', 4310)).toEqual([
      '-s',
      'R58M1234',
      'reverse',
      'tcp:4310',
      'tcp:4310',
    ]);
    expect(reverseRemoveArgs('R58M1234', 4310)).toEqual([
      '-s',
      'R58M1234',
      'reverse',
      '--remove',
      'tcp:4310',
    ]);
    expect(openUrlArgs('R58M1234', 'http://127.0.0.1:4310/pair?code=ABCD2345')).toEqual([
      '-s',
      'R58M1234',
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      'http://127.0.0.1:4310/pair?code=ABCD2345',
    ]);
  });

  it('routes a Windows .cmd adb through cmd.exe with one command string', () => {
    expect(adbCandidates('win32')).toEqual(['adb.exe', 'adb.cmd', 'adb.bat', 'adb']);
    expect(adbInvocation('C:\\tools\\adb.cmd', ['devices', '-l'], 'win32')).toEqual({
      file: process.env['ComSpec'] ?? 'cmd.exe',
      args: ['/d', '/s', '/c', 'C:\\tools\\adb.cmd devices -l'],
    });
    const spaced = adbInvocation('C:\\Program Files\\adb.cmd', ['version'], 'win32');
    expect(spaced.args).toEqual(['/d', '/s', '/c', '""C:\\Program Files\\adb.cmd" version"']);
    expect(adbInvocation('/usr/bin/adb', ['devices'], 'linux')).toEqual({
      file: '/usr/bin/adb',
      args: ['devices'],
    });
  });
});

describe('fake adb on PATH', () => {
  it('detects the device and probes Android, Chrome and WebView', () => {
    const fake = makeFakeAdb('device');
    const detection = detectDevice({ env: fake.env });
    expect(detection.ok).toBe(true);
    expect(detection.code).toBe('ok');
    expect(detection.adbPath).toBe(
      join(fake.dir, process.platform === 'win32' ? 'adb.cmd' : 'adb'),
    );
    expect(detection.device).toMatchObject({
      serial: 'R58M1234',
      model: 'SM-G973U1',
      android: '13',
      sdk: '33',
    });
    expect(detection.chrome).toEqual({ present: true, version: '140.0.7339.207' });
    expect(detection.webview).toEqual({
      present: true,
      package: 'com.google.android.webview',
      version: '140.0.7339.207',
    });
    expect(androidProjectDecision(detection)).toEqual({ skip: false, reason: '' });
  });

  it('runs adb reverse and its removal with the selected serial and port', () => {
    const fake = makeFakeAdb('device');
    addReverse('R58M1234', 4310, { env: fake.env });
    removeReverse('R58M1234', 4310, { env: fake.env });
    const recorded = calls(fake.log);
    expect(recorded).toContainEqual(reverseArgs('R58M1234', 4310));
    expect(recorded).toContainEqual(reverseRemoveArgs('R58M1234', 4310));
  });

  it('refuses two usable devices without a serial and names them', () => {
    const fake = makeFakeAdb('multi');
    const detection = detectDevice({ env: fake.env });
    expect(detection.ok).toBe(false);
    expect(detection.code).toBe('many-devices');
    expect(detection.devices.filter((device) => device.state === 'device')).toHaveLength(2);
    expect(detection.message).toContain('R58M1234, EMU5554');
    expect(androidProjectDecision(detection).skip).toBe(false);
    const chosen = detectDevice({ env: fake.env, serial: 'EMU5554' });
    expect(chosen.ok).toBe(true);
    expect(chosen.device?.serial).toBe('EMU5554');
  });

  it('fails rather than skipping when a named serial is not attached', () => {
    const fake = makeFakeAdb('device');
    const detection = detectDevice({ env: fake.env, serial: 'NOT_THERE' });
    expect(detection.code).toBe('serial-missing');
    expect(detection.message).toContain('Device NOT_THERE is not in the "device" state.');
    expect(androidProjectDecision(detection).skip).toBe(false);

    const cli = runCli(['devices', '--serial', 'NOT_THERE'], fake.env);
    expect(cli.status).toBe(1);
    expect(cli.stderr.trim()).toBe(detection.message);
  });

  it('refuses with the no-device message and the CLI exits non-zero with the same text', () => {
    const fake = makeFakeAdb('none');
    const detection = detectDevice({ env: fake.env });
    expect(detection.ok).toBe(false);
    expect(detection.code).toBe('no-device');
    expect(detection.message).toBe(NO_DEVICE);
    const decision = androidProjectDecision(detection);
    expect(decision).toEqual({ skip: true, reason: NO_DEVICE });

    const cli = runCli(['devices'], fake.env);
    expect(cli.status).toBe(1);
    expect(cli.stderr.trim()).toBe(decision.reason);
    expect(cli.stdout).toBe('');
  });

  it('names an attached but unauthorized device instead of pretending none exists', () => {
    const fake = makeFakeAdb('unauthorized');
    const detection = detectDevice({ env: fake.env });
    expect(detection.code).toBe('no-device');
    expect(detection.message).toBe(NO_DEVICE + ' adb sees: ZY22 (unauthorized).');
    const cli = runCli(['devices'], fake.env);
    expect(cli.status).toBe(1);
    expect(cli.stdout).toContain('ZY22\tunauthorized');
    expect(cli.stderr.trim()).toBe(detection.message);
  });

  it('refuses when adb is not on PATH, and help still works', () => {
    const env = emptyPathEnv();
    const detection = detectDevice({ env });
    expect(detection.ok).toBe(false);
    expect(detection.code).toBe('adb-missing');
    expect(detection.message).toBe(NO_ADB);
    expect(androidProjectDecision(detection)).toEqual({ skip: true, reason: NO_ADB });

    const cli = runCli(['devices'], env);
    expect(cli.status).toBe(1);
    expect(cli.stderr.trim()).toBe(NO_ADB);

    const help = runCli(['--help'], env);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage:');
    expect(help.stdout).toContain(NO_DEVICE);
  });
});

describe('serve modes without a LAN interface', () => {
  it('serves over USB when the host has no non-internal IPv4 interface', async () => {
    const fake = makeFakeAdb('device');
    const detection = detectDevice({ env: fake.env });
    expect(detection.ok).toBe(true);
    const lines = [];
    const events = [];
    const reporter = {
      line(text) {
        lines.push(text);
      },
      event(name, fields) {
        events.push({ name, ...fields });
      },
    };
    const runDir = mkdtempSync(join(tmpdir(), 'tuffcode-serve-'));
    tempDirs.push(runDir);
    const server = {
      child: { exitCode: 0, signalCode: null, once() {}, kill() {} },
      runDir,
      statePath: join(runDir, 'state.json'),
      ready: Promise.resolve(),
      tail: [],
    };
    let codes = 0;
    const session = await serveOverReverse({ port: 46006 }, reporter, {
      detection,
      interfaces: {},
      startServer: () => server,
      readState: () => ({ token: 'test-token' }),
      createCode: async (port) => {
        codes += 1;
        return {
          url: 'http://127.0.0.1:' + port + '/pair?code=TEST2345',
          expiresAt: '2026-01-01T00:00:00.000Z',
        };
      },
      reverse: (serial, port) => addReverse(serial, port, { env: fake.env }),
      open: (serial, url) => openOnDevice(serial, url, { env: fake.env }),
      removeReverse: (serial, port) => removeReverse(serial, port, { env: fake.env }),
      keepAlive: async () => {},
    });
    try {
      expect(codes).toBe(1);
      expect(lines.some((line) => line.includes('LAN URL'))).toBe(false);
      expect(lines).toContain('Reverse URL: http://127.0.0.1:46006');
      expect(lines).toContain('Pairing URL: http://127.0.0.1:46006/pair?code=TEST2345');
      expect(events.find((event) => event.name === 'urls')).toEqual({
        name: 'urls',
        reverseUrl: 'http://127.0.0.1:46006',
      });
      const recorded = calls(fake.log);
      expect(recorded).toContainEqual(reverseArgs('R58M1234', 46006));
      expect(recorded).toContainEqual(
        openUrlArgs('R58M1234', 'http://127.0.0.1:46006/pair?code=TEST2345'),
      );
    } finally {
      session.cleanup();
    }
    expect(calls(fake.log)).toContainEqual(reverseRemoveArgs('R58M1234', 46006));
  });

  it('keeps --lan refusing when the host has no non-internal IPv4 interface', async () => {
    const fake = makeFakeAdb('device');
    const detection = detectDevice({ env: fake.env });
    const reporter = { line() {}, event() {} };
    await expect(
      serveOverLan({ port: 46007 }, reporter, { detection, interfaces: {} }),
    ).rejects.toThrow('No network interface has an IPv4 address for a LAN URL.');
  });

  it('treats a missing LAN interface as optional only for the reverse mode', () => {
    expect(() => pickLanInterface(undefined, {})).toThrow(
      'No network interface has an IPv4 address for a LAN URL.',
    );
    expect(optionalLanInterface(undefined, {})).toBeNull();
    expect(
      pickLanInterface(undefined, {
        eth0: [{ family: 'IPv4', address: '192.0.2.5', internal: false }],
      }),
    ).toEqual({ name: 'eth0', address: '192.0.2.5' });
    // A named interface that does not resolve is a typo, not an absent LAN.
    expect(() =>
      optionalLanInterface('doesnotexist0', {
        eth0: [{ family: 'IPv4', address: '192.0.2.5', internal: false }],
      }),
    ).toThrow('Interface doesnotexist0 has no IPv4 address.');
  });

  it('fails when --serve names an interface that does not exist', async () => {
    const fake = makeFakeAdb('device');
    const detection = detectDevice({ env: fake.env });
    const reporter = { line() {}, event() {} };
    await expect(
      serveOverReverse({ port: 46008, iface: 'doesnotexist0' }, reporter, {
        detection,
        interfaces: { eth0: [{ family: 'IPv4', address: '192.0.2.5', internal: false }] },
      }),
    ).rejects.toThrow('Interface doesnotexist0 has no IPv4 address.');
  });
});
