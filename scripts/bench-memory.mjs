#!/usr/bin/env node
/**
 * Memory, bundle and startup benchmark for issue #30.
 *
 * Samples the private bytes and working set of every running Tuffcode process (main,
 * server utility, renderer, GPU, crashpad), the JS heap of the processes that run app
 * JavaScript, the renderer chunks that load on boot, the server bundle size, and, when a
 * packaged executable is passed, the time from process start to `/health` returning ok.
 *
 * Memory is gated on summed private bytes (USS on Linux, "Working Set - Private" on
 * Windows), not on the summed working set: that sum counts every shared Electron page
 * once per process, so it sits above the floor of a blank Electron window and can never
 * pass on any Electron build. The working-set sum is still printed, labelled as reported.
 * A per-process JS heap ceiling covers main, server and renderer. The measured numbers
 * behind the budgets are in `.tuffcode-ops/audits/memory-attribution.md`.
 *
 * Usage:
 *   node scripts/bench-memory.mjs                     sample the running app and dist chunks
 *   node scripts/bench-memory.mjs --idle 60           wait 60 s before sampling (default 60)
 *   node scripts/bench-memory.mjs --json              machine-readable output
 *   node scripts/bench-memory.mjs --exe <Tuffcode.exe>
 *                                                     launch a packaged build four times in a
 *                                                     fresh temp profile: one first launch,
 *                                                     three warm starts, then idle sampling
 *   node scripts/bench-memory.mjs --exe <exe> --runs 4 --idle 60
 *   node scripts/bench-memory.mjs --exe <exe> --keep-profile   keep the temp profile
 *   node scripts/bench-memory.mjs --check             fail when a measured budget is exceeded
 *   node scripts/bench-memory.mjs --check --max-private-mb 320 --max-heap-mb 64
 *                                                     override a budget limit
 *   node scripts/bench-memory.mjs --sample rows.json  evaluate a saved process list instead
 *                                                     of sampling (synthetic input)
 *
 * A dev build can be sampled too, but only a packaged install has a meaningful first
 * launch number. Without `--exe` the app has to be running already; start it with a
 * fresh TUFFCODE_HOME, TUFFCODE_USER_DATA, LOCALAPPDATA and APPDATA so the numbers are
 * not inflated by a profile with years of history. Start it with
 * `--remote-debugging-port=0` so the renderer heap can be measured. To measure the
 * server heap on any platform, start it with `TUFFCODE_BENCH_INSPECT_PORT=<port>`: that
 * gives the server fork its own loopback inspector, which this script closes after
 * reading it. On POSIX the main heap is also readable through SIGUSR1 or
 * `--inspect=<port>`. With `--exe` the script creates that profile itself under the
 * system temp directory, picks both inspector ports itself, and only ever stops the
 * processes it launched from that executable's directory.
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { connect, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { budgetViolations } from './bench-memory-budget.mjs';
import { heapProbePlan, roleOf } from './bench-memory-probe.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const json = args.includes('--json');
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
const idleSeconds = Number(option('--idle', '60'));
const exe = option('--exe', null);
const exePath = exe === null ? null : resolve(exe);
const installDir = exePath === null ? null : dirname(exePath);
const runs = Number(option('--runs', exePath === null ? '0' : '4'));
const keepProfile = args.includes('--keep-profile');
const check = args.includes('--check');
const sampleFile = option('--sample', null);
const synthetic = sampleFile !== null;
const maxPrivateMb = Number(option('--max-private-mb', '300'));
const maxHeapMb = Number(option('--max-heap-mb', '64'));
const maxInitialKb = Number(option('--max-initial-kb', '1500'));
const maxFirstLaunchMs = Number(option('--max-first-launch-ms', '2800'));
const maxWarmMedianMs = Number(option('--max-warm-median-ms', '400'));

/**
 * Inspectors this run caused to open, port to pid. The benchmark only asks the server
 * fork for one through TUFFCODE_BENCH_INSPECT_PORT, and the `--exe` launcher passes the
 * main port, so both are closed before the script exits.
 */
