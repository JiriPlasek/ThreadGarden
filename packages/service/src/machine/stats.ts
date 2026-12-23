import * as os from 'node:os';
import { statfs } from 'node:fs/promises';
import type { MachineStats } from '@threadgarden/protocol';
import { macFreemem } from './mac-memory.js';

/** How often a connected machine reports its usage. */
export const STATS_INTERVAL_MS = 5_000;

/** Where the readings come from; tests replace these. */
export type StatsSources = {
  totalmem(): number;
  freemem(): number | Promise<number>;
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

/** Shortest wall-time window a CPU figure is worth reporting over. */
const MIN_CPU_WINDOW_MS = 1_000;

/** Samples memory, CPU, disk and uptime, and pushes a reading each interval while active (someone is watching). */
export class MachineStatsSampler {
  private readonly emit: (s: MachineStats) => void;
  private readonly sources: StatsSources;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly onError: (err: unknown) => void;
  private timer: NodeJS.Timeout | null = null;
  private baseline: (CpuTimes & { at: number }) | null = null;
  private running = false;
  private last: MachineStats | null = null;

  constructor(opts: {
    emit(s: MachineStats): void;
    sources?: Partial<StatsSources>;
    now?: () => number;
    intervalMs?: number;
    onError?: (err: unknown) => void;
  }) {
    this.emit = opts.emit;
    this.sources = {
      totalmem: os.totalmem,
      freemem: process.platform === 'darwin' ? macFreemem : os.freemem,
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

  /** Starts the interval (with a fresh CPU baseline) while someone is watching, and clears it when nobody is. */
  setActive(active: boolean): void {
    if (!active) {
      this.stop();
      return;
    }
    if (this.timer) return;
    this.baseline = { ...cpuTimes(this.sources.cpus()), at: this.now() };
    this.timer = setInterval(() => {
      this.tick().catch(this.onError);
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Takes a reading and sends it; skipped while the previous one is still running. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const timer = this.timer;
    try {
      const reading = await this.sample();
      // Stopped meanwhile: what it was for (a database) may be closed by now.
      if (this.timer === timer) this.emit(reading);
    } finally {
      this.running = false;
    }
  }

  async sample(): Promise<MachineStats> {
    const cpus = this.sources.cpus();
    const times = cpuTimes(cpus);
    const at = this.now();
    const before = this.baseline;
    let percent: number | null = null;
    if (!before) {
      this.baseline = { ...times, at };
    } else if (at - before.at >= MIN_CPU_WINDOW_MS) {
      // A shorter window would be noise, so the baseline stays where it is.
      this.baseline = { ...times, at };
      if (times.total - before.total > 0) {
        const busy = 1 - (times.idle - before.idle) / (times.total - before.total);
        percent = Math.round(Math.min(100, Math.max(0, 100 * busy)));
      }
    }
    let disk: MachineStats['disk'] = null;
    try {
      const fs = await this.sources.statfs(this.sources.home);
      disk = { total: fs.bsize * fs.blocks, free: fs.bsize * fs.bavail };
    } catch {
      // The home volume can't be read; report no disk figure.
    }
    const total = this.sources.totalmem();
    const free = await this.sources.freemem();
    const stats: MachineStats = {
      at,
      memory: { total, used: total - free },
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
