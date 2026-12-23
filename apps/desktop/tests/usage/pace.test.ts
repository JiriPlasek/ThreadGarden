import type { UsageWindow } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { atTimeText } from '../../src/lib/format/usage';
import {
  WEEK_MS,
  elapsedShare,
  lastReset,
  projectionText,
  weekSeries,
  weeklyForecast,
} from '../../src/lib/usage/pace';

const H = 3_600_000;
const now = Date.UTC(2026, 11, 17, 10, 0, 0);
const resetsAt = now + 80 * H;
const start = now - 88 * H;

const week = (over: Partial<UsageWindow> = {}): UsageWindow => ({
  key: 'seven_day',
  utilization: 23,
  resetsAt,
  observedAt: now,
  source: 'usage',
  ...over,
});

const HISTORY = [
  { at: now - 60 * H, utilization: 5 },
  { at: now - 10 * H, utilization: 17 },
  // Watched from here on: an unchanged reading an hour on, then the climb.
  { at: now - 3.5 * H, utilization: 17 },
  { at: now - 2.75 * H, utilization: 19 },
  { at: now - 1.5 * H, utilization: 21 },
  { at: now - 0.5 * H, utilization: 23 },
];

describe('elapsedShare', () => {
  it('is how much of the window has passed', () => {
    expect(elapsedShare(week({ key: 'five_hour', resetsAt: now + 2 * H }), now)).toBeCloseTo(0.6);
    expect(elapsedShare(week(), now)).toBeCloseTo(88 / 168);
  });

  it('is unknown without a known length or reset, or once the window has reset', () => {
    expect(elapsedShare(week({ key: 'codex:x:primary' }), now)).toBeUndefined();
    expect(elapsedShare(week({ resetsAt: undefined }), now)).toBeUndefined();
    expect(elapsedShare(week({ resetsAt: now - 1 }), now)).toBeUndefined();
  });
});

describe('weekSeries', () => {
  it("is this window's readings up to now, then the use now", () => {
    const history = [
      { at: start - 1, utilization: 80 },
      ...HISTORY,
      { at: now + 1, utilization: 30 },
    ];
    expect(weekSeries(week({ history }), now)).toEqual([...HISTORY, { at: now, utilization: 23 }]);
  });

  it('ends when the use was last seen, not now', () => {
    const observedAt = now - 0.25 * H;
    expect(weekSeries(week({ observedAt, history: HISTORY }), now).at(-1)).toEqual({
      at: observedAt,
      utilization: 23,
    });
  });
});

describe('lastReset', () => {
  const at = (...uses: number[]) => uses.map((utilization, i) => ({ at: i, utilization }));

  it('is the first reading after the use last went down', () => {
    expect(lastReset(at(90, 100, 0, 5, 40, 2, 7))).toEqual({ at: 5, utilization: 2 });
  });

  it('is none while the use only grows, or two machines round it apart', () => {
    expect(lastReset(at(5, 9, 23))).toBeUndefined();
    expect(lastReset(at(23, 24, 23, 24, 22))).toBeUndefined();
    expect(lastReset(at(23))).toBeUndefined();
  });

  it('goes by whole percent, as the service does', () => {
    expect(lastReset(at(100, 97.4))).toEqual({ at: 1, utilization: 97.4 });
    expect(lastReset(at(100, 97.6))).toBeUndefined();
  });
});