const ownedInspectors = new Map();
/** Benchmark-caused ports that may not have a sampled pid yet. */
const benchInspectorPorts = new Set();
/** The child this run launched, so a signal can stop its whole tree. */
let activeChild = null;
let shuttingDown = false;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function sampleWindows() {
  // A packaged tree is every process whose image lives in the install directory, which
  // includes crashpad_handler.exe; a dev tree has no single directory, so it is matched
  // by name plus the crashpad handler that points at a Tuffcode path.
  // "Working Set - Private" is the Windows counter for unshared resident bytes; it is
  // read from the performance class because Win32_Process has no such field.
  const privateTable = [
    '$priv = @{}',
    'Get-CimInstance Win32_PerfRawData_PerfProc_Process |',
    '  ForEach-Object { $priv[[int]$_.IDProcess] = [double]$_.WorkingSetPrivate }',
  ];
  const script =
    exePath === null
      ? [
          "$ErrorActionPreference = 'SilentlyContinue'",
          ...privateTable,
          'Get-CimInstance Win32_Process |',
          "  Where-Object { ($_.Name -match 'tuffcode') -or ($_.Name -eq 'crashpad_handler.exe' -and $_.ExecutablePath -match 'tuffcode') } |",
          "  Select-Object ProcessId, Name, WorkingSetSize, CommandLine, @{Name='PrivateBytes';Expression={$priv[[int]$_.ProcessId]}} |",
          '  ConvertTo-Json -Compress',
        ].join('\n')
      : [
          "$ErrorActionPreference = 'SilentlyContinue'",
          ...privateTable,
          `$dir = '${installDir.replaceAll("'", "''")}'`,
          'Get-CimInstance Win32_Process |',
          '  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir) } |',
          "  Select-Object ProcessId, Name, WorkingSetSize, CommandLine, @{Name='PrivateBytes';Expression={$priv[[int]$_.ProcessId]}} |",
          '  ConvertTo-Json -Compress',
        ].join('\n');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
  }).trim();
  if (output === '') return [];
  const parsed = JSON.parse(output);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map((row) => ({
    pid: row.ProcessId,
    name: row.Name,
    command: row.CommandLine ?? '',
    role: roleOf(row.CommandLine ?? ''),
    workingSetMb: Math.round((row.WorkingSetSize / (1024 * 1024)) * 10) / 10,
    privateMb:
      typeof row.PrivateBytes === 'number'
        ? Math.round((row.PrivateBytes / (1024 * 1024)) * 10) / 10
        : null,
  }));
}

/** Sums the unshared resident pages of one process: USS on Linux. */
function posixPrivateMb(pid) {
  let kb = 0;
  let found = false;
  try {
    const rollup = readFileSync(`/proc/${String(pid)}/smaps_rollup`, 'utf8');
    for (const line of rollup.split('\n')) {
      const match = /^(?:Private_Clean|Private_Dirty):\s+(\d+) kB/.exec(line);
      if (match === null) continue;
      kb += Number(match[1]);
      found = true;
    }
  } catch {
    // A process can exit between the list and the rollup read.
    return null;
  }
  return found ? Math.round((kb / 1024) * 10) / 10 : null;
}

function samplePosix() {
  // `comm` is only the executable basename, so the dev name filter and the `--type=`
  // roles could never match. Full args carry both the executable path and the switches.
  const output = execFileSync('ps', ['-axo', 'pid=,rss=,args='], { encoding: 'utf8' });
  const devBinary = /node_modules[/\\]electron[/\\]dist[/\\]electron$/;
  const matches = (row) => {
    if (exePath !== null) {
      // A packaged tree shares one executable; an extracted AppImage lives under a
      // mount directory, so compare the path prefix rather than a bare basename.
      return row.executable === exePath || row.executable.startsWith(`${installDir}/`);
    }
    // A dev tree runs the Electron binary from this workspace's node_modules; its
    // renderer, GPU and utility children use the same executable path.
    return row.executable.startsWith(`${root}/`) && devBinary.test(row.executable);
  };
  return output
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({
      pid: Number(match[1]),
      rss: Number(match[2]),
      command: match[3],
      executable: match[3].split(/\s+/)[0],
    }))
    .filter(matches)
    .map((row) => ({
      pid: row.pid,
      name: row.executable.split('/').pop() ?? row.executable,
      command: row.command,
      role: roleOf(row.command),
      workingSetMb: Math.round((row.rss / 1024) * 10) / 10,
      privateMb: posixPrivateMb(row.pid),
    }));
}

const sample = process.platform === 'win32' ? sampleWindows : samplePosix;

/**
 * Samples once more when a process exited between the list and its private read, so a
 * departing crashpad handler cannot fail the private budget on a technicality.
 */
async function sampleWithPrivate() {
  const rows = sample();
  if (rows.every((row) => row.privateMb !== null)) return rows;
  await sleep(300);
  const retried = sample();
  return retried.length === 0 ? rows : retried;
}

