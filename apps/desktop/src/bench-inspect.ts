/**
 * The benchmark-only inspector for the server utility process.
 *
 * `utilityProcess.fork` only forwards switches passed through `execArgv`, so the
 * benchmark cannot make the server inspectable from the app command line. It sets
 * `TUFFCODE_BENCH_INSPECT_PORT` instead, and only then does the fork get an inspector.
 * The port is always bound to loopback so it is not reachable from the network.
 */

const PORT_PATTERN = /^\d{1,5}$/;

/** The fork's inspector arguments, empty unless the benchmark asked for a port. */
export function benchInspectArgv(env: Record<string, string | undefined>): string[] {
  const raw = env['TUFFCODE_BENCH_INSPECT_PORT'];
  if (raw === undefined || !PORT_PATTERN.test(raw)) return [];
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return [];
  return [`--inspect=127.0.0.1:${String(port)}`];
}

/**
 * The fork options fragment. With no variable the object has no `execArgv` key at all,
 * so a production or packaged run never opens a debugger port.
 */
export function benchInspectOptions(env: Record<string, string | undefined>): {
  execArgv?: string[];
} {
  const execArgv = benchInspectArgv(env);
  return execArgv.length === 0 ? {} : { execArgv };
}
