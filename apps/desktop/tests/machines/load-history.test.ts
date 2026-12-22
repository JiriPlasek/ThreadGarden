import {
  MACHINE_HISTORY_MINUTES,
  type MachineHistory,
  type MachineStats,
} from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { LoadHistory, type Day } from '../../src/lib/machines/load-history';

/** A machine's last 24 hours: its own record, with what the app saw since, by this PC's clock. */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** A full minute on this PC's clock. */
const NOW = Date.UTC(2026, 11, 20, 12);

/** A reading the machine took at `at`, by its own clock. */
const reading = (at: number, ram: number, cpu: number | null = 10): MachineStats => ({
  at,
  memory: { total: 100, used: ram },
  cpu: { percent: cpu, cores: 4 },
  disk: null,
  uptime: 1,
});

type ByAge = Record<number, number>;

/** What the machine answers at `at` (its clock): the figures by how many minutes ago they were. */
const record = (at: number, ram: ByAge, cpu: ByAge = {}): MachineHistory => {
  const list = (figures: ByAge): (number | null)[] =>
    Array.from(
      { length: MACHINE_HISTORY_MINUTES },
      (_, i) => figures[MACHINE_HISTORY_MINUTES - 1 - i] ?? null,
    );
  return {
    from: (Math.floor(at / MINUTE) - MACHINE_HISTORY_MINUTES + 1) * MINUTE,
    ram: list(ram),
    cpu: list(cpu),
    disk: list({}),
  };
};

/** The figures of a day by how many minutes ago they were; the empty minutes left out. */
const byAge = (figures: Day['ram']): ByAge =>
  Object.fromEntries(figures.flatMap((v, i) => (v === null ? [] : [[figures.length - 1 - i, v]])));