/** Chunks that the browser fetches before the first paint: the entry script plus modulepreload. */
function initialChunks() {
  const dist = join(root, 'apps', 'web', 'dist');
  const htmlPath = join(dist, 'index.html');
  if (!existsSync(htmlPath)) return [];
  const html = readFileSync(htmlPath, 'utf8');
  const files = new Set();
  for (const match of html.matchAll(/(?:src|href)="\.\/assets\/([^"]+\.js)"/g)) {
    files.add(match[1]);
  }
  return [...files]
    .map((file) => {
      const path = join(dist, 'assets', file);
      return {
        file,
        kb: existsSync(path) ? Math.round((statSync(path).size / 1024) * 10) / 10 : 0,
      };
    })
    .toSorted((a, b) => b.kb - a.kb);
}

function chunkSizes() {
  const assets = join(root, 'apps', 'web', 'dist', 'assets');
  if (!existsSync(assets)) return [];
  return readdirSync(assets)
    .filter((file) => file.endsWith('.js'))
    .map((file) => ({
      file,
      kb: Math.round((statSync(join(assets, file)).size / 1024) * 10) / 10,
    }))
    .toSorted((a, b) => b.kb - a.kb);
}

function serverBundleSize() {
  const bundle = join(root, 'packages', 'server', 'dist', 'server.js');
  if (!existsSync(bundle)) return null;
  return Math.round((statSync(bundle).size / (1024 * 1024)) * 100) / 100;
}

/** True when something already accepts connections on a local port. */
function portInUse(port) {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    const settle = (value) => {
      socket.destroy();
      done(value);
    };
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
    socket.setTimeout(500, () => settle(false));
  });
}

/** Asks the kernel for an unused loopback port, for the two inspectors a launch opens. */
function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        if (port > 0) resolvePort(port);
        else reject(new Error('bench-memory: the kernel returned no free port'));
      });
    });
  });
}

