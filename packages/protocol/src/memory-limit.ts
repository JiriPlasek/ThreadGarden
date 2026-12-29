import { z } from 'zod';

/**
 * Advertised in `hello` by a machine whose memory limit can be changed: a
 * headless Linux service that runs as its systemd user unit (WSL included).
 */
export const MEMORY_LIMIT_CAPABILITY = 'memory-limit';

/** No limit is set below this: the service and one agent need about as much. */
export const MIN_MEMORY_LIMIT_BYTES = 2 * 1024 ** 3;

export const MemoryLimitSchema = z.object({
  /** How much of the machine's memory the service and its agents may use together; null: no limit. */
  percent: z.number().int().min(0).max(100).nullable(),
  totalBytes: z.number().positive(),
  /** What they use now, without what Linux can take back at any time (cached files). */
  usedBytes: z.number().nonnegative(),
});
export type MemoryLimit = z.infer<typeof MemoryLimitSchema>;

export const MEMORY_LIMIT_ERRORS = {
  /** Too small for this machine, or for what runs on it now. */
  tooLow: 'MEMORY_LIMIT_TOO_LOW',
  /** systemd did not take it. */
  failed: 'MEMORY_LIMIT_FAILED',
} as const;
