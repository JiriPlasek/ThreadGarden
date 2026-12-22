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

  /** A reading, as it arrives at `now`. */
  add = (s: MachineStats, now: number): void => {
    const off = now - s.at;
    if (Math.abs(off - this.shift * MINUTE_MS) > CLOCK_SLACK_MS)
      this.shift = Math.round(off / MINUTE_MS);
    this.sums = addReading(this.sums, s);
    const { minute, ram, cpu } = minuteLoad(this.sums);
    const started = !this.seen.has(minute);
    this.seen.set(minute, { ram, cpu });
    if (started) this.forget(minute);
  };

  /** The machine's own record: the last one it gave counts. */
  take = (record: MachineHistory): void => {
    const first = minuteOf(record.from);
    this.recorded = new Map(
      record.ram.map((ram, i) => [first + i, { ram, cpu: record.cpu[i] ?? null }]),
    );
    this.readIn = first + record.ram.length - 1;
  };

  day = (now: number): Day => {
    const minute = minuteOf(now);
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

  /** Since when the app has seen readings itself (ms), at most a day back; null: it hasn't. */
  since = (): number | null =>
    this.seen.size === 0 ? null : (Math.min(...this.seen.keys()) + this.shift) * MINUTE_MS;

  /**
   * Keeps the 24 hours up to `newest`. What lies ahead of it goes too: the
   * machine's clock was set back, and those minutes are about to come again.
   */
  private forget = (newest: number): void => {
    for (const minutes of [this.seen, this.recorded])
      for (const m of minutes.keys())
        if (m <= newest - MACHINE_HISTORY_MINUTES || m > newest) minutes.delete(m);
  };
}