async function inspectorTargets(port) {
  const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`, {
    signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) throw new Error(`inspector answered HTTP ${String(response.status)}`);
  return response.json();
}

/** One CDP or Node inspector session, with a hard timeout on every call. */
function rpcSession(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  let nextId = 0;
  let opened = false;
  const fail = () => {
    for (const entry of pending.values()) entry.reject(new Error('the session closed'));
    pending.clear();
  };
  socket.addEventListener('close', fail);
  socket.addEventListener('error', fail);
  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    const entry = pending.get(message.id);
    if (entry === undefined) return;
    pending.delete(message.id);
    entry.resolve(message);
  });
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () => rejectReady(new Error('the endpoint did not accept a connection')),
      3000,
    );
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        opened = true;
        resolveReady();
      },
      { once: true },
    );
  });
  const send = (method, params) =>
    new Promise((resolveSend, rejectSend) => {
      if (!opened) {
        rejectSend(new Error('the session is not open'));
        return;
      }
      const id = ++nextId;
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        rejectSend(new Error(`${method} timed out`));
      }, 3000);
      pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          resolveSend(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectSend(error);
        },
      });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        rejectSend(error);
      }
    });
  return {
    ready,
    send,
    close: () => {
      try {
        socket.close();
      } catch {
        // already closed
      }
    },
  };
}

async function evaluateInSession(session, expression) {
  const response = await session.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: false,
  });
  const details = response.result?.exceptionDetails;
  if (details !== undefined) {
    throw new Error(details.text ?? 'the expression threw');
  }
  return response.result?.result?.value;
}

/**
 * Closes an inspector this run opened, but only after it answers as the expected pid.
 * A foreign inspector on the same port is left alone. The reply never arrives because
 * closing the inspector drops the connection, so the call is not awaited.
 */
async function closeInspector(port, pid) {
  let session = null;
  try {
    const targets = await inspectorTargets(port);
    const target = targets[0];
    if (target === undefined) return;
    session = rpcSession(target.webSocketDebuggerUrl);
    await session.ready;
    const actual = await evaluateInSession(session, 'process.pid');
    if (actual !== pid) return;
    session
      .send('Runtime.evaluate', {
        expression:
          "(() => { const module = process.getBuiltinModule?.('node:inspector'); module?.close(); return 'closed'; })()",
      })
      .catch(() => {});
    await sleep(150);
  } catch {
    // The port may already be closed, which is the outcome this wants.
  } finally {
    session?.close();
  }
}

/** Closes every inspector this run caused to open, verifying each pid first. */
async function closeOwnedInspectors() {
  const entries = [...ownedInspectors];
  ownedInspectors.clear();
  for (const [port, pid] of entries) await closeInspector(port, pid);
}

/**
 * Best-effort cleanup for an exit outside `attachHeaps`: close the owned inspectors,
 * then any server inspector the process list still shows. The fork only carries one when
 * the benchmark variable was set, so a server inspector is benchmark-owned.
 */
async function cleanupInspectors() {
  await closeOwnedInspectors();
  const ports = new Set(benchInspectorPorts);
  const envPort = Number(process.env['TUFFCODE_BENCH_INSPECT_PORT'] ?? '');
  if (Number.isInteger(envPort) && envPort > 0) ports.add(envPort);
  let rows = [];
  try {
    rows = sample();
  } catch {
    rows = [];
  }
  for (const row of rows) {
    if (row.role !== 'server') continue;
    const plan = heapProbePlan(row);
    if (plan.action === 'connect' && plan.port !== null) ports.add(plan.port);
  }
  for (const port of ports) {
    if (!(await portInUse(port))) continue;
    const row = rows.find((entry) => {
      if (entry.role !== 'server') return false;
      const plan = heapProbePlan(entry);
      return plan.action === 'connect' && plan.port === port;
    });
    if (row !== undefined) await closeInspector(port, row.pid);
  }
  benchInspectorPorts.clear();
}

/** Stops a launched tree, closes the inspectors, then exits. Signals and errors use it. */
async function exitWithCleanup(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (activeChild !== null) stop(activeChild);
  try {
    await cleanupInspectors();
  } finally {
    process.exit(code);
  }
}

process.on('SIGINT', () => {
  void exitWithCleanup(130);
});
process.on('SIGTERM', () => {
  void exitWithCleanup(143);
});
process.on('uncaughtException', (error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  void exitWithCleanup(1);
});
process.on('unhandledRejection', (reason) => {
  console.error(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason));
  void exitWithCleanup(1);
});

/** Reads heapUsed over an inspector that must answer as the given pid. */
async function readNodeHeap(port, pid) {
  const targets = await inspectorTargets(port);
  const target = targets[0];
  if (target === undefined) throw new Error('the inspector lists no target');
  const session = rpcSession(target.webSocketDebuggerUrl);
  try {
    await session.ready;
    const actual = await evaluateInSession(session, 'process.pid');
    if (actual !== pid) {
      const error = new Error(
        `the inspector on port ${String(port)} belongs to pid ${String(actual)}`,
      );
      error.foreign = true;
      throw error;
    }
    const heapUsed = await evaluateInSession(session, 'process.memoryUsage().heapUsed');
    if (typeof heapUsed !== 'number') throw new Error('heapUsed was not a number');
    return Math.round((heapUsed / (1024 * 1024)) * 10) / 10;
  } finally {
    session.close();
  }
}

/** Adds the fork flag to a server note so a failure names the actionable switch. */
function withServerHint(row, note) {
  if (row.role !== 'server') return note;
  const restart = process.platform === 'win32' ? ' and restart the app after a run closes it' : '';
  return `${note}; set TUFFCODE_BENCH_INSPECT_PORT=<port> so the server fork gets its own inspector${restart}`;
}

/**
 * Reads heapUsed from a Node process. The plan decides whether to connect to an
 * inspector the app opened or to open one with SIGUSR1; a Chromium role never reaches
 * this function. An occupied port is connected to first, because the pid check tells
 * the app's own inspector apart from a foreign one.
 */
async function nodeHeapMb(row) {
  const plan = heapProbePlan(row);
  if (plan.action === 'skip') return { heapMb: null, note: plan.note };
  if (plan.action === 'connect' && row.role === 'server') {
    // The fork only carries an inspector when the benchmark asked for one, so this run
    // owns that port and closes it after reading.
    ownedInspectors.set(plan.port, row.pid);
  }

  try {
    return { heapMb: await readNodeHeap(plan.port, row.pid), note: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error.foreign === true) {
      return { heapMb: null, note: withServerHint(row, message) };
    }
    if (plan.action === 'connect') {
      // The fork's inspector may have been closed by an earlier benchmark run. On POSIX
      // SIGUSR1 reopens it on the configured port; win32 has no such signal.
      if (process.platform === 'win32' || (await portInUse(plan.port))) {
        return { heapMb: null, note: withServerHint(row, message) };
      }
    } else if (await portInUse(plan.port)) {
      return {
        heapMb: null,
        note: withServerHint(
          row,
          `port ${String(plan.port)} answered but not as pid ${String(row.pid)}`,
        ),
      };
    }
  }

  try {
    // Node opens its inspector on SIGUSR1. Only main and the Node server utility reach
    // here, and both are Node processes.
    process.kill(row.pid, 'SIGUSR1');
  } catch {
    return { heapMb: null, note: 'the process could not be signalled' };
  }
  const deadline = Date.now() + 3000;
  let listening = false;
  while (Date.now() < deadline) {
    if (await portInUse(plan.port)) {
      listening = true;
      break;
    }
    await sleep(100);
  }
  if (!listening) {
    // The signal may have landed late; close only an inspector that answers as this pid.
    await closeInspector(plan.port, row.pid);
    return {
      heapMb: null,
      note: withServerHint(row, `the inspector did not open on port ${String(plan.port)}`),
    };
  }
  try {
    return { heapMb: await readNodeHeap(plan.port, row.pid), note: null };
  } catch (error) {
    return { heapMb: null, note: error instanceof Error ? error.message : String(error) };
  } finally {
    await closeInspector(plan.port, row.pid);
  }
}

/** The renderer's DevTools port: the launch flag, else the port file in the user data dir. */
function devtoolsPort(rows) {
  const mainRow = rows.find((row) => row.role === 'main');
  const flag = /--remote-debugging-port=(\d+)/.exec(mainRow?.command ?? '');
  if (flag !== null && Number(flag[1]) > 0) return Number(flag[1]);
  const dirs = [];
  if (profile !== null) dirs.push(profile.userData);
  if (mainRow !== undefined && process.platform !== 'win32') {
    try {
      const environ = readFileSync(`/proc/${String(mainRow.pid)}/environ`, 'utf8');
      const match = /\0TUFFCODE_USER_DATA=([^\0]+)\0/.exec(environ);
      if (match !== null) dirs.push(match[1]);
    } catch {
      // The main process may have exited between sampling and discovery.
    }
  }
  for (const row of rows) {
    const match = /--user-data-dir=("[^"]+"|\S+)/.exec(row.command ?? '');
    if (match !== null) dirs.push(match[1].replaceAll('"', ''));
  }
  for (const dir of dirs) {
    const file = join(dir, 'DevToolsActivePort');
    if (!existsSync(file)) continue;
    const port = Number(readFileSync(file, 'utf8').split('\n')[0]);
    if (Number.isInteger(port) && port > 0) return port;
  }
  return null;
}

/** Reads JSHeapUsedSize from the renderer page over CDP. */
async function rendererHeapMb(rows) {
  const port = devtoolsPort(rows);
  if (port === null) {
    return {
      heapMb: null,
      note: 'no DevTools endpoint; start the app with --remote-debugging-port=0',
    };
  }
  let session = null;
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`, {
      signal: AbortSignal.timeout(1500),
    });
    const targets = await response.json();
    const pages = targets.filter((target) => target.type === 'page');
    const page = pages.find((target) => target.url.includes('index.html')) ?? pages[0];
    if (page === undefined) throw new Error('DevTools lists no page target');
    session = rpcSession(page.webSocketDebuggerUrl);
    await session.ready;
    await session.send('Performance.enable', {});
    const metrics = await session.send('Performance.getMetrics', {});
    const heap = metrics.result?.metrics?.find((metric) => metric.name === 'JSHeapUsedSize');
    if (heap === undefined) throw new Error('JSHeapUsedSize is missing');
    return { heapMb: Math.round((heap.value / (1024 * 1024)) * 10) / 10, note: null };
  } catch (error) {
    return { heapMb: null, note: error instanceof Error ? error.message : String(error) };
  } finally {
    session?.close();
  }
}