describe('LoadHistory', () => {
  it('covers 24 hours, the current minute last', () => {
    const day = new LoadHistory().day(NOW + 30 * SECOND);
    expect(day.minute * MINUTE).toBe(NOW);
    expect(day.ram).toHaveLength(MACHINE_HISTORY_MINUTES);
    expect(day.cpu).toHaveLength(MACHINE_HISTORY_MINUTES);
    expect(byAge(day.ram)).toEqual({});
  });

  it('combines the readings of a minute as the service does', () => {
    const h = new LoadHistory();
    h.add(reading(NOW, 40, 10), NOW);
    h.add(reading(NOW + 5 * SECOND, 92, 31), NOW + 5 * SECOND);
    h.add(reading(NOW + 10 * SECOND, 55, null), NOW + 10 * SECOND);
    h.add(reading(NOW + MINUTE, 50, 7), NOW + MINUTE);
    const day = h.day(NOW + MINUTE);
    expect(byAge(day.ram)).toEqual({ 1: 92, 0: 50 });
    expect(byAge(day.cpu)).toEqual({ 1: 21, 0: 7 });
  });

  it("puts the machine's record under what the app saw", () => {
    const h = new LoadHistory();
    h.add(reading(NOW - 2 * MINUTE, 65, 50), NOW - 2 * MINUTE);
    h.add(reading(NOW, 41, 5), NOW);
    h.take(record(NOW, { 600: 97, 2: 60, 1: 58 }, { 600: 33, 2: 44, 1: 12 }));
    const day = h.day(NOW);
    // Of a minute both have: the higher RAM, and the CPU of the machine, which had more readings.
    expect(byAge(day.ram)).toEqual({ 600: 97, 2: 65, 1: 58, 0: 41 });
    expect(byAge(day.cpu)).toEqual({ 600: 33, 2: 44, 1: 12, 0: 5 });
  });

  it('takes the CPU of the minute the record was read in, and of later ones, from the app', () => {
    const h = new LoadHistory();
    h.take(record(NOW, { 0: 70 }, { 0: 10 }));
    expect(byAge(h.day(NOW).cpu)).toEqual({ 0: 10 });
    h.add(reading(NOW + 20 * SECOND, 60, 50), NOW + 20 * SECOND);
    h.add(reading(NOW + MINUTE, 61, 51), NOW + MINUTE);
    const day = h.day(NOW + MINUTE);
    expect(byAge(day.ram)).toEqual({ 1: 70, 0: 61 });
    expect(byAge(day.cpu)).toEqual({ 1: 50, 0: 51 });
  });

  it('replaces a record by a newer one', () => {
    const h = new LoadHistory();
    h.take(record(NOW, { 5: 70 }));
    h.take(record(NOW + 10 * MINUTE, { 15: 70, 3: 80 }));
    expect(byAge(h.day(NOW + 10 * MINUTE).ram)).toEqual({ 15: 70, 3: 80 });
  });

  it("shows a machine whose clock is ahead or behind by this PC's", () => {
    for (const off of [5 * MINUTE, -3 * HOUR]) {
      const h = new LoadHistory();
      h.take(record(NOW + off, { 90: 80, 1: 71 }));
      h.add(reading(NOW + off, 70), NOW);
      expect(byAge(h.day(NOW).ram)).toEqual({ 90: 80, 1: 71, 0: 70 });
      expect(h.since()).toBe(NOW);
    }
  });

  it("doesn't move by a minute when the clocks are half a minute apart", () => {
    const h = new LoadHistory();
    h.take(record(NOW, { 90: 80 }));
    const places = [29, 31, 30, 32, 28].map((ahead, i) => {
      const now = NOW + i * 5 * SECOND;
      h.add(reading(now - ahead * SECOND, 40), now);
      return byAge(h.day(now).ram)[90];
    });
    expect(places).toEqual([80, 80, 80, 80, 80]);
  });

  it('leaves the hours this PC slept empty, and is right before the next reading', () => {
    const h = new LoadHistory();
    h.add(reading(NOW, 40), NOW);
    expect(byAge(h.day(NOW + 3 * HOUR).ram)).toEqual({ 180: 40 });
    h.add(reading(NOW + 3 * HOUR, 45), NOW + 3 * HOUR);
    expect(byAge(h.day(NOW + 3 * HOUR).ram)).toEqual({ 180: 40, 0: 45 });
  });

  it('looks a day back at most', () => {
    const h = new LoadHistory();
    expect(h.since()).toBeNull();
    h.add(reading(NOW, 40), NOW);
    h.add(reading(NOW + 2 * MINUTE, 41), NOW + 2 * MINUTE);
    expect(h.since()).toBe(NOW);
    h.add(reading(NOW + 24 * HOUR, 45), NOW + 24 * HOUR);
    expect(h.since()).toBe(NOW + 2 * MINUTE);
    expect(byAge(h.day(NOW + 24 * HOUR).ram)).toEqual({ [1438]: 41, 0: 45 });
  });

  it("has the hour before a crash back once the machine's clock is right again", () => {
    const h = new LoadHistory();
    expect(h.add(reading(NOW - HOUR, 95), NOW - HOUR)).toBe(false);
    h.add(reading(NOW - HOUR + MINUTE, 99), NOW - HOUR + MINUTE);
    // It has no battery for its clock: that starts three days behind.
    expect(h.add(reading(NOW - 72 * HOUR, 30), NOW)).toBe(true);
    expect(byAge(h.day(NOW).ram)).toEqual({ 0: 30 });
    expect(h.since()).toBe(NOW);
    // The network is there, and the right time with it.
    expect(h.add(reading(NOW + MINUTE, 31), NOW + MINUTE)).toBe(true);
    expect(byAge(h.day(NOW + MINUTE).ram)).toEqual({ 61: 95, 60: 99, 0: 31 });
    expect(h.since()).toBe(NOW - HOUR);
    expect(h.add(reading(NOW + 2 * MINUTE, 32), NOW + 2 * MINUTE)).toBe(false);
  });

  it('keeps no more than two days of minutes, whatever its clock said', () => {
    const h = new LoadHistory();
    const ahead = NOW + 72 * HOUR;
    h.add(reading(ahead, 77), NOW);
    // For two days all is well, and the minute from ahead goes with the old ones.
    for (let i = 0; i < 2 * MACHINE_HISTORY_MINUTES; i++)
      h.add(reading(NOW + i * MINUTE, 40), NOW + i * MINUTE);
    h.add(reading(ahead + HOUR, 41), ahead + HOUR);
    expect(byAge(h.day(ahead + HOUR).ram)).toEqual({ 0: 41 });
  });
});
