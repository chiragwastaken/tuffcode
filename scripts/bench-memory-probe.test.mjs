import { describe, expect, it } from 'vitest';
import { heapProbePlan, inspectorFlags, roleOf } from './bench-memory-probe.mjs';

const electron = '/app/node_modules/electron/dist/electron';

/** One synthetic process row, the same shape the sampler produces. */
function row(pid, args, executable = electron) {
  const command = `${executable} ${args}`.trim();
  return { pid, command, role: roleOf(command) };
}

const rows = [
  row(101, 'apps/desktop'),
  row(102, '--type=utility --utility-sub-type=node.mojom.NodeService --lang=en-US'),
  row(103, '--type=utility --utility-sub-type=audio.mojom.AudioService --lang=en-US'),
  row(104, '--type=utility --utility-sub-type=network.mojom.NetworkService --lang=en-US'),
  row(105, '--type=gpu-process --no-sandbox'),
  row(106, '--type=zygote --no-sandbox'),
  row(107, '--type=renderer --enable-crash-reporter'),
  row(
    108,
    '--monitor-self-annotation=ptype=crashpad-handler --database=/tmp/crashpad',
    '/app/crashpad_handler',
  ),
];

describe('roleOf', () => {
  it('labels only the Node utility as the server', () => {
    expect(rows.map((entry) => entry.role)).toEqual([
      'main',
      'server',
      'utility',
      'network',
      'gpu',
      'zygote',
      'renderer',
      'crashpad',
    ]);
  });

  it('recognises the crashpad handler that has no --type switch', () => {
    expect(roleOf('/app/crashpad_handler --monitor-self-annotation=ptype=crashpad-handler')).toBe(
      'crashpad',
    );
  });
});

describe('heapProbePlan', () => {
  it('signals only the main process and the Node server utility', () => {
    const signalled = rows
      .map((entry) => ({ role: entry.role, plan: heapProbePlan(entry, 'linux') }))
      .filter((entry) => entry.plan.action === 'signal')
      .map((entry) => entry.role);
    expect(signalled).toEqual(['main', 'server']);
  });

  it('never marks a Chromium helper as a Node process', () => {
    for (const entry of rows) {
      if (entry.role === 'main' || entry.role === 'server') continue;
      const plan = heapProbePlan(entry, 'linux');
      expect(plan.node).toBe(false);
      expect(plan.action).toBe('skip');
      expect(plan.note).toBe(`${entry.role} is not a Node process`);
    }
  });

  it('signals nothing on win32', () => {
    const signalled = rows.filter((entry) => heapProbePlan(entry, 'win32').action === 'signal');
    expect(signalled).toEqual([]);
  });

  it('uses --inspect-port as the signal port, not as an open inspector', () => {
    const entry = row(
      201,
      '--type=utility --utility-sub-type=node.mojom.NodeService --inspect-port=9240',
    );
    expect(heapProbePlan(entry, 'linux')).toMatchObject({
      action: 'signal',
      port: 9240,
      node: true,
    });
  });

  it('connects to a bare --inspect instead of signalling it', () => {
    const entry = row(202, '--inspect');
    expect(heapProbePlan(entry, 'linux')).toMatchObject({ action: 'connect', port: 9229 });
  });

  it('names the fork variable in the win32 server note and the app flag for main', () => {
    const server = rows.find((entry) => entry.role === 'server');
    const main = rows.find((entry) => entry.role === 'main');
    const serverNote = heapProbePlan(server, 'win32').note;
    const mainNote = heapProbePlan(main, 'win32').note;
    expect(serverNote).toContain('TUFFCODE_BENCH_INSPECT_PORT');
    expect(serverNote).toContain('--inspect=127.0.0.1:<port>');
    expect(serverNote).not.toContain('start the app with --inspect=<port>');
    expect(mainNote).toContain('--inspect=<port>');
    expect(mainNote).not.toContain('TUFFCODE_BENCH_INSPECT_PORT');
  });

  it('reads the server heap from the port the fork carries on every platform', () => {
    const entry = row(
      203,
      '--type=utility --utility-sub-type=node.mojom.NodeService --inspect=127.0.0.1:9250',
    );
    expect(heapProbePlan(entry, 'linux')).toMatchObject({
      action: 'connect',
      port: 9250,
      node: true,
    });
    expect(heapProbePlan(entry, 'win32')).toMatchObject({
      action: 'connect',
      port: 9250,
      node: true,
    });
  });
});

describe('inspectorFlags', () => {
  it('does not treat --inspect-port as an open inspector', () => {
    const flags = inspectorFlags(`${electron} --inspect-port=9240`);
    expect(flags.open).toBe(false);
    expect(flags.signalPort).toBe(9240);
  });

  it('reads a bare --inspect as the default port', () => {
    expect(inspectorFlags(`${electron} --inspect`)).toMatchObject({ open: true, openPort: 9229 });
  });

  it('reads a host-qualified port', () => {
    expect(inspectorFlags(`${electron} --inspect=127.0.0.1:9230`)).toMatchObject({
      open: true,
      openPort: 9230,
    });
  });

  it('uses --inspect-port for a bare --inspect', () => {
    expect(inspectorFlags(`${electron} --inspect --inspect-port=9241`)).toMatchObject({
      open: true,
      openPort: 9241,
    });
  });

  it('reports a random port as undiscoverable', () => {
    expect(inspectorFlags(`${electron} --inspect=0`)).toMatchObject({
      open: true,
      openPort: null,
    });
  });
});
