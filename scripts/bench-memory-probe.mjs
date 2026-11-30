/**
 * Role classification and Node inspector planning for `scripts/bench-memory.mjs`.
 *
 * Kept in its own module so the classification can be tested with synthetic command
 * lines. The rule that matters: only the main process and the Node server utility are
 * Node processes. A Chromium helper (audio, network, GPU, zygote, crashpad) has no
 * Node SIGUSR1 handler, so signalling one terminates it.
 */

/** Splits an Electron command line into the role it plays in the tree. */
export function roleOf(command) {
  if (command.includes('--type=renderer')) return 'renderer';
  if (command.includes('--type=gpu-process')) return 'gpu';
  if (command.includes('network.mojom.NetworkService')) return 'network';
  if (command.includes('--type=zygote')) return 'zygote';
  // Linux starts the handler with `--monitor-self-annotation=ptype=crashpad-handler`
  // and no `--type` switch, so the executable name and the annotation both count.
  if (/crashpad[_-]handler/i.test(command)) return 'crashpad';
  if (command.includes('--type=crashpad-handler')) return 'crashpad';
  // Only the Node utility process runs app JavaScript. Every other utility type
  // (audio, video capture, storage) is a Chromium service with no Node runtime.
  if (
    command.includes('--type=utility') &&
    command.includes('--utility-sub-type=node.mojom.NodeService')
  ) {
    return 'server';
  }
  if (command.includes('--type=utility')) return 'utility';
  return 'main';
}

/**
 * Parses the Node inspector flags on a command line. `--inspect-port` only chooses the
 * port that SIGUSR1 opens; it does not open an inspector by itself. A bare `--inspect`
 * opens the default port, or the `--inspect-port` value when both are present.
 */
export function inspectorFlags(command) {
  const open = /--inspect(?:-brk)?(?:=([^\s]+))?(?=\s|$)/.exec(command);
  const portFlag = /--inspect-port=(\d+)/.exec(command);
  const rawSignalPort = portFlag === null ? 9229 : Number(portFlag[1]);
  const signalPort = Number.isInteger(rawSignalPort) && rawSignalPort > 0 ? rawSignalPort : null;
  if (open === null) return { open: false, openPort: null, signalPort };
  const value = open[1];
  if (value === undefined) return { open: true, openPort: signalPort, signalPort };
  const tail = value.slice(value.lastIndexOf(':') + 1);
  const port = Number(tail);
  return {
    open: true,
    openPort: Number.isInteger(port) && port > 0 ? port : null,
    signalPort,
  };
}

/**
 * Decides how the heap of one sampled process can be read. `node` is false for every
 * Chromium role, which is what keeps SIGUSR1 away from those processes. A plan with
 * action `connect` must never be closed by the caller; the app opened it.
 */
export function heapProbePlan(row, platform = process.platform) {
  const command = typeof row.command === 'string' ? row.command : '';
  if (row.role !== 'main' && row.role !== 'server') {
    return {
      action: 'skip',
      port: null,
      node: false,
      note: `${row.role} is not a Node process`,
    };
  }
  const flags = inspectorFlags(command);
  if (flags.open) {
    if (flags.openPort === null) {
      return {
        action: 'skip',
        port: null,
        node: true,
        note: 'the inspector uses a random port; start it with --inspect=<port>',
      };
    }
    return { action: 'connect', port: flags.openPort, node: true, note: null };
  }
  if (platform === 'win32') {
    return {
      action: 'skip',
      port: null,
      node: true,
      note:
        row.role === 'server'
          ? 'no inspector on win32; start the app with TUFFCODE_BENCH_INSPECT_PORT=<port> so the server fork gets --inspect=127.0.0.1:<port>'
          : 'no inspector on win32; start the app with --inspect=<port>',
    };
  }
  if (flags.signalPort === null) {
    return {
      action: 'skip',
      port: null,
      node: true,
      note: 'the inspector port is random; start the app with --inspect-port=<port>',
    };
  }
  return { action: 'signal', port: flags.signalPort, node: true, note: null };
}
