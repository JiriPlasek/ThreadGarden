/**
 * How loaded a mock machine says it is: made up, never the computer it runs
 * on. The README's pictures come from the mock, and a test that looks at a
 * figure must see the same one everywhere.
 */
import type { StatsSources } from '../machine/stats.js';

export type MockMachine = {
  /** Percent, about which it sways. */
  ram: number;
  cpu: number;
  /** Percent; stays. */
  disk: number;
  cores: number;
  memoryGb: number;
  diskGb: number;
  upDays: number;
};

const GB = 1024 ** 3;
const BLOCK = 4096;

/** From -1 to 1, never quite the same twice. */
const sway = (t: number, periodMs: number): number =>
  0.6 * Math.sin((2 * Math.PI * t) / periodMs) +
  0.4 * Math.sin((2 * Math.PI * t) / (periodMs * 0.37));

export const mockLoad = (m: MockMachine, now: () => number = Date.now): StatsSources => {
  const start = now();
  // What a core has done so far, as the system counts it. Moved on whenever somebody reads it,
  // so two samplers see one load.
  let read = start;
  let busy = 0;
  return {
    totalmem: () => m.memoryGb * GB,
    freemem: () => m.memoryGb * GB * (1 - (m.ram + 2.5 * sway(now(), 1_500_000)) / 100),
    cpus: () => {
      const t = now();
      busy += ((t - read) * (m.cpu + 0.4 * m.cpu * sway(t, 90_000))) / 100;
      read = t;
      const times = { user: busy, nice: 0, sys: 0, irq: 0, idle: t - start - busy };
      return Array.from({ length: m.cores }, () => ({ model: 'Mock CPU', speed: 3_000, times }));
    },
    uptime: () => m.upDays * 86_400 + (now() - start) / 1_000,
    statfs: () => {
      const blocks = (m.diskGb * GB) / BLOCK;
      return Promise.resolve({ bsize: BLOCK, blocks, bavail: blocks * (1 - m.disk / 100) });
    },
    home: '/home/mock',
  };
};