/**
 * Adds heapMb and heapNote to the rows that run app JavaScript. Main and server are
 * measured one after the other because both use the default inspector port.
 */
async function attachHeaps(rows) {
  try {
    if (rows.length === 0) return;
    for (const row of rows) {
      if (row.role === 'renderer') continue;
      if (row.role !== 'main' && row.role !== 'server') {
        // Chromium helpers have no Node heap to read, and SIGUSR1 would terminate them.
        row.heapMb = null;
        row.heapNote = `${row.role} is not a Node process`;
        continue;
      }
      const measured = await nodeHeapMb(row);
      row.heapMb = measured.heapMb;
      row.heapNote = measured.note;
    }
    const renderer = await rendererHeapMb(rows);
    let rendererSeen = false;
    for (const row of rows) {
      if (row.role !== 'renderer') continue;
      // The page target belongs to one renderer process. A second renderer, which only
      // exists when a view is docked, is left unmeasured rather than given that number.
      row.heapMb = rendererSeen ? null : renderer.heapMb;
      row.heapNote = rendererSeen ? 'a second renderer process was not measured' : renderer.note;
      rendererSeen = true;
    }
  } finally {
    // Every inspector this run caused is closed here, including after a failed read.
    await closeOwnedInspectors();
  }
}

/** Loads a saved process list so the budgets can be exercised without a running app. */
function loadSample(path) {
  const parsed = JSON.parse(readFileSync(resolve(path), 'utf8'));
  const rows = Array.isArray(parsed) ? parsed : parsed.processes;
  if (!Array.isArray(rows)) {
    throw new Error('bench-memory: the sample file has no process list');
  }
  return rows.map((row, index) => {
    const pid = Number(row.pid);
    const workingSetMb = Number(row.workingSetMb);
    const privateMb =
      row.privateMb === null || row.privateMb === undefined ? null : Number(row.privateMb);
    const heapMb = row.heapMb === null || row.heapMb === undefined ? null : Number(row.heapMb);
    if (!Number.isInteger(pid) || !Number.isFinite(workingSetMb)) {
      throw new Error(`bench-memory: sample row ${String(index)} needs a pid and workingSetMb`);
    }
    if (privateMb !== null && !Number.isFinite(privateMb)) {
      throw new Error(`bench-memory: sample row ${String(index)} has an invalid privateMb`);
    }
    if (heapMb !== null && !Number.isFinite(heapMb)) {
      throw new Error(`bench-memory: sample row ${String(index)} has an invalid heapMb`);
    }
    // A recorded sample may carry the reason its heap was unreadable; keep it so the
    // check failure names the real cause instead of blaming the sample format.
    let heapNote = null;
    if (heapMb === null) {
      heapNote =
        typeof row.heapNote === 'string' && row.heapNote !== ''
          ? row.heapNote
          : 'not in the sample';
    }
    return {
      pid,
      name: typeof row.name === 'string' ? row.name : 'sample',
      command: typeof row.command === 'string' ? row.command : '',
      role: typeof row.role === 'string' ? row.role : 'main',
      workingSetMb,
      privateMb,
      heapMb,
      heapNote,
    };
  });
}

