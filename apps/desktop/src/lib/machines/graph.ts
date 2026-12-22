/** What the graphs of a machine's load draw, and what is said beside them. */
import { clockTime } from '../format/usage';
import type { Day } from './load-history';

const MINUTE_MS = 60_000;

export type Range = 'hour' | 'day';

/** Where a range lies: `count` steps of `step` minutes, from minute `first` (counted from the epoch). */
export type Span = { first: number; step: number; count: number };

/** One step's figure in percent. */
export type Point = { step: number; value: number };

/** An hour has a step a minute, a day one every full five minutes: the last is the one under way. */
export const spanOf = (range: Range, minute: number): Span =>
  range === 'hour'
    ? { first: minute - 59, step: 1, count: 60 }
    : { first: minute - (minute % 5) - 287 * 5, step: 5, count: 288 };

/** What a step shows of its minutes: RAM the highest… */
export const peak = (minutes: readonly number[]): number => Math.max(...minutes);
/** …and CPU the average, which a short burst of a compiler doesn't make look busy. */
export const mean = (minutes: readonly number[]): number =>
  Math.round(minutes.reduce((sum, v) => sum + v, 0) / minutes.length);

/**
 * How many missing minutes in a row a line goes over: a busy machine skips one
 * now and then. After more, it wasn't running, and the line breaks.
 */
const BRIDGED_MINUTES = 2;

/** The figures of the range, each with its minute; the missing ones left out. */
const known = (
  figures: readonly (number | null)[],
  day: Day,
  from: number,
  minutes: number,
): { minute: number; value: number }[] => {
  const first = day.minute - figures.length + 1;
  return figures
    .slice(Math.max(0, from - first), Math.max(0, from - first + minutes))
    .flatMap((value, i) => (value === null ? [] : [{ minute: Math.max(from, first) + i, value }]));
};

/** The lines to draw: one for each stretch without a gap. A point with a gap on both sides is a line of its own. */
export const linesOf = (
  figures: readonly (number | null)[],
  day: Day,
  span: Span,
  of: (minutes: readonly number[]) => number,
): Point[][] => {
  const lines: Point[][] = [];
  let before = -Infinity;
  for (let step = 0; step < span.count; step++) {
    const here = known(figures, day, span.first + step * span.step, span.step);
    if (here.length === 0) continue;
    if (here[0]!.minute - before > BRIDGED_MINUTES + 1) lines.push([]);
    lines.at(-1)!.push({ step, value: of(here.map((m) => m.value)) });
    before = here.at(-1)!.minute;
  }
  return lines;
};

/** What the lines show at a step; null: nothing. */
export const valueAt = (lines: readonly (readonly Point[])[], step: number): number | null =>
  lines.flat().find((p) => p.step === step)?.value ?? null;

/** The highest RAM of the range, and the minute it was first reached. */
export const highest = (day: Day, span: Span): { percent: number; minute: number } | null => {
  let top: { percent: number; minute: number } | null = null;
  for (const { minute, value } of known(day.ram, day, span.first, span.step * span.count))
    if (!top || value > top.percent) top = { percent: value, minute };
  return top;
};

/** The average CPU of the range. */
export const average = (day: Day, span: Span): number | null => {
  const minutes = known(day.cpu, day, span.first, span.step * span.count);
  return minutes.length === 0 ? null : mean(minutes.map((m) => m.value));
};

/** How far apart the times under a graph may stand, in minutes. */
const TICK_MINUTES = [5, 10, 15, 30, 120, 180, 360, 720];
/** The room each needs. */
const TICK_PX = 48;

/** How far along the graph a minute stands, 0 to 1: the first step at the left edge, the last at the right. */
export const placeOf = (span: Span, minute: number): number =>
  (minute - span.first) / (span.step * (span.count - 1));

/**
 * The times under a graph `width` px wide: full local hours or quarters, as
 * many as have room. An hour the clocks repeat stands there once.
 */
export const ticksOf = (span: Span, width: number): { minute: number; label: string }[] => {
  const last = span.first + span.step * (span.count - 1);
  const marks: { minute: number; ofDay: number }[] = [];
  // Time zones differ by full quarters of an hour, so these are full five minutes everywhere.
  for (let minute = Math.ceil(span.first / 5) * 5; minute <= last; minute += 5) {
    const d = new Date(minute * MINUTE_MS);
    marks.push({ minute, ofDay: d.getHours() * 60 + d.getMinutes() });
  }
  const every = (minutes: number): typeof marks =>
    marks
      .filter((m) => m.ofDay % minutes === 0)
      .filter((m, i, all) => i === 0 || m.ofDay !== all[i - 1]!.ofDay);
  // By the ticks themselves: over a night the clocks change they stand closer together.
  const fits = (ticks: typeof marks): boolean =>
    ticks.every(
      (t, i) =>
        i === 0 ||
        (placeOf(span, t.minute) - placeOf(span, ticks[i - 1]!.minute)) * width >= TICK_PX,
    );
  const minutes = TICK_MINUTES.find((n) => fits(every(n))) ?? TICK_MINUTES.at(-1)!;
  return every(minutes).map(({ minute }) => ({ minute, label: clockTime(minute * MINUTE_MS) }));
};
