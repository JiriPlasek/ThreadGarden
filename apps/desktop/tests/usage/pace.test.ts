import type { UsageWindow } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { atTimeText } from '../../src/lib/format/usage';
import {
  WEEK_MS,
  elapsedShare,
  projectionText,
  useAt,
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
  { at: now - H, utilization: 23 },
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

describe('useAt', () => {
  it('is the last reading at or before the time, 0 at the start, unknown before the first', () => {
    expect(useAt(HISTORY, start, now - 70 * H)).toBeUndefined();
    expect(useAt(HISTORY, start, now - 60 * H)).toBe(5);
    expect(useAt(HISTORY, start, now - 3 * H)).toBe(17);
    expect(useAt(HISTORY, start, start)).toBe(0);
  });

  it('ignores readings from before the window started', () => {
    expect(useAt([{ at: start - 1, utilization: 80 }], start, now)).toBeUndefined();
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
});

describe('weeklyForecast', () => {
  it('extrapolates the whole week and the last 3 hours', () => {
    const f = weeklyForecast(week({ history: HISTORY }), now)!;
    expect(f.week.kind).toBe('ends');
    expect(f.week.kind === 'ends' && f.week.utilization).toBeCloseTo(23 + (23 / 88) * 80);
    expect(f.recent).toEqual({ kind: 'limit', at: now + 38.5 * H });
  });

  it('without readings yet, only the week pace predicts', () => {
    const f = weeklyForecast(week(), now)!;
    expect(f.week.kind).toBe('ends');
    expect(f.recent).toEqual({ kind: 'unknown' });
  });

  it('in the first 3 hours of the window, the week pace says nothing yet', () => {
    const f = weeklyForecast(week({ utilization: 1, resetsAt: now + WEEK_MS - 2 * 60_000 }), now)!;
    expect(f.week).toEqual({ kind: 'unknown' });
  });

  it('no use over the last 3 hours is idle', () => {
    const history = [{ at: now - 10 * H, utilization: 23 }];
    expect(weeklyForecast(week({ history }), now)!.recent).toEqual({ kind: 'idle' });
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
