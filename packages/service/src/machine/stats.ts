import * as os from 'node:os';
import { statfs } from 'node:fs/promises';
import type { MachineStats } from '@threadgarden/protocol';

/** How often a connected machine reports its usage. */
export const STATS_INTERVAL_MS = 5_000;

/** Where the readings come from; tests replace these. */
export type StatsSources = {
  totalmem(): number;
  freemem(): number;
  cpus(): os.CpuInfo[];
  uptime(): number;
  statfs(path: string): Promise<{ bsize: number; blocks: number; bavail: number }>;
  home: string;
};

type CpuTimes = { idle: number; total: number };

const cpuTimes = (cpus: os.CpuInfo[]): CpuTimes => {
  let idle = 0;
  let total = 0;
  for (const { times: t } of cpus) {
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
};

/** Samples memory, CPU, disk and uptime, and pushes a reading each interval while someone is watching. */
export class MachineStatsSampler {
  private readonly emit: (s: MachineStats) => void;
  private readonly active: () => boolean;
  private readonly sources: StatsSources;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly onError: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private baseline: CpuTimes | null = null;
  private last: MachineStats | null = null;

  constructor(opts: {
    emit(s: MachineStats): void;
    active(): boolean;
    sources?: Partial<StatsSources>;
    now?: () => number;
    intervalMs?: number;
    onError?: (err: unknown) => void;
  }) {
    this.emit = opts.emit;
    this.active = opts.active;
    this.sources = {
      totalmem: os.totalmem,
      freemem: os.freemem,
      cpus: os.cpus,
      uptime: os.uptime,
      statfs,
      home: os.homedir(),
      ...opts.sources,
    };
    this.now = opts.now ?? Date.now;
    this.intervalMs = opts.intervalMs ?? STATS_INTERVAL_MS;
    this.onError = opts.onError ?? (() => {});
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(this.onError);
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** While nobody is connected only the CPU baseline is refreshed; otherwise take a reading and send it. */
  async tick(): Promise<void> {
    if (!this.active()) {
      this.baseline = cpuTimes(this.sources.cpus());
      return;
    }
    this.emit(await this.sample());
  }

  async sample(): Promise<MachineStats> {
    const cpus = this.sources.cpus();
    const times = cpuTimes(cpus);
    const before = this.baseline;
    this.baseline = times;
    let percent: number | null = null;
    if (before && times.total - before.total > 0) {
      const busy = 1 - (times.idle - before.idle) / (times.total - before.total);
      percent = Math.round(Math.min(100, Math.max(0, 100 * busy)));
    }
    let disk: MachineStats['disk'] = null;
    try {
      const fs = await this.sources.statfs(this.sources.home);
      disk = { total: fs.bsize * fs.blocks, free: fs.bsize * fs.bavail };
    } catch {
      // The home volume can't be read; report no disk figure.
    }
    const total = this.sources.totalmem();
    const stats: MachineStats = {
      at: this.now(),
      memory: { total, used: total - this.sources.freemem() },
      cpu: { percent, cores: cpus.length },
      disk,
      uptime: this.sources.uptime(),
    };
    this.last = stats;
    return stats;
  }

  /** The last reading if it is younger than one interval, otherwise a new one. */
  async latest(): Promise<MachineStats> {
    if (this.last && this.now() - this.last.at < this.intervalMs) return this.last;
    return this.sample();
  }
}