/** Waits until the server the app spawned answers /health, and returns the elapsed ms. */
async function waitForHealth(home, deadlineMs, since) {
  const serverJson = join(home, 'server.json');
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    if (existsSync(serverJson)) {
      try {
        const info = JSON.parse(readFileSync(serverJson, 'utf8'));
        // A server.json left by an earlier launch must not answer for this one.
        if (typeof info.startedAt === 'number' && info.startedAt >= since - 5000) {
          const response = await fetch(`http://127.0.0.1:${String(info.port)}/health`, {
            signal: AbortSignal.timeout(1000),
          });
          if (response.ok) return Date.now() - started;
        }
      } catch {
        // server.json is written before the socket accepts connections: keep polling
      }
    }
    await sleep(10);
  }
  throw new Error('bench-memory: the server did not answer /health within 120 s');
}

/**
 * Waits until the app's main process is gone, so the next launch takes the single
 * instance lock instead of quitting. A crashpad handler can outlive the app by a
 * moment and does not hold the lock, so only the main process is waited for.
 */
async function waitForExit(pid) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(250);
  }
}

function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // already gone
  }
}

/** Creates the redirected profile a launch uses, so no number depends on an old home. */
function createProfile() {
  const base = mkdtempSync(join(tmpdir(), 'tuffcode-bench-'));
  const profile = {
    root: base,
    home: join(base, 'home'),
    localAppData: join(base, 'localappdata'),
    appData: join(base, 'appdata'),
    userData: join(base, 'userdata'),
  };
  for (const dir of [profile.home, profile.localAppData, profile.appData, profile.userData]) {
    mkdirSync(dir, { recursive: true });
  }
  return profile;
}

