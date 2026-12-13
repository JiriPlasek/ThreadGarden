import { z } from 'zod';

/**
 * Machine usage (protocol 17): what a machine is using right now, for the
 * Machines page. Advertised in `hello` by a service that answers `machine.stats`
 * and pushes the `machine.stats` event while a client is connected.
 */
export const MACHINE_STATS_CAPABILITY = 'machine-stats';

/**
 * One reading. Bytes are bytes; `cpu.percent` is null until a second sample
 * exists, `disk` is null when the home volume can't be read. A malformed part
 * reads as absent rather than failing the whole reading.
 */
export const MachineStatsSchema = z.object({
  /** When the reading was taken (ms since the epoch). */
  at: z.number(),
  memory: z.object({ total: z.number(), used: z.number() }),
  cpu: z.object({
    percent: z.number().nullable().catch(null),
    cores: z.number(),
  }),
  disk: z.object({ total: z.number(), free: z.number() }).nullable().catch(null),
  /** Seconds since the machine booted. */
  uptime: z.number().nonnegative().catch(0),
});
export type MachineStats = z.infer<typeof MachineStatsSchema>;
