/**
 * Budget evaluation for `scripts/bench-memory.mjs`.
 *
 * Kept in its own module so the gate can be tested without launching the app. The rule
 * that matters: a gated process whose heap could not be read is a failure in `--check`
 * mode, not a row to skip. Skipping it let an unavailable inspector turn the gate green.
 */

/**
 * Measured on this host (Linux 6.8, Electron 44.11.5, llvmpipe) and recorded in
 * `.tuffcode-ops/audits/memory-attribution.md`. The floor is a blank window with no app
 * code, so a private budget below it can never pass, and a total near it is the
 * framework rather than the app. These are Linux USS measurements; the breach message
 * labels them and no other platform borrows them.
 */
const LINUX_BLANK_ELECTRON_PRIVATE_MB = 190.0;
const LINUX_WITH_THREAD_PRIVATE_MB = 271.0;
const LINUX_WITHOUT_THREAD_PRIVATE_MB = 252.7;

/** The processes whose JS heap the ceiling covers. Chromium helpers have no such heap. */
const HEAP_GATED_ROLES = new Set(['main', 'server', 'renderer']);

/**
 * The recorded framework floor is a Linux USS measurement. Printing it on Windows would
 * compare two different counters, so each platform gets its own line.
 */
function privateFloorNote(platform) {
  if (platform === 'linux') {
    return `  blank Electron 44.11.5 window on Linux: ${LINUX_BLANK_ELECTRON_PRIVATE_MB.toFixed(1)} MB private (USS); Tuffcode measured ${LINUX_WITH_THREAD_PRIVATE_MB.toFixed(1)} MB with a thread open and ${LINUX_WITHOUT_THREAD_PRIVATE_MB.toFixed(1)} MB with none`;
  }
  if (platform === 'win32') {
    return '  no Windows private-bytes floor is recorded; compare this total with the previous run on the same host';
  }
  return '  no private-bytes floor is recorded for this platform';
}

/**
 * One line per exceeded budget; memory and startup metrics only count when measured.
 * A gated heap that was not measured fails: an unreadable inspector must not pass the
 * check by leaving the row out.
 */
export function budgetViolations({
  rows,
  totalPrivateMb,
  initial,
  largestKb,
  firstLaunchMs,
  warmMedianMs,
  maxPrivateMb,
  maxHeapMb,
  maxInitialKb,
  maxFirstLaunchMs,
  maxWarmMedianMs,
  platform = process.platform,
}) {
  const violations = [];
  const compare = (label, value, limit, unit) => {
    if (value === null) return;
    if (value <= limit) return;
    violations.push(`bench-memory: over budget: ${label} ${value} ${unit} > ${limit} ${unit}`);
  };
  if (rows.length > 0) {
    if (totalPrivateMb === null) {
      violations.push(
        'bench-memory: private bytes were not measured for every process; the private budget could not run',
      );
    } else if (totalPrivateMb > maxPrivateMb) {
      const breakdown = rows
        .map((row) => `${row.role} ${String(row.privateMb)} MB (pid ${String(row.pid)})`)
        .join(', ');
      violations.push(
        [
          `bench-memory: over budget: total private ${String(totalPrivateMb)} MB > ${String(maxPrivateMb)} MB`,
          `  private by process: ${breakdown}`,
          privateFloorNote(platform),
        ].join('\n'),
      );
    }
    for (const row of rows) {
      if (typeof row.heapMb === 'number') {
        compare(`${row.role} (pid ${String(row.pid)}) JS heap`, row.heapMb, maxHeapMb, 'MB');
        continue;
      }
      if (!HEAP_GATED_ROLES.has(row.role)) continue;
      const reason =
        typeof row.heapNote === 'string' && row.heapNote !== ''
          ? row.heapNote
          : 'no reason was recorded';
      violations.push(
        `bench-memory: JS heap not measured for ${row.role} (pid ${String(row.pid)}): ${reason}; the ${String(maxHeapMb)} MB heap ceiling could not be checked`,
      );
    }
  }
  if (initial.length === 0) {
    violations.push('bench-memory: no built renderer chunks found; run a build first');
  }
  compare('largest initial chunk', largestKb, maxInitialKb, 'kB');
  compare('first launch', firstLaunchMs, maxFirstLaunchMs, 'ms');
  compare('warm median', warmMedianMs, maxWarmMedianMs, 'ms');
  return violations;
}
