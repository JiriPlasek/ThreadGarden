/**
 * Pace of the usage windows (usage-pace design): how much of a window has
 * passed, for the tick on each bar of the Usage dialog, and where the weekly
 * window is heading, for its graph. Pure; the clock is passed in.
 */
import type { UsageSample, UsageWindow } from '@threadgarden/protocol';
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
 * The use at time `t` of a window that started at `start`: 0 at its start,
 * else the last reading at or before `t` (readings from before the start
 * don't count); unknown when there is none.
 */
export const useAt = (
  history: readonly UsageSample[],
  start: number,
  t: number,
): number | undefined => {
  if (t <= start) return 0;
  let last: UsageSample | undefined;
  for (const s of history) {
    if (s.at < start || s.at > t) continue;
    if (!last || s.at >= last.at) last = s;
  }
  return last?.utilization;
};

/**
 * What the weekly graph draws: this window's readings up to now (another
 * machine's clock may be ahead), then the use now.
 */
export const weekSeries = (w: UsageWindow, now: number): UsageSample[] => {
  const start = (w.resetsAt ?? now) - WEEK_MS;
  const kept = (w.history ?? []).filter((s) => s.at >= start && s.at <= now);
  return [...kept, { at: now, utilization: w.utilization ?? kept.at(-1)?.utilization ?? 0 }];
};

/**
 * Where a straight-line prediction takes the window: what it ends at, when it
 * reaches the limit, nowhere (no use), or not known (too little to go by).
 */
export type Projection =
  | { kind: 'ends'; utilization: number }
  | { kind: 'limit'; at: number }
  | { kind: 'idle' }
  | { kind: 'unknown' };

/** Use going on at `rate` (percent per ms) from `used` now until the reset. */
const project = (used: number, rate: number, now: number, resetsAt: number): Projection => {
  if (rate <= 0) return { kind: 'idle' };
  const end = used + rate * (resetsAt - now);
  return end >= 100
    ? { kind: 'limit', at: now + (100 - used) / rate }
    : { kind: 'ends', utilization: end };
};

/**
 * The weekly window's two predictions: at the whole window's average rate
 * (not known in its first `RECENT_MS`, when a few minutes' use would
 * extrapolate to an alarm), and at the rate of the last `RECENT_MS`. None for
 * other windows, once the window has reset, or once its limit is reached.
 */
export const weeklyForecast = (
  w: UsageWindow,
  now: number,
): { week: Projection; recent: Projection } | undefined => {
  const used = w.utilization;
  if (windowSpan(w.key) !== WEEK_MS || w.resetsAt === undefined || used === undefined)
    return undefined;
  if (hasReset(w, now) || windowStatus(w, now) === 'rejected' || used >= 100) return undefined;
  const start = w.resetsAt - WEEK_MS;
  const elapsed = now - start;
  const week: Projection =
    elapsed < RECENT_MS ? { kind: 'unknown' } : project(used, used / elapsed, now, w.resetsAt);
  const then = useAt(w.history ?? [], start, now - RECENT_MS);
  const recent: Projection =
    then === undefined
      ? { kind: 'unknown' }
      : project(used, (used - then) / RECENT_MS, now, w.resetsAt);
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