describe('weeklyForecast', () => {
  it('extrapolates the whole week and the last 3 hours', () => {
    const f = weeklyForecast(week({ history: HISTORY }), now)!;
    expect(f.week.kind).toBe('ends');
    expect(f.week.kind === 'ends' && f.week.utilization).toBeCloseTo(23 + (23 / 88) * 80);
    expect(f.recent).toEqual({ kind: 'limit', at: now + 38.5 * H });
  });

  it('without readings yet, only the week pace predicts', () => {
    const f = weeklyForecast(week({ history: [] }), now)!;
    expect(f.week.kind).toBe('ends');
    expect(f.recent).toEqual({ kind: 'unknown' });
  });

  it('from a service that keeps no readings, there is no recent prediction at all', () => {
    const f = weeklyForecast(week(), now)!;
    expect(f.week.kind).toBe('ends');
    expect(f.recent).toBeUndefined();
  });

  it('in the first 3 hours of the window, the week pace says nothing yet', () => {
    const f = weeklyForecast(week({ utilization: 1, resetsAt: now + WEEK_MS - 2 * 60_000 }), now)!;
    expect(f.week).toEqual({ kind: 'unknown' });
  });

  it('use that changed across a gap nobody watched leaves the last 3 hours unknown', () => {
    const seen = now - 5 * 60_000;
    const history = [
      { at: now - 15 * H, utilization: 40 },
      { at: seen, utilization: 45 },
    ];
    const f = weeklyForecast(week({ utilization: 45, observedAt: seen, history }), now)!;
    expect(f.recent).toEqual({ kind: 'unknown' });
  });

  it('nothing seen in the last 3 hours leaves them unknown, not idle', () => {
    const history = [{ at: now - 10 * H, utilization: 23 }];
    const f = weeklyForecast(week({ observedAt: now - 4 * H, history }), now)!;
    expect(f.recent).toEqual({ kind: 'unknown' });
  });

  it('a window younger than 3 hours counts all its use as recent', () => {
    const history = [{ at: now - 0.5 * H, utilization: 6 }];
    const w = week({ utilization: 6, resetsAt: now + WEEK_MS - 2 * H, history });
    const recent = weeklyForecast(w, now)!.recent!;
    expect(recent.kind).toBe('limit');
    expect(recent.kind === 'limit' && Math.abs(recent.at - (now + 47 * H))).toBeLessThan(1000);
  });

  it('no use over the last 3 hours is idle', () => {
    const history = [{ at: now - 10 * H, utilization: 23 }];
    expect(weeklyForecast(week({ history }), now)!.recent).toEqual({ kind: 'idle' });
  });

  it('use that stays at a fraction of a percent is idle, against readings in whole percent', () => {
    const heartbeats = [5, 4, 3, 2, 1].map((h) => ({ at: now - h * H, utilization: 20 }));
    const flat = weeklyForecast(week({ utilization: 20.4, history: heartbeats }), now)!;
    expect(flat.recent).toEqual({ kind: 'idle' });
    // The week pace still goes from the precise use.
    expect(flat.week.kind === 'ends' && flat.week.utilization).toBeCloseTo(20.4 + (20.4 / 88) * 80);
    // Nor is 20 then and 20.4 now a change across hours nobody watched.
    const history = [{ at: now - 10 * H, utilization: 20 }];
    const gap = weeklyForecast(week({ utilization: 20.4, history }), now)!;
    expect(gap.recent).toEqual({ kind: 'idle' });
  });

  it('after a reset before its time, only the use since then predicts', () => {
    const history = [
      { at: now - 20 * H, utilization: 90 },
      { at: now - 12 * H, utilization: 100 },
      { at: now - 10 * H, utilization: 3 },
      { at: now - 3.5 * H, utilization: 17 },
      { at: now - 2.75 * H, utilization: 19 },
    ];
    const f = weeklyForecast(week({ history }), now)!;
    expect(f.week).toEqual({ kind: 'limit', at: now + 38.5 * H });
    expect(f.recent).toEqual({ kind: 'limit', at: now + 38.5 * H });
  });

  it('in the first 3 hours after such a reset, nothing is predicted yet', () => {
    const history = [
      { at: now - 12 * H, utilization: 100 },
      { at: now - 2 * H, utilization: 0 },
      { at: now - 1 * H, utilization: 10 },
    ];
    const f = weeklyForecast(week({ history }), now)!;
    expect(f).toEqual({ week: { kind: 'unknown' }, recent: { kind: 'unknown' } });
  });

  it('predicts nothing once the limit is reached, for other windows, or after the reset', () => {
    expect(weeklyForecast(week({ status: 'rejected' }), now)).toBeUndefined();
    expect(weeklyForecast(week({ utilization: 100 }), now)).toBeUndefined();
    expect(weeklyForecast(week({ key: 'five_hour', resetsAt: now + H }), now)).toBeUndefined();
    expect(weeklyForecast(week({ resetsAt: now - 1 }), now)).toBeUndefined();
  });
});

describe('projectionText', () => {
  it('says where a prediction ends, or when it reaches the limit', () => {
    expect(projectionText('Week pace', { kind: 'ends', utilization: 47.6 }, now)).toBe(
      'Week pace: ends ≈ 48%',
    );
    const at = now + 30 * H;
    expect(projectionText('Last 3 h', { kind: 'limit', at }, now)).toBe(
      `Last 3 h: limit ${atTimeText(at, now)}`,
    );
    expect(projectionText('Last 3 h', { kind: 'idle' }, now)).toBe('Last 3 h: no use');
    expect(projectionText('Week pace', { kind: 'unknown' }, now)).toBe(
      'Week pace: not enough data yet',
    );
  });
});
