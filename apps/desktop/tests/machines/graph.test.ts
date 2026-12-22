import { MACHINE_HISTORY_MINUTES } from '@threadgarden/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  average,
  highest,
  linesOf,
  mean,
  peak,
  spanOf,
  ticksOf,
  valueAt,
} from '../../src/lib/machines/graph';
import type { Day } from '../../src/lib/machines/load-history';

/** What the graphs of a machine's load draw and say. */

const minuteAt = (y: number, month: number, d: number, h: number, m = 0): number =>
  new Date(y, month - 1, d, h, m).getTime() / 60_000;

/** A day that ends in `minute`, with the figures by the minute they belong to. */
const dayOf = (
  minute: number,
  o: { ram?: Record<number, number>; cpu?: Record<number, number> } = {},
): Day => {
  const list = (figures: Record<number, number> = {}): (number | null)[] =>
    Array.from(
      { length: MACHINE_HISTORY_MINUTES },
      (_, i) => figures[minute - MACHINE_HISTORY_MINUTES + 1 + i] ?? null,
    );
  return { minute, ram: list(o.ram), cpu: list(o.cpu) };
};
/** The same figure for a stretch of minutes, the last one included. */
const stretch = (from: number, to: number, value: number): Record<number, number> =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, value]));

describe('what is drawn', () => {
  it('draws an hour minute by minute', () => {
    const now = 1_000_003;
    const span = spanOf('hour', now);
    expect(span).toEqual({ first: now - 59, step: 1, count: 60 });
    const day = dayOf(now, { ram: { [now - 60]: 99, [now - 59]: 40, [now - 58]: 41, [now]: 50 } });
    expect(linesOf(day.ram, day, span, peak)).toEqual([
      [
        { step: 0, value: 40 },
        { step: 1, value: 41 },
      ],
      [{ step: 59, value: 50 }],
    ]);
  });

  it('draws a day in full five minutes, the highest RAM and the average CPU of each', () => {
    const now = 1_000_003;
    const span = spanOf('day', now);
    // The last step is the five minutes under way: 1 000 000 to 1 000 004.
    expect(span).toEqual({ first: 1_000_000 - 287 * 5, step: 5, count: 288 });
    const figures = { [999_996]: 40, [999_998]: 60, [999_999]: 51, [1_000_000]: 70, [now]: 30 };
    const day = dayOf(now, { ram: figures, cpu: figures });
    expect(linesOf(day.ram, day, span, peak)).toEqual([
      [
        { step: 286, value: 60 },
        { step: 287, value: 70 },
      ],
    ]);
    expect(linesOf(day.cpu, day, span, mean)).toEqual([
      [
        { step: 286, value: 50 },
        { step: 287, value: 50 },
      ],
    ]);
  });

  it('starts a day within its 24 hours whatever the minute', () => {
    for (let now = 1_000_000; now < 1_000_005; now++) {
      const { first, step, count } = spanOf('day', now);
      expect(first).toBeGreaterThan(now - MACHINE_HISTORY_MINUTES);
      expect(first % 5).toBe(0);
      expect(first + step * (count - 1)).toBeLessThanOrEqual(now);
      expect(first + step * count).toBeGreaterThan(now);
    }
  });

  it('bridges two missing minutes and breaks at three', () => {
    const now = 1_000_059;
    const at = (...minutes: number[]) => Object.fromEntries(minutes.map((m) => [m, 40]));
    const steps = (range: 'hour' | 'day', ram: Record<number, number>) => {
      const day = dayOf(now, { ram });
      return linesOf(day.ram, day, spanOf(range, now), peak).map((l) => l.map((p) => p.step));
    };
    expect(steps('hour', at(now, now - 3, now - 7))).toEqual([[52], [56, 59]]);
    // Of a day, the minutes count, not the steps: 1 000 049 to 1 000 052 lacks two, 1 000 053 to 57 three.
    expect(steps('day', at(1_000_049, 1_000_052, 1_000_053, 1_000_057))).toEqual([
      [285, 286],
      [287],
    ]);
  });

  it('says what stands under the pointer', () => {
    const lines = [
      [
        { step: 3, value: 40 },
        { step: 5, value: 44 },
      ],
      [{ step: 9, value: 50 }],
    ];
    expect([3, 4, 5, 9, 10].map((step) => valueAt(lines, step))).toEqual([40, null, 44, 50, null]);
  });
});

