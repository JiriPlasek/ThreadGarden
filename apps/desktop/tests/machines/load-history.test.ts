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
    const places = [29, 31, 30, 32, 28].map((behind, i) => {
      const now = NOW + i * 5 * SECOND;
      h.add(reading(now - behind * SECOND, 40), now);
      const day = h.day(now);
      return day.minute - Number(Object.entries(byAge(day.ram)).find(([, v]) => v === 80)![0]);
    });
    expect(new Set(places)).toEqual(new Set([NOW / MINUTE - 90]));
  });

  it('ends with the newest reading, however far the clocks are apart', () => {
    for (const off of [0, -5, -40, 20, 40, 125, -140]) {
      const h = new LoadHistory();
      for (let i = 0; i < 36; i++) {
        const now = NOW + (2 + i * 5) * SECOND;
        h.add(reading(now + off * SECOND, 40 + i), now);
        // The minute may turn before the next one is there.
        for (const later of [0, 4]) {
          const day = h.day(now + later * SECOND);
          expect(day.ram.at(-1), `clock off by ${off} s, reading ${i}`).toBe(40 + i);
          expect(Math.abs(day.minute - Math.floor(now / MINUTE))).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('goes on with the time when no more readings come', () => {
    const h = new LoadHistory();
    h.add(reading(NOW, 40), NOW);
    expect(byAge(h.day(NOW + 2 * MINUTE).ram)).toEqual({ 2: 40 });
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

  it("has the day before a crash back once the machine's clock is right again", () => {
    const h = new LoadHistory();
    for (let ago = MACHINE_HISTORY_MINUTES; ago > 0; ago--)
      expect(h.add(reading(NOW - ago * MINUTE, 95), NOW - ago * MINUTE)).toBe(false);
    // It has no battery for its clock: that starts three days behind.
    expect(h.add(reading(NOW - 72 * HOUR, 30), NOW)).toBe(true);
    expect(byAge(h.day(NOW).ram)).toEqual({ 0: 30 });
    expect(h.since()).toBe(NOW);
    // The network is there, and the right time with it.
    expect(h.add(reading(NOW + MINUTE, 31), NOW + MINUTE)).toBe(true);
    const { ram } = h.day(NOW + MINUTE);
    expect(ram.slice(-3)).toEqual([95, null, 31]);
    expect(ram.filter((v) => v === 95)).toHaveLength(MACHINE_HISTORY_MINUTES - 2);
    expect(h.add(reading(NOW + 2 * MINUTE, 32), NOW + 2 * MINUTE)).toBe(false);
  });

  it('tells a clock that was set from one that is slowly behind', () => {
    const h = new LoadHistory();
    h.add(reading(NOW, 40), NOW);
    // By now it counts as a whole minute behind.
    expect(h.add(reading(NOW + 10 * SECOND, 41), NOW + MINUTE)).toBe(false);
    expect(byAge(h.day(NOW + MINUTE).ram)).toEqual({ 0: 41 });
    // Two more at once.
    expect(h.add(reading(NOW + 10 * SECOND, 42), NOW + 3 * MINUTE)).toBe(true);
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
