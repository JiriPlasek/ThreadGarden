import { z } from 'zod';
import type { MachineStats } from './machine-stats.js';

/**
 * A machine's own record of its load over the last 24 hours (protocol 17), kept
 * whether or not anybody is connected. Advertised in `hello` by a service that
 * answers `machine.history`: one with a database, where the record is.
 */
export const MACHINE_HISTORY_CAPABILITY = 'machine-history';

/** How many minutes the record goes back, the current one included. */
export const MACHINE_HISTORY_MINUTES = 1440;

const MINUTE_MS = 60_000;

const figures = z
  .array(z.number().int().min(0).max(100).nullable())
  .length(MACHINE_HISTORY_MINUTES);

/**
 * One entry a minute in whole percent, null where nothing was recorded. The
 * last entry is the current minute, so a figure's place gives its time.
 */
export const MachineHistorySchema = z.object({
  /** When the first entry's minute began (ms since the epoch). */
  from: z.number(),
  /** The highest of the minute. */
  ram: figures,
  /** The average of the minute. */
  cpu: figures,
  /** The last of the minute. */
  disk: figures,
});
export type MachineHistory = z.infer<typeof MachineHistorySchema>;

/** Kept within 0 to 100: one figure past them, and `MachineHistorySchema` refuses the whole day. */
const percentOf = (part: number, whole: number): number =>
  whole > 0 ? Math.min(100, Math.max(0, Math.round((part / whole) * 100))) : 0;

/** A reading in whole percent. */
export const loadOf = (
  s: MachineStats,
): { ram: number; cpu: number | null; disk: number | null } => ({
  ram: percentOf(s.memory.used, s.memory.total),
  cpu: s.cpu.percent === null ? null : percentOf(s.cpu.percent, 100),
  disk: s.disk ? percentOf(s.disk.total - s.disk.free, s.disk.total) : null,
});

/** A minute's figures: the highest RAM, the average CPU, the last disk. */
export type MinuteLoad = { minute: number; ram: number; cpu: number | null; disk: number | null };

/** One minute's readings so far. Read only `minute` from it: `minuteLoad` gives the figures. */
export type MinuteSums = {
  minute: number;
  ram: number;
  cpu: number;
  /** How many readings had a CPU figure: one without doesn't count as 0 %. */
  cpuReadings: number;
  disk: number | null;
};

/** The minute a moment (ms) lies in, counted from the epoch. */
export const minuteOf = (at: number): number => Math.floor(at / MINUTE_MS);

/**
 * Adds a reading to its minute; one of another minute starts over, also an
 * earlier one (the clock was set back). Here rather than in the service, so
 * that the app, which carries the record on with live readings, does it alike.
 */
export const addReading = (sums: MinuteSums | null, s: MachineStats): MinuteSums => {
  const minute = minuteOf(s.at);
  const load = loadOf(s);
  const same = sums?.minute === minute ? sums : null;
  return {
    minute,
    // The highest, as a build can fill the memory and be killed within seconds.
    ram: Math.max(same?.ram ?? 0, load.ram),
    cpu: (same?.cpu ?? 0) + (load.cpu ?? 0),
    cpuReadings: (same?.cpuReadings ?? 0) + (load.cpu === null ? 0 : 1),
    disk: load.disk ?? same?.disk ?? null,
  };
};

export const minuteLoad = (sums: MinuteSums): MinuteLoad => ({
  minute: sums.minute,
  ram: sums.ram,
  cpu: sums.cpuReadings > 0 ? Math.round(sums.cpu / sums.cpuReadings) : null,
  disk: sums.disk,
});
