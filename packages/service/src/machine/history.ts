import type { DatabaseSync } from 'node:sqlite';
import {
  MACHINE_HISTORY_MINUTES,
  addReading,
  loadOf,
  minuteLoad,
  minuteOf,
  type MachineHistory,
  type MachineStats,
  type MinuteLoad,
  type MinuteSums,
} from '@threadgarden/protocol';

/** How often a reading is taken for the record. */
export const HISTORY_INTERVAL_MS = 10_000;

/**
 * From this RAM (percent) on, a reading is written at once, not when its minute
 * ends: a machine that runs out of memory may kill this service next.
 */
const WRITE_AT_ONCE_RAM = 90;

/**
 * Old rows are deleted once there are more than this, not with every write: a
 * clock can be wrong for a while (after a crash, on a machine without a battery
 * for it), and by that clock the last day would be the first thing to go.
 */
const CLEANED_FROM_ROWS = 2 * MACHINE_HISTORY_MINUTES;

/**
 * This machine's own record of its last 24 hours (`machine.history`), a row a
 * minute in `machine_history`. It is kept as long as the service runs, whether
 * or not anybody is connected, so what went wrong at night shows in the morning.
 */
export class MachineHistoryRecorder {
  private readonly now: () => number;
  private readonly onError: (e: unknown) => void;
  /** The readings of the minute under way. */
  private sums: MinuteSums | null = null;
  /** The last write failed: reported once, not every minute, until one works again. */
  private failing = false;

  constructor(
    private readonly db: DatabaseSync,
    opts: { now?: () => number; onError?: (e: unknown) => void } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.onError = opts.onError ?? (() => {});
  }

  /** Takes a reading; bound, since it is the sampler's `emit`. Never throws. */
  readonly add = (s: MachineStats): void => {
    const before = this.sums;
    const sums = addReading(before, s);
    this.sums = sums;
    if (before && before.minute !== sums.minute) this.write(before);
    if (loadOf(s).ram >= WRITE_AT_ONCE_RAM) this.write(sums);
  };

  /** Writes the minute under way (the service is stopping). */
  flush(): void {
    if (this.sums) this.write(this.sums);
  }

  /**
   * The 24 hours up to now. The readings not written yet are in it: a minute is
   * written only with the first reading after it, and would be missing until then.
   */
  read(): MachineHistory {
    const last = minuteOf(this.now());
    const first = last - MACHINE_HISTORY_MINUTES + 1;
    const nothing = (): (number | null)[] =>
      Array.from({ length: MACHINE_HISTORY_MINUTES }, () => null);
    const ram = nothing();
    const cpu = nothing();
    const disk = nothing();
    const put = (l: MinuteLoad): void => {
      if (l.minute < first || l.minute > last) return;
      const i = l.minute - first;
      // As `write` joins them: the minute under way may have a row already.
      ram[i] = Math.max(ram[i] ?? 0, l.ram);
      cpu[i] = l.cpu ?? cpu[i] ?? null;
      disk[i] = l.disk ?? disk[i] ?? null;
    };
    const rows = this.db
      .prepare('SELECT minute, ram, cpu, disk FROM machine_history WHERE minute BETWEEN ? AND ?')
      .all(first, last) as MinuteLoad[];
    rows.forEach(put);
    if (this.sums) put(minuteLoad(this.sums));
    return { from: first * 60_000, ram, cpu, disk };
  }

  /**
   * Writes a minute. A row it already has is joined, not replaced: a service
   * killed for its memory is started again within seconds, and the calmer rest of
   * the minute must not wipe out the peak that killed it.
   */
  private write(sums: MinuteSums): void {
    const { minute, ram, cpu, disk } = minuteLoad(sums);
    try {
      this.db
        .prepare(
          `INSERT INTO machine_history (minute, ram, cpu, disk) VALUES (?, ?, ?, ?)
           ON CONFLICT (minute) DO UPDATE SET
             ram = MAX(ram, excluded.ram),
             cpu = COALESCE(excluded.cpu, cpu),
             disk = COALESCE(excluded.disk, disk)`,
        )
        .run(minute, ram, cpu, disk);
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM machine_history').get() as {
        n: number;
      };
      if (n > CLEANED_FROM_ROWS)
        this.db
          .prepare('DELETE FROM machine_history WHERE minute <= ? OR minute > ?')
          .run(minute - MACHINE_HISTORY_MINUTES, minute);
      this.failing = false;
    } catch (e) {
      if (!this.failing) this.onError(e);
      this.failing = true;
    }
  }
}
