#!/usr/bin/env node
/**
 * Event-cap benchmark: builds the tool-heavy thread that used to escape the cap and
 * prints its row count and retained renderer heap before and after the trim.
 *
 * The trim is the renderer's real `trimThreadEvents`, bundled from
 * `apps/web/src/store/app-store.ts` so the measurement cannot drift from the code.
 *
 * Usage:
 *   pnpm bench:events                     20,000 tool calls against the default cap
 *   pnpm bench:events --calls 20000 --max 5000
 *
 * It exits non-zero when the trimmed list is still above the cap, so the command can
 * gate a change.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
const calls = Number(option('--calls', '20000'));
const max = Number(option('--max', '5000'));

if (typeof global.gc !== 'function') {
  console.error('bench-events: needs --expose-gc; run it through `pnpm bench:events`.');
  process.exit(1);
}

/** Heap in MB after a full GC, so the number is what the store retains, not garbage. */
function heapMb() {
  global.gc();
  return process.memoryUsage().heapUsed / 1024 / 1024;
}

const createdAt = '2026-01-01T00:00:00.000Z';
function row(seq, type, payload) {
  return { id: seq + 1, threadId: 'thread-1', seq, type, payload, createdAt };
}

/** One turn with `calls` completed tool calls, the shape a long agent turn produces. */
function buildRows(count) {
  const rows = [row(0, 'turn.started', { type: 'turn.started', turnId: 'turn-1' })];
  let seq = 0;
  for (let call = 0; call < count; call += 1) {
    const toolCallId = `call_${call}`;
    rows.push(
      row(++seq, 'tool.started', {
        type: 'tool.started',
        turnId: 'turn-1',
        toolCallId,
        name: 'bash',
        input: { command: `step ${call}` },
      }),
    );
    rows.push(
      row(++seq, 'tool.finished', {
        type: 'tool.finished',
        turnId: 'turn-1',
        toolCallId,
        output: `output ${call}`,
        isError: false,
      }),
    );
  }
  rows.push(
    row(++seq, 'turn.finished', { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
  );
  return rows;
}

const dir = mkdtempSync(join(tmpdir(), 'tuffcode-bench-events-'));
const outfile = join(dir, 'store.mjs');
try {
  await build({
    stdin: {
      contents: `export { trimThreadEvents, isTrimSummaryRow, MAX_EVENTS_PER_THREAD } from ${JSON.stringify(
        join(root, 'apps/web/src/store/app-store.ts'),
      )};`,
      loader: 'ts',
      resolveDir: root,
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'error',
  });

  const { trimThreadEvents, isTrimSummaryRow, MAX_EVENTS_PER_THREAD } = await import(
    pathToFileURL(outfile).href
  );
  const cap = Number.isFinite(max) ? max : MAX_EVENTS_PER_THREAD;

  let rows = buildRows(calls);
  const rowsBefore = rows.length;
  const heapBefore = heapMb();

  const trimmed = trimThreadEvents(rows, cap);
  // Release the pre-trim list; the kept row objects stay reachable through `trimmed`.
  rows = null;
  const heapAfter = heapMb();

  const summary = isTrimSummaryRow(trimmed[0]) ? trimmed[0].payload : null;
  const retainedCalls = trimmed.filter((entry) => entry.payload.type === 'tool.started').length;

  console.log(`cap                 ${cap.toLocaleString('en-US')} rows`);
  console.log(`tool calls built    ${calls.toLocaleString('en-US')}`);
  console.log(`rows before trim    ${rowsBefore.toLocaleString('en-US')}`);
  console.log(`heap before trim    ${heapBefore.toFixed(1)} MB`);
  console.log(`rows after trim     ${trimmed.length.toLocaleString('en-US')}`);
  console.log(`heap after trim     ${heapAfter.toFixed(1)} MB`);
  console.log(`tool calls kept     ${retainedCalls.toLocaleString('en-US')}`);
  console.log(`summary             ${summary === null ? 'MISSING' : summary.message}`);

  if (trimmed.length > cap) {
    console.error(`bench-events: ${trimmed.length} rows exceed the ${cap} row cap.`);
    process.exitCode = 1;
  }
  if (summary === null) {
    console.error('bench-events: the trimmed list has no summary row.');
    process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
