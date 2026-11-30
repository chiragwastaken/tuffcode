#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runCli } from './main.js';

export { runCli } from './main.js';

/**
 * The same guard the server bundle uses: importing this module from the Electron main
 * process must not run the CLI against Electron's own argv. Only a direct
 * `node cli.js` or `ELECTRON_RUN_AS_NODE=1 cli.js` invocation is an entry point.
 */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
