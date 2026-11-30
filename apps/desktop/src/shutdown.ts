/**
 * How long the main process waits for the server utility process to exit before it
 * force-kills it. The updater relaunch retry window is derived from this value, so the
 * child keeps trying for the whole shutdown instead of a separately guessed count.
 */
export const SHUTDOWN_TIMEOUT_MS = 5_000;
