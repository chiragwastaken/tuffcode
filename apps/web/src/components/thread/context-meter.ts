/** Matches the settings default, so a meter rendered before settings load still warns. */
export const DEFAULT_CONTEXT_WARNING_THRESHOLD = 0.8;

export interface ContextSegment {
  name: string;
  tokens: number;
}

/** Which precedence step supplied the window (D46). */
export type LimitSource = 'model' | 'config' | 'settings' | 'default';

export interface ContextUsage {
  usedTokens: number;
  maxTokens: number;
  percent: number;
  segments: ContextSegment[];
  compactedAt?: string;
  /** Absent when an older server omits it; the meter then reads the window as the model's. */
  limitSource?: LimitSource;
}

export const CONTEXT_METER_TONE_CLASS = {
  default: 'text-muted-foreground',
  warning: 'text-warning-foreground',
} as const;

export type ContextMeterTone = keyof typeof CONTEXT_METER_TONE_CLASS;

/**
 * Below this share a rounded percentage prints `0%`, which reads as "nothing" for
 * a segment that still carries tokens. Segment rows switch to one decimal here.
 */
export const CONTEXT_LOW_USAGE_PERCENT = 0.1;

/** A 32px chip track draws 4% as 1.3px; the fill never shrinks below this nub. */
export const CONTEXT_BAR_MIN_WIDTH_PX = 3;

export const CONTEXT_BAR_TONE_CLASS = {
  low: 'bg-muted-foreground/60',
  default: 'bg-primary',
  warning: 'bg-warning',
} as const;

export type ContextBarTone = keyof typeof CONTEXT_BAR_TONE_CLASS;

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function usagePercent(usage: Pick<ContextUsage, 'usedTokens' | 'maxTokens'>): number {
  if (usage.maxTokens <= 0) return 0;
  return clampPercent(usage.usedTokens / usage.maxTokens);
}

export function isContextWarning(percent: number, threshold: number): boolean {
  if (!Number.isFinite(threshold)) return false;
  return clampPercent(percent) >= clampPercent(threshold);
}

export function contextMeterTone(percent: number, threshold: number): ContextMeterTone {
  return isContextWarning(percent, threshold) ? 'warning' : 'default';
}

/**
 * The bar fill carries its own tone: a nearly empty window paints a subdued grey
 * nub instead of a full-strength accent sliver, so 4% cannot look like a glitch.
 */
export function contextBarTone(percent: number, threshold: number): ContextBarTone {
  if (isContextWarning(percent, threshold)) return 'warning';
  return clampPercent(percent) < CONTEXT_LOW_USAGE_PERCENT ? 'low' : 'default';
}

/** Fill width in percent; pair it with `CONTEXT_BAR_MIN_WIDTH_PX` for the nub. */
export function barWidthPercent(percent: number): number {
  return clampPercent(percent) * 100;
}

/** `200k`, `1.2M`, `819`: short enough for the chip and the segment rows. */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions.toFixed(0) : millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

export function formatPercent(percent: number): string {
  return `${Math.round(clampPercent(percent) * 100)}%`;
}

/** A usage row's cost inputs for the local-day total. */
export interface SpendRow {
  createdAt: string;
  costUsd: number | null;
}

export interface SpendThresholds {
  warnUsdPerThread: number;
  warnUsdPerDay: number;
}

export interface SpendWarningState {
  thread: boolean;
  day: boolean;
}

/**
 * Formats USD without turning a sub-cent or unknown value into `$0.00`. A known zero
 * stays `$0.00`; a positive value under a cent reads `<$0.01`; null, NaN and negative
 * values read `Unknown`.
 */
export function formatUsd(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'Unknown';
  if (value === 0) return '$0.00';
  if (value < 0.01) return '<$0.01';
  return `$${value.toFixed(2)}`;
}

/**
 * Sum of known costs from rows created on the local day of `now`. Null when no row has
 * a known cost, so an unknown price cannot read as a zero-spend day.
 */
export function todayCostUsd(rows: readonly SpendRow[], now: Date = new Date()): number | null {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let total = 0;
  let known = false;
  for (const row of rows) {
    if (row.costUsd === null || !Number.isFinite(row.costUsd)) continue;
    const at = Date.parse(row.createdAt);
    if (!Number.isFinite(at) || at < start) continue;
    total += row.costUsd;
    known = true;
  }
  return known ? total : null;
}

/**
 * Which soft thresholds are met. A 0 threshold is off, and an unknown total cannot warn.
 * These warnings never block a turn.
 */
export function spendWarnings(input: {
  threadUsd: number | null;
  todayUsd: number | null;
  warnUsdPerThread: number;
  warnUsdPerDay: number;
}): SpendWarningState {
  const thread =
    input.warnUsdPerThread > 0 &&
    input.threadUsd !== null &&
    Number.isFinite(input.threadUsd) &&
    input.threadUsd >= input.warnUsdPerThread;
  const day =
    input.warnUsdPerDay > 0 &&
    input.todayUsd !== null &&
    Number.isFinite(input.todayUsd) &&
    input.todayUsd >= input.warnUsdPerDay;
  return { thread, day };
}

/**
 * Segment rows keep one decimal below 10%: 130 of 33k tokens is 0.4%, and the
 * integer formatter would print the same `0%` for every small section.
 */
export function formatSegmentPercent(percent: number): string {
  const clamped = clampPercent(percent);
  if (clamped === 0) return '0%';
  if (clamped < 0.0005) return '<0.1%';
  if (clamped < CONTEXT_LOW_USAGE_PERCENT) return `${(clamped * 100).toFixed(1)}%`;
  return formatPercent(clamped);
}

export const LIMIT_SOURCE_LABEL: Record<LimitSource, string> = {
  model: 'model',
  config: 'provider config',
  settings: 'settings',
  default: 'assumed default',
};

/**
 * A window nobody declared must not read like a declared one, so the default step is
 * spelled out as an assumption. An older server sends no source at all, which the
 * meter reads as the model's own window.
 */
export function limitSourceLabel(source: LimitSource | undefined): string {
  return LIMIT_SOURCE_LABEL[source ?? 'model'];
}

/** `42k of 200k tokens`, with the assumption spelled out for a defaulted window. */
export function contextTokenLine(usage: ContextUsage): string {
  const line = `${formatTokenCount(usage.usedTokens)} of ${formatTokenCount(usage.maxTokens)} tokens`;
  return usage.limitSource === 'default' ? `${line} (assumed default)` : line;
}

/** One tooltip line for the total, one for the window's source, one for the segments. */
export function contextTooltip(usage: ContextUsage): string {
  const head = `${formatTokenCount(usage.usedTokens)} of ${formatTokenCount(usage.maxTokens)} tokens (${formatPercent(usagePercent(usage))})`;
  const source = `Limit source: ${limitSourceLabel(usage.limitSource)}`;
  if (usage.segments.length === 0) return `${head}\n${source}`;
  const segments = usage.segments
    .map((segment) => `${segment.name} ${formatTokenCount(segment.tokens)}`)
    .join(' · ');
  return `${head}\n${source}\n${segments}`;
}

export function segmentPercent(tokens: number, maxTokens: number): number {
  if (maxTokens <= 0) return 0;
  return clampPercent(tokens / maxTokens);
}