async function launchAndTime(profile) {
  // The renderer only exposes CDP when the port is set at launch. Port 0 lets Chromium
  // pick one and record it in DevToolsActivePort under the user data directory.
  // The two inspector ports are chosen here: main takes one on the command line and the
  // server fork takes the other through TUFFCODE_BENCH_INSPECT_PORT, both on loopback.
  const mainInspectPort = await freePort();
  let serverInspectPort = await freePort();
  while (serverInspectPort === mainInspectPort) serverInspectPort = await freePort();
  const child = spawn(
    exePath,
    ['--remote-debugging-port=0', `--inspect=127.0.0.1:${String(mainInspectPort)}`],
    {
      env: {
        ...process.env,
        // `packages/shared/src/paths.ts` reads XDG_DATA_HOME first on posix and HOME or
        // USERPROFILE for the home fallback. Without them a Linux run writes into the
        // real data directory. Windows keeps LOCALAPPDATA and APPDATA.
        HOME: profile.home,
        USERPROFILE: profile.home,
        TUFFCODE_HOME: profile.home,
        TUFFCODE_USER_DATA: profile.userData,
        XDG_DATA_HOME: profile.localAppData,
        LOCALAPPDATA: profile.localAppData,
        APPDATA: profile.appData,
        TUFFCODE_BENCH_INSPECT_PORT: String(serverInspectPort),
      },
      stdio: 'ignore',
    },
  );
  activeChild = child;
  benchInspectorPorts.add(mainInspectPort);
  benchInspectorPorts.add(serverInspectPort);
  if (child.pid !== undefined) ownedInspectors.set(mainInspectPort, child.pid);
  try {
    const ms = await waitForHealth(profile.home, 120_000, Date.now());
    return { child, ms, mainInspectPort, serverInspectPort };
  } catch (error) {
    stop(child);
    activeChild = null;
    ownedInspectors.delete(mainInspectPort);
    benchInspectorPorts.delete(mainInspectPort);
    benchInspectorPorts.delete(serverInspectPort);
    throw error;
  }
}

const startRuns = [];
let idleProcesses = [];
let keptChild = null;
let profile = null;

if (synthetic && exePath !== null) {
  console.error('bench-memory: --sample and --exe cannot be combined');
  process.exit(1);
}

if (exePath !== null) {
  if (!existsSync(exePath)) {
    console.error(`bench-memory: no executable at ${exePath}`);
    process.exit(1);
  }
  profile = createProfile();
  for (let run = 1; run <= runs; run += 1) {
    const launched = await launchAndTime(profile);
    startRuns.push(launched.ms);
    // Let the window finish its first paint before the process set is sampled.
    await sleep(4000);
    if (run === runs) {
      keptChild = launched.child;
      await sleep(idleSeconds * 1000);
      idleProcesses = await sampleWithPrivate();
    } else {
      stop(launched.child);
      activeChild = null;
      await waitForExit(launched.child.pid);
      ownedInspectors.delete(launched.mainInspectPort);
      benchInspectorPorts.delete(launched.mainInspectPort);
      benchInspectorPorts.delete(launched.serverInspectPort);
    }
  }
}

