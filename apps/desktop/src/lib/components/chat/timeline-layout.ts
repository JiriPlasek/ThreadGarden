import type { Runtime } from '../../runtime';
import type { DisplayBlock as Block } from '../../state/thread-timelines.svelte';

const MINUTE = 60_000;
const IDLE = 30 * MINUTE;
const MIN_BLOCK_HEIGHT = 56;
/** `column`: a turn's main column (one per agent of a team); `lane`: a thread's or agent's, else -1. */
export type PlacedBlock<B extends Block = Block> = {
  block: B;
  y: number;
  height: number;
  lane: number;
  column: number;
};
/** Main columns in order: Claude's before Codex's. */
const PROVIDERS: Runtime[] = ['claude', 'codex'];

/** Clock-tick steps in minutes; whole days beyond the last. */
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440];
/** Ticks on the whole axis at most: thinned beyond it (a long block at a high zoom). */
export const MAX_TICKS = 1500;

/** The tick step (minutes) that keeps ticks about 64 px apart and at most `MAX_TICKS` in `active` ms. */
const clockStep = (scale: number, active: number): number => {
  let step = STEPS.find((m) => m * scale >= 64) ?? 1440;
  while (active / (step * MINUTE) > MAX_TICKS) step = STEPS.find((m) => m > step) ?? step * 2;
  return step;
};

/**
 * The local clock boundary of `step` minutes at or before `at`. Local calendar
 * arithmetic, so ticks stay on the hour across a daylight-saving change and in
 * fractional-hour time zones.
 */
const floorClock = (at: number, step: number): number => {
  const d = new Date(at);
  d.setSeconds(0, 0);
  if (step < 60) d.setMinutes(Math.floor(d.getMinutes() / step) * step);
  else if (step < 1440) {
    const hours = step / 60;
    d.setMinutes(0);
    d.setHours(Math.floor(d.getHours() / hours) * hours);
  } else d.setHours(0, 0);
  return d.getTime();
};

/** The next local clock boundary after `at` (always later, even inside a repeated hour). */
const nextClock = (at: number, step: number): number => {
  const d = new Date(at);
  if (step < 60) d.setMinutes(d.getMinutes() + step);
  else if (step < 1440) d.setHours(d.getHours() + step / 60);
  else d.setDate(d.getDate() + step / 1440);
  const next = d.getTime();
  return next > at ? next : at + step * MINUTE;
};

/** An idle gap's length, accurate to the hour ("14 days 5h", "2 weeks" only when exact). */
export const gapDuration = (ms: number, elapsed: (ms: number) => string): string => {
  const days = Math.floor(ms / 86_400_000);
  const hours = Math.floor(ms / 3_600_000) % 24;
  if (days === 0) return elapsed(ms);
  if (hours === 0 && days % 7 === 0) return days === 7 ? '1 week' : `${days / 7} weeks`;
  return `${days} ${days === 1 ? 'day' : 'days'}${hours > 0 ? ` ${hours}h` : ''}`;
};

/**
 * Fold idle gaps only. Expand short intervals just enough for every label.
 * All lanes share the resulting map; recorded dates/durations never change.
 */
