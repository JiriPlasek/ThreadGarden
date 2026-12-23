/** A machine's load over the last 24 hours, put together from its own record and what the app saw. */
import {
  addReading,
  MACHINE_HISTORY_MINUTES,
  minuteLoad,
  minuteOf,
  type MachineHistory,
  type MachineStats,
  type MinuteSums,
} from '@threadgarden/protocol';

const MINUTE_MS = 60_000;

/**
 * How far the machine's clock may stray from the full minutes it is taken to be
 * off by before they are counted anew. More than half a minute: a machine whose
 * clock is off by just that much would jump by a minute with every reading.
 */
const CLOCK_SLACK_MS = 45_000;

/** 24 hours by this PC's clock, an entry a minute in percent, null where nothing is known. */
export type Day = {
  /** The last entry's minute, counted from the epoch. */
  minute: number;
  ram: (number | null)[];
  cpu: (number | null)[];
};

type Load = { ram: number | null; cpu: number | null };

const higher = (a: number | null | undefined, b: number | null | undefined): number | null =>
  a == null ? (b ?? null) : b == null ? a : Math.max(a, b);

/** Whether a minute is one of the 24 hours up to `last`. */
const inDay = (minute: number, last: number): boolean =>
  minute > last - MACHINE_HISTORY_MINUTES && minute <= last;

/** Everything in it stands by the machine's own clock; only `day` and `since` tell it by this PC's. */
export class LoadHistory {
  /** What the app saw, combined per minute as the machine does it. */
  private seen = new Map<number, Load>();
  private sums: MinuteSums | null = null;
  private recorded = new Map<number, Load>();
  /** The minute the record was read in, which it had only in part. */
  private readIn = -Infinity;
  /** What to add to a minute of the machine's clock to have it by this PC's. */
  private shift = 0;

  /**
   * A reading, as it arrives at `now`. True: a clock was set since the one before,
   * so the machine would give another record now.
   */
  add = (s: MachineStats, now: number): boolean => {
    const off = now - s.at;
    const before = this.sums ? this.shift : null;
    if (Math.abs(off - this.shift * MINUTE_MS) > CLOCK_SLACK_MS)
      this.shift = Math.round(off / MINUTE_MS);
    this.sums = addReading(this.sums, s);
    const { minute, ram, cpu } = minuteLoad(this.sums);
    const started = !this.seen.has(minute);
    this.seen.set(minute, { ram, cpu });
    if (started) this.forget(minute);
    // By one minute it moves when the two clocks drift apart.
    return before !== null && Math.abs(this.shift - before) > 1;
  };

  /** The machine's own record: the last one it gave counts. */
  take = (record: MachineHistory): void => {
    const first = minuteOf(record.from);
    this.recorded = new Map(
      record.ram.map((ram, i) => [first + i, { ram, cpu: record.cpu[i] ?? null }]),
    );
    this.readIn = first + record.ram.length - 1;
  };

  /**
   * The 24 hours up to the newest reading while they come, else up to `now`. The
   * newest may stand a minute before this PC's or after it: no clock is right to
   * the second, and one minute turns before its first reading is there.
   */
  day = (now: number): Day => {
    const today = minuteOf(now);
    const newest = this.sums ? this.sums.minute + this.shift : today;
    const minute = Math.abs(newest - today) <= 1 ? newest : today;
    const first = minute - MACHINE_HISTORY_MINUTES + 1 - this.shift;
    const minutes = Array.from({ length: MACHINE_HISTORY_MINUTES }, (_, i) => {
      const recorded = this.recorded.get(first + i);
      const seen = this.seen.get(first + i);
      // The machine took more readings of a minute than the app saw. From the
      // one its record was read in on, the app has seen more of them.
      const [best, other] = first + i < this.readIn ? [recorded, seen] : [seen, recorded];
      return { ram: higher(recorded?.ram, seen?.ram), cpu: best?.cpu ?? other?.cpu ?? null };
    });
    return { minute, ram: minutes.map((m) => m.ram), cpu: minutes.map((m) => m.cpu) };
  };

  /** Since when the app has seen readings itself (ms), at most a day before the last; null: it hasn't. */
  since = (): number | null => {
    const last = this.sums?.minute;
    if (last === undefined) return null;
    const first = Math.min(...[...this.seen.keys()].filter((m) => inDay(m, last)));
    return (first + this.shift) * MINUTE_MS;
  };

  /**
   * Keeps the 24 hours up to `newest`, once there are more than two days of
   * minutes. Not sooner, as the machine's record does it: its clock may be wrong
   * for a while, and the hours before a crash would be the first to go.
   */
  private forget = (newest: number): void => {
    if (this.seen.size <= 2 * MACHINE_HISTORY_MINUTES) return;
    for (const m of this.seen.keys()) if (!inDay(m, newest)) this.seen.delete(m);
  };
}