if (synthetic) {
  try {
    idleProcesses = loadSample(sampleFile);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
} else if (keptChild === null) {
  const before = sample();
  if (before.length === 0) {
    // A headless gate has no app to sample; the size budgets still run.
    if (!check) {
      console.error('bench-memory: no Tuffcode process is running. Start the app first.');
      process.exit(1);
    }
  } else {
    await sleep(idleSeconds * 1000);
    idleProcesses = await sampleWithPrivate();
  }
}

if (!synthetic) await attachHeaps(idleProcesses);

const roundMb = (value) => Math.round(value * 10) / 10;
const totalWorkingSetMb =
  idleProcesses.length === 0
    ? 0
    : roundMb(idleProcesses.reduce((sum, row) => sum + row.workingSetMb, 0));
const privateRows = idleProcesses.filter((row) => typeof row.privateMb === 'number');
const totalPrivateMb =
  idleProcesses.length > 0 && privateRows.length === idleProcesses.length
    ? roundMb(privateRows.reduce((sum, row) => sum + row.privateMb, 0))
    : null;
const chunks = chunkSizes();
const initial = initialChunks();
const largest = initial[0] ?? chunks[0];
const firstLaunchMs = startRuns[0] ?? null;
const warmRunsMs = startRuns.slice(1);
const warmSorted = warmRunsMs.toSorted((a, b) => a - b);
const warmMedianMs = warmSorted.length === 0 ? null : warmSorted[Math.floor(warmSorted.length / 2)];

const report = {
  idleSeconds,
  synthetic,
  processCount: idleProcesses.length,
  totalPrivateMb,
  privateBudgetMb: maxPrivateMb,
  totalWorkingSetMb,
  workingSetGated: false,
  heapBudgetMb: maxHeapMb,
  processes: idleProcesses,
  firstLaunchMs,
  warmRunsMs,
  warmMedianMs,
  profileRoot: profile !== null && keepProfile ? profile.root : null,
  largestChunkKb: largest?.kb ?? 0,
  largestChunk: largest?.file ?? '',
  initialPayloadKb: Math.round(initial.reduce((sum, chunk) => sum + chunk.kb, 0) * 10) / 10,
  initialChunks: initial,
  chunkCount: chunks.length,
  serverBundleMb: serverBundleSize(),
  chunks: chunks.slice(0, 15),
};

const violations = check
  ? budgetViolations({
      rows: idleProcesses,
      totalPrivateMb,
      initial,
      largestKb: largest?.kb ?? 0,
      firstLaunchMs,
      warmMedianMs,
      maxPrivateMb,
      maxHeapMb,
      maxInitialKb,
      maxFirstLaunchMs,
      maxWarmMedianMs,
    })
  : [];

if (keptChild !== null) {
  stop(keptChild);
  activeChild = null;
}

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  if (synthetic) {
    console.log(`Synthetic sample, ${String(idleProcesses.length)} processes`);
  } else {
    console.log(`Idle after ${String(idleSeconds)}s, ${String(idleProcesses.length)} processes`);
  }
  console.log(
    `  ${'pid'.padStart(7)}  ${'working set'.padStart(11)}  ${'private'.padStart(9)}  ${'heap'.padStart(7)}  role      name`,
  );
  for (const row of report.processes) {
    const heap = typeof row.heapMb === 'number' ? `${String(row.heapMb)} MB` : 'n/a';
    console.log(
      `  ${String(row.pid).padStart(7)}  ${`${String(row.workingSetMb)} MB`.padStart(11)}  ${`${String(row.privateMb)} MB`.padStart(9)}  ${heap.padStart(7)}  ${row.role.padEnd(9)} ${row.name}`,
    );
  }
  console.log(
    `  total private${' '.repeat(6)}${`${String(totalPrivateMb ?? 'n/a')} MB`.padStart(11)}  budget ${String(maxPrivateMb)} MB (gated)`,
  );
  console.log(
    `  total working set${' '.repeat(2)}${`${String(totalWorkingSetMb)} MB`.padStart(11)}  reported, not gated`,
  );
  console.log(`  JS heap ceiling ${String(maxHeapMb)} MB per process (main, server, renderer)`);
  for (const row of report.processes) {
    if (typeof row.heapMb === 'number') continue;
    if (row.role !== 'main' && row.role !== 'server' && row.role !== 'renderer') continue;
    console.log(`  heap not measured: ${row.role} (pid ${String(row.pid)}): ${row.heapNote}`);
  }
  if (firstLaunchMs !== null) {
    console.log('');
    console.log(
      `First launch: ${String(firstLaunchMs)} ms (budget ${String(maxFirstLaunchMs)} ms)`,
    );
    console.log(
      `Warm starts: ${warmRunsMs.map(String).join(', ')} ms, median ${String(warmMedianMs)} ms (budget ${String(maxWarmMedianMs)} ms)`,
    );
    if (profile !== null && keepProfile) console.log(`Profile: ${profile.root}`);
  }
  console.log('');
  console.log(
    `Renderer chunks: ${String(report.chunkCount)}, largest initial ${String(report.largestChunkKb)} kB (${report.largestChunk})`,
  );
  console.log(
    `  initial payload ${String(report.initialPayloadKb)} kB across ${String(initial.length)} chunks, budget ${String(maxInitialKb)} kB for the largest`,
  );
  for (const chunk of initial) {
    console.log(`  ${String(chunk.kb).padStart(8)} kB  ${chunk.file}`);
  }
  console.log('');
  for (const chunk of chunks.slice(0, 8)) {
    if (initial.some((entry) => entry.file === chunk.file)) continue;
    console.log(`  ${String(chunk.kb).padStart(8)} kB  ${chunk.file} (lazy)`);
  }
  if (report.serverBundleMb !== null) {
    console.log('');
    console.log(`Server bundle: ${String(report.serverBundleMb)} MB`);
  }
}

if (check) {
  if (violations.length === 0) {
    if (!json) console.log('bench-memory: all budgets pass');
  } else {
    for (const line of violations) console.error(line);
  }
}

// The temp profile is throwaway; keep it only when the caller asked to inspect it.
// Windows can hold a Chromium cache file for a moment after exit, so a failed
// cleanup is reported and left behind rather than failing a measurement that ran.
if (profile !== null && !keepProfile) {
  // Chromium releases its cache handles a moment after the process list empties.
  await sleep(2000);
  try {
    rmSync(profile.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn(
      `bench-memory: left the temp profile at ${profile.root}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

if (check) process.exit(violations.length > 0 ? 1 : 0);