describe('what stands beside it', () => {
  const now = 1_000_059;

  it('says when the highest RAM was first reached, in the range shown', () => {
    const day = dayOf(now, {
      ram: { [now - 300]: 99, [now - 299]: 99, [now - 20]: 80, [now]: 80 },
    });
    expect(highest(day, spanOf('day', now))).toEqual({ percent: 99, minute: now - 300 });
    expect(highest(day, spanOf('hour', now))).toEqual({ percent: 80, minute: now - 20 });
    expect(highest(dayOf(now), spanOf('day', now))).toBeNull();
  });

  it('says the average CPU of the range shown', () => {
    const day = dayOf(now, {
      cpu: { ...stretch(now - 200, now - 101, 80), ...stretch(now - 49, now, 11) },
    });
    expect(average(day, spanOf('day', now))).toBe(57);
    expect(average(day, spanOf('hour', now))).toBe(11);
    expect(average(dayOf(now), spanOf('hour', now))).toBeNull();
  });
});

describe('the times under it', () => {
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'Europe/Prague';
  });
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const labels = (range: 'hour' | 'day', now: number, width: number) =>
    ticksOf(spanOf(range, now), width).map((t) => t.label);

  it('stand at full hours of a day', () => {
    const now = minuteAt(2026, 12, 20, 14, 7);
    expect(labels('day', now, 620)).toEqual([
      '16:00',
      '18:00',
      '20:00',
      '22:00',
      '00:00',
      '02:00',
      '04:00',
      '06:00',
      '08:00',
      '10:00',
      '12:00',
      '14:00',
    ]);
    expect(ticksOf(spanOf('day', now), 620)[4]).toEqual({
      minute: minuteAt(2026, 12, 20, 0),
      label: '00:00',
    });
  });

  it('stand at full five minutes or quarters of an hour', () => {
    const now = minuteAt(2026, 12, 20, 14, 7);
    expect(labels('hour', now, 600)).toEqual([
      '13:10',
      '13:15',
      '13:20',
      '13:25',
      '13:30',
      '13:35',
      '13:40',
      '13:45',
      '13:50',
      '13:55',
      '14:00',
      '14:05',
    ]);
    expect(labels('hour', now, 200)).toEqual(['13:15', '13:30', '13:45', '14:00']);
  });

  it('are fewer in less room, 48 px apart at least', () => {
    const now = minuteAt(2026, 12, 20, 14, 7);
    expect(labels('day', now, 500)).toEqual([
      '15:00',
      '18:00',
      '21:00',
      '00:00',
      '03:00',
      '06:00',
      '09:00',
      '12:00',
    ]);
    expect(labels('day', now, 300)).toEqual(['18:00', '00:00', '06:00', '12:00']);
    expect(labels('day', now, 100)).toEqual(['00:00', '12:00']);
    for (const width of [100, 200, 300, 400, 500, 600, 700, 900]) {
      const span = spanOf('day', now);
      const at = ticksOf(span, width).map(
        (t) => ((t.minute - span.first) / (span.step * (span.count - 1))) * width,
      );
      for (const [i, x] of at.entries())
        if (i > 0) expect(x - at[i - 1]!).toBeGreaterThanOrEqual(48);
    }
  });

  it('stand at full local hours over a night the clocks change, none twice', () => {
    // 03:00 became 02:00.
    const autumn = minuteAt(2026, 10, 25, 9, 30);
    expect(labels('day', autumn, 620)).toEqual([
      '12:00',
      '14:00',
      '16:00',
      '18:00',
      '20:00',
      '22:00',
      '00:00',
      '02:00',
      '04:00',
      '06:00',
      '08:00',
    ]);
    // 02:00 became 03:00.
    const spring = minuteAt(2027, 3, 28, 9, 30);
    expect(labels('day', spring, 620)).toEqual([
      '10:00',
      '12:00',
      '14:00',
      '16:00',
      '18:00',
      '20:00',
      '22:00',
      '00:00',
      '04:00',
      '06:00',
      '08:00',
    ]);
  });
});
