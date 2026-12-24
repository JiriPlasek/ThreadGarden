/**
 * Pace of the usage windows (usage-pace design): how much of a window has
 * passed, for the tick on each bar of the Usage dialog, and where the weekly
 * window is heading, for its graph. Pure; the clock is passed in.
 */
import {
  USAGE_HISTORY_HEARTBEAT_MS,
  USAGE_RESET_DROP,
  type UsageSample,
  type UsageWindow,
} from '@threadgarden/protocol';
import { atTimeText, percentText } from '../format/usage';
import { hasReset, windowSpan, windowStatus } from '../state/usage.svelte';

const HOUR = 3_600_000;
/** How long the weekly window lasts. */
export const WEEK_MS = 7 * 24 * HOUR;
/** How far back the recent pace looks. */
export const RECENT_MS = 3 * HOUR;

/**
 * How much of the window has passed, 0 to 1. Unknown when its length or
 * reset time isn't known, or once it has reset.
 */
export const elapsedShare = (w: UsageWindow, now: number): number | undefined => {
  const span = windowSpan(w.key);
  if (span === undefined || w.resetsAt === undefined || w.resetsAt <= now) return undefined;
  return Math.min(1, Math.max(0, 1 - (w.resetsAt - now) / span));
};

/**
 * This window's readings, the latest last: what the weekly graph draws. None is
 * later than now (another machine's clock may be ahead).
 */
export const weekSeries = (w: UsageWindow, now: number): UsageSample[] => {
  const start = (w.resetsAt ?? now) - WEEK_MS;
  const at = Math.min(w.observedAt, now);
  const kept = (w.history ?? []).filter((s) => s.at >= start && s.at < at);
  return [...kept, { at, utilization: w.utilization ?? kept.at(-1)?.utilization ?? 0 }];
};

/**
 * The first reading after the window was last reset before its time, which shows
 * as the use going down (`USAGE_RESET_DROP`, in whole percent as the service
 * judges it: the use now may not be). Undefined when it wasn't.
 */
export const lastReset = (series: UsageSample[]): UsageSample | undefined =>
  series.findLast(
    (s, i) =>
      i > 0 &&
      Math.round(series[i - 1]!.utilization) - Math.round(s.utilization) >= USAGE_RESET_DROP,
  );

/**
 * Where a straight-line prediction takes the window: what it ends at, when it
 * reaches the limit, nowhere (no use), or not known (too little to go by).
 */
export type Projection =
  | { kind: 'ends'; utilization: number }
  | { kind: 'limit'; at: number }
  | { kind: 'idle' }
  | { kind: 'unknown' };

/**
 * Readings this far apart were not watched in between: the service records one
 * at least every `USAGE_HISTORY_HEARTBEAT_MS` while it reads.
 */
const UNWATCHED_MS = 1.5 * USAGE_HISTORY_HEARTBEAT_MS;

/**
 * The use `RECENT_MS` ago, when it is known: the last of `points` (oldest first)
 * at or before then. Unknown when they start later, when nothing has been seen
 * since then, or when the use changed between that reading and the next across a
 * gap nobody watched (say on claude.ai overnight): the change may be older.
 */
const recentBaseline = (points: UsageSample[], now: number): number | undefined => {
  const from = now - RECENT_MS;
  if (points[0]!.at > from || points.at(-1)!.at <= from) return undefined;
  let i = 0;
  while (points[i + 1]!.at <= from) i++;
  const before = points[i]!;
  const after = points[i + 1]!;
  const unwatched = after.at - before.at > UNWATCHED_MS;
  return unwatched && after.utilization !== before.utilization ? undefined : before.utilization;
};

/** Use going on at `rate` (percent per ms) from `used` now until the reset. */
export const project = (used: number, rate: number, now: number, resetsAt: number): Projection => {
  if (rate <= 0) return { kind: 'idle' };
  const end = used + rate * (resetsAt - now);
  return end >= 100
    ? { kind: 'limit', at: now + (100 - used) / rate }
    : { kind: 'ends', utilization: end };
};

/**
 * The weekly window's two predictions: at the whole window's average rate
 * (not known in its first `RECENT_MS`, when a few minutes' use would
 * extrapolate to an alarm), and at the rate of the last `RECENT_MS`
 * (`recentBaseline`). After a reset before the window's time (`lastReset`) both
 * go by the readings since then only, and neither is known in the `RECENT_MS`
 * after it. None for other windows, once the window has reset, or once its limit
 * is reached. The recent one is left out when the service keeps no readings at
 * all (an older one): it would never be known.
 */
export const weeklyForecast = (
  w: UsageWindow,
  now: number,
): { week: Projection; recent?: Projection } | undefined => {
  const used = w.utilization;
  if (windowSpan(w.key) !== WEEK_MS || w.resetsAt === undefined || used === undefined)
    return undefined;
  if (hasReset(w, now) || windowStatus(w, now) === 'rejected' || used >= 100) return undefined;
  // The readings are whole percent, so the use now is too when set against them:
  // a flat 20.4 % against a stored 20 is no use, not 0.4 % in 3 hours.
  const whole = Math.round(used);
  const series = weekSeries({ ...w, utilization: whole }, now);
  const reset = lastReset(series);
  const from = reset ?? { at: w.resetsAt - WEEK_MS, utilization: 0 };
  const elapsed = now - from.at;
  const week: Projection =
    elapsed < RECENT_MS
      ? { kind: 'unknown' }
      : project(used, (used - from.utilization) / elapsed, now, w.resetsAt);
  if (w.history === undefined) return { week };
  // All the use of a window younger than `RECENT_MS` is recent.
  const then =
    !reset && elapsed < RECENT_MS
      ? 0
      : recentBaseline([from, ...series.filter((s) => s.at > from.at)], now);
  const recent: Projection =
    then === undefined
      ? { kind: 'unknown' }
      : project(used, (whole - then) / RECENT_MS, now, w.resetsAt);
  return { week, recent };
};

/** A prediction's line under the graph: "Week pace: ends ≈ 48%", "Last 3 h: limit Sat 14:00". */
export const projectionText = (label: string, p: Projection, now: number): string => {
  switch (p.kind) {
    case 'ends':
      return `${label}: ends ≈ ${percentText(p.utilization)}`;
    case 'limit':
      return `${label}: limit ${atTimeText(p.at, now)}`;
    case 'idle':
      return `${label}: no use`;
    case 'unknown':
      return `${label}: not enough data yet`;
  }
};
