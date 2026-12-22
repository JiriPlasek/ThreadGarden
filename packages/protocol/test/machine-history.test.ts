import { describe, expect, it } from 'vitest';
import {
  MACHINE_HISTORY_CAPABILITY,
  MACHINE_HISTORY_MINUTES,
  MachineHistorySchema,
  addReading,
  loadOf,
  methods,
  minuteLoad,
  minuteOf,
  type MachineStats,
  type MinuteSums,
} from '../src/index.js';

const MIN = 60_000;

/** A reading at `at` (ms) with these figures, in percent. */
const reading = (
  at: number,
  ram: number,
  cpu: number | null,
  disk: number | null,
): MachineStats => ({
  at,
  memory: { total: 2000, used: 20 * ram },
  cpu: { percent: cpu, cores: 8 },
  disk: disk === null ? null : { total: 500, free: 500 - 5 * disk },
  uptime: 3600,
});

const put = (...readings: MachineStats[]): MinuteSums =>
  readings.reduce<MinuteSums | null>(addReading, null)!;

describe('a minute of readings', () => {
  it('takes the highest RAM, the average CPU and the last disk of a minute', () => {
    const sums = put(
      reading(100 * MIN, 40, null, 60),
      reading(100 * MIN + 20_000, 92, 10, null),
      reading(100 * MIN + 59_999, 55, 31, 61),
    );
    expect(sums.minute).toBe(100);
    expect(minuteLoad(sums)).toEqual({ minute: 100, ram: 92, cpu: 21, disk: 61 });
  });

  it('keeps an earlier disk when the last reading has none', () => {
    const sums = put(reading(100 * MIN, 40, 10, 60), reading(100 * MIN + 10_000, 40, 10, null));
    expect(minuteLoad(sums).disk).toBe(60);
  });

  it('knows no CPU and no disk when no reading had them', () => {
    const sums = put(reading(100 * MIN, 40, null, null), reading(100 * MIN + 1, 41, null, null));
    expect(minuteLoad(sums)).toEqual({ minute: 100, ram: 41, cpu: null, disk: null });
  });

  it('starts over in another minute, also an earlier one', () => {
    const before = put(reading(100 * MIN, 92, 80, 60));
    const next = addReading(before, reading(101 * MIN, 40, 10, null));
    expect(minuteLoad(next)).toEqual({ minute: 101, ram: 40, cpu: 10, disk: null });
    // The clock was set back.
    const earlier = addReading(before, reading(40 * MIN, 30, 20, 61));
    expect(minuteLoad(earlier)).toEqual({ minute: 40, ram: 30, cpu: 20, disk: 61 });
    // What was put together before stays as it was.
    expect(minuteLoad(before)).toEqual({ minute: 100, ram: 92, cpu: 80, disk: 60 });
  });

  it('counts the minutes since the epoch', () => {
    expect([0, MIN - 1, MIN, 100 * MIN + 59_999].map(minuteOf)).toEqual([0, 0, 1, 100]);
  });
});

describe('loadOf', () => {
  it('gives a reading in whole percent', () => {
    const s = reading(1, 0, 36.6, 0);
    s.memory = { total: 16e9, used: 14.6e9 };
    s.disk = { total: 500e9, free: 120e9 };
    expect(loadOf(s)).toEqual({ ram: 91, cpu: 37, disk: 76 });
    expect(loadOf(reading(1, 40, null, null))).toEqual({ ram: 40, cpu: null, disk: null });
  });

  it('reads a machine without memory figures as 0 %, not NaN', () => {
    const s = reading(1, 0, 10, 0);
    s.memory = { total: 0, used: 0 };
    s.disk = { total: 0, free: 0 };
    expect(loadOf(s)).toEqual({ ram: 0, cpu: 10, disk: 0 });
  });

  it('never leaves 0 to 100, whatever a system reports', () => {
    // More free than there is, and more used: an answer with such a figure is refused whole.
    const s = reading(1, 0, 101, 0);
    s.memory = { total: 100, used: 130 };
    s.disk = { total: 100, free: 120 };
    expect(loadOf(s)).toEqual({ ram: 100, cpu: 100, disk: 0 });
  });
});

describe('machine.history', () => {
  const minutes = (figure: number | null): (number | null)[] =>
    Array.from({ length: MACHINE_HISTORY_MINUTES }, () => figure);
  const full = { from: 28_000_000 * MIN, ram: minutes(48), cpu: minutes(12), disk: minutes(61) };

  it('parses an answer with nulls, refuses one with a figure over 100', () => {
    const gaps = { ...full, ram: minutes(null), cpu: minutes(null), disk: minutes(null) };
    gaps.ram[7] = 100;
    gaps.cpu[7] = 0;
    expect(MachineHistorySchema.parse(gaps)).toEqual(gaps);
    for (const figure of [101, -1, 48.5, '48']) {
      const ram = [...full.ram.slice(1), figure];
      expect(MachineHistorySchema.safeParse({ ...full, ram }).success, `${figure}`).toBe(false);
    }
  });

  it('always has a day of minutes: the last entry is the current one', () => {
    expect(MACHINE_HISTORY_MINUTES).toBe(24 * 60);
    expect(MachineHistorySchema.safeParse(full).success).toBe(true);
    for (const part of ['ram', 'cpu', 'disk'] as const) {
      const short = { ...full, [part]: full[part].slice(1) };
      expect(MachineHistorySchema.safeParse(short).success, part).toBe(false);
    }
  });

  it('has the method and the capability', () => {
    expect(methods['machine.history'].params.parse({})).toEqual({});
    expect(methods['machine.history'].result.parse(full)).toEqual(full);
    expect(MACHINE_HISTORY_CAPABILITY).toBe('machine-history');
  });
});
