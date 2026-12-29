import { readFile } from 'node:fs/promises';
import os from 'node:os';
import {
  MEMORY_LIMIT_ERRORS,
  MIN_MEMORY_LIMIT_BYTES,
  type MemoryLimit,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { runCommand, type Run } from '../update/updater.js';

export interface MemoryLimiter {
  read(): Promise<MemoryLimit>;
  /** Sets the limit, at once and for good; null takes it away. */
  set(percent: number | null): Promise<MemoryLimit>;
}

export type MemoryLimitDeps = {
  /** The systemd user unit the service must run as (`packaging/headless`). */
  unit?: string;
  readFile?: (path: string) => Promise<string>;
  run?: Run;
  totalBytes?: number;
};

const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/**
 * The limit on the memory of the service and everything it runs: `MemoryMax` of
 * its systemd unit. systemd is the only one that keeps it (a drop-in of its own,
 * which updates leave alone), so a change made in a terminal shows here too.
 *
 * Undefined where there is nothing to set: the service was started by hand, or
 * this systemd does not hand the memory controller to user units.
 */
export const findMemoryLimiter = async (
  deps: MemoryLimitDeps = {},
): Promise<MemoryLimiter | undefined> => {
  const unit = deps.unit ?? 'threadgarden.service';
  const file = deps.readFile ?? ((p: string) => readFile(p, 'utf8'));
  const run = deps.run ?? runCommand;
  const totalBytes = deps.totalBytes ?? os.totalmem();

  let dir: string;
  try {
    const own = /^0::(\/.*)$/m.exec(await file('/proc/self/cgroup'))?.[1];
    if (!own?.endsWith(`/${unit}`)) return undefined;
    dir = `/sys/fs/cgroup${own}`;
    await file(`${dir}/memory.max`);
  } catch {
    return undefined;
  }

  const read = async (): Promise<MemoryLimit> => {
    const max = (await file(`${dir}/memory.max`)).trim();
    const stat = await file(`${dir}/memory.stat`);
    // Memory that belongs to programs: files in the cache count towards the limit,
    // but Linux drops those before it ends anything.
    const usedBytes = Number(/^anon (\d+)$/m.exec(stat)?.[1] ?? 0);
    const percent =
      max === 'max' ? null : Math.min(100, Math.round((Number(max) / totalBytes) * 100));
    return { percent, totalBytes, usedBytes };
  };

  return {
    read,
    set: async (percent) => {
      if (percent !== null) {
        const bytes = (totalBytes * percent) / 100;
        if (bytes < MIN_MEMORY_LIMIT_BYTES)
          throw new ServiceError(
            MEMORY_LIMIT_ERRORS.tooLow,
            `The limit must be at least ${gb(MIN_MEMORY_LIMIT_BYTES)}.`,
          );
        // Linux would end agents at once to get below it.
        const { usedBytes } = await read();
        if (bytes < usedBytes * 1.1)
          throw new ServiceError(
            MEMORY_LIMIT_ERRORS.tooLow,
            `Threadgarden and its agents use ${gb(usedBytes)} right now. Choose a higher limit, or stop some agents first.`,
          );
      }
      const value = percent === null ? 'infinity' : `${percent}%`;
      const r = await run('systemctl', ['--user', 'set-property', unit, `MemoryMax=${value}`]);
      if (r.code !== 0)
        throw new ServiceError(
          MEMORY_LIMIT_ERRORS.failed,
          `systemd did not change the limit: ${r.stderr.trim() || `exit code ${r.code}`}`,
        );
      return read();
    },
  };
};