export const layoutTimeline = <B extends Block>(blocks: readonly B[], now: number, scale = 2) => {
  const timed = blocks
    .flatMap((block) => {
      const start = block.startedAt ?? block.endedAt;
      if (start === undefined) return [];
      const end = Math.max(start, block.endedAt ?? (block.status === 'running' ? now : start));
      return [{ block, start, end }];
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const spans: { start: number; end: number; entries: typeof timed }[] = [];
  for (const entry of timed) {
    const previous = spans.at(-1);
    if (previous && entry.start - previous.end <= IDLE) {
      previous.end = Math.max(previous.end, entry.end);
      previous.entries.push(entry);
    } else spans.push({ start: entry.start, end: entry.end, entries: [entry] });
  }
  const gaps: { start: number; end: number; y: number }[] = [];
  const ticks: { at: number; y: number }[] = [];
  const segments: { start: number; end: number; points: { at: number; y: number }[] }[] = [];
  const step = clockStep(
    scale,
    spans.reduce((sum, s) => sum + (s.end - s.start), 0),
  );
  let height = 28;
  let expanded = false;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    const previous = spans[i - 1];
    if (previous) {
      gaps.push({ start: previous.end, end: span.start, y: height });
      height += 36;
    }
    const axisStart = Math.max(previous?.end ?? -Infinity, floorClock(span.start, step));
    const times = [
      ...new Set([axisStart, span.end, ...span.entries.flatMap((e) => [e.start, e.end])]),
    ].sort((a, b) => a - b);
    const ends = new Map<number, typeof timed>();
    const instants = new Set<number>();
    for (const e of span.entries) {
      if (e.end === e.start) instants.add(e.start);
      else {
        const entries = ends.get(e.end) ?? [];
        entries.push(e);
        ends.set(e.end, entries);
      }
    }
    const points: { at: number; y: number }[] = [];
    const positions = new Map<number, number>();
    for (const at of times) {
      const last = points.at(-1);
      let y = last
        ? last.y +
          Math.max(((at - last.at) / MINUTE) * scale, instants.has(last.at) ? MIN_BLOCK_HEIGHT : 0)
        : height;
      for (const e of ends.get(at) ?? [])
        y = Math.max(y, positions.get(e.start)! + MIN_BLOCK_HEIGHT);
      if (last && y - last.y > ((at - last.at) / MINUTE) * scale + 0.01) expanded = true;
      positions.set(at, y);
      points.push({ at, y });
    }
    const segment = { start: axisStart, end: span.end, points };
    segments.push(segment);
    for (let at = floorClock(axisStart, step); at <= span.end; at = nextClock(at, step)) {
      // A span may start on the boundary the previous one ended on: one tick for it.
      if (at >= axisStart && at > (ticks.at(-1)?.at ?? -Infinity))
        ticks.push({ at, y: interpolate(points, at) });
    }
    const last = points.at(-1)!;
    if (instants.has(last.at)) expanded = true;
    height = last.y + (instants.has(last.at) ? MIN_BLOCK_HEIGHT : 0) + 14;
  }
  // Segments are in time order: find the one holding `at` by binary search.
  const segmentAt = (at: number): number => {
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (segments[mid]!.start <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const yOf = (at: number): number => {
    const segment = segments[segmentAt(at)];
    return segment && at >= segment.start && at <= segment.end
      ? interpolate(segment.points, at)
      : height;
  };
  // A team chat's turns run side by side (Smart split): one main column per agent.
  const turns = timed.filter((t) => t.block.kind === 'turn' && !t.block.thread);
  const turnProviders = new Set(turns.map((t) => t.block.provider));
  const named = PROVIDERS.filter((p) => turnProviders.has(p));
  const columns: (Runtime | undefined)[] = named.length ? named : [undefined];
  // Each thread keeps its own lane between turns. Agent lanes follow, shared by
  // agents whose work does not overlap. Both follow the coordinator's clock.
  const threadLanes = new Map<string, number>();
  const threads: Block[] = [];
  for (const { block } of timed) {
    if (block.thread && !threadLanes.has(block.thread.sessionId)) {
      threadLanes.set(block.thread.sessionId, threads.length);
      threads.push(block);
    }
  }
  const laneEnds: number[] = [];
  const placed: PlacedBlock<B>[] = timed.map(({ block, start, end }) => {
    let lane = block.thread ? threadLanes.get(block.thread.sessionId)! : -1;
    if (block.kind === 'agent') {
      lane = laneEnds.findIndex((last) => last <= start);
      if (lane < 0) lane = laneEnds.length;
      laneEnds[lane] = Math.max(end, start + 1);
      lane += threads.length;
    }
    return {
      block,
      y: yOf(start),
      height: Math.max(MIN_BLOCK_HEIGHT, yOf(end) - yOf(start)),
      lane,
      column: block.kind === 'turn' ? Math.max(0, columns.indexOf(block.provider)) : 0,
    };
  });
  const waits: { start: number; y: number; height: number; duration: number }[] = [];
  // The turn that ends last so far: a team's turns overlap, and a wait starts only when
  // the last of them ended.
  let turn: (typeof turns)[number] | undefined;
  for (let i = 0; i + 1 < turns.length; i++) {
    if (!turn || turns[i]!.end >= turn.end) turn = turns[i]!;
    const next = turns[i + 1]!;
    if (turn.block.endedAt === undefined || next.start <= turn.end) continue;
    // Only the segments the wait overlaps (a folded gap splits it), not all of them.
    for (let k = segmentAt(turn.end); k < segments.length; k++) {
      const s = segments[k]!;
      if (s.start >= next.start) break;
      const start = Math.max(turn.end, s.start);
      const end = Math.min(next.start, s.end);
      if (end > start)
        waits.push({ start, y: yOf(start), height: yOf(end) - yOf(start), duration: end - start });
    }
  }
  return {
    placed,
    gaps,
    ticks,
    waits,
    expanded,
    yOf,
    height: height + 28,
    threads,
    lanes: threads.length + laneEnds.length,
    columns,
    nowY: timed.some((b) => b.block.status === 'running') ? yOf(now) : undefined,
  };
};

/** Piecewise mapping shared by blocks, clock ticks and wait bands. */
const interpolate = (points: readonly { at: number; y: number }[], at: number): number => {
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (points[mid]!.at <= at) lo = mid;
    else hi = mid - 1;
  }
  const a = points[lo]!;
  const b = points[lo + 1];
  return b ? a.y + ((at - a.at) / (b.at - a.at)) * (b.y - a.y) : a.y;
};
