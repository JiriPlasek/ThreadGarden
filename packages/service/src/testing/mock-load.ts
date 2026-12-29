/**
 * How loaded a mock machine says it is: made up, never the computer it runs
 * on. The README's pictures come from the mock, and a test that looks at a
 * figure must see the same one everywhere.
 */
import { MACHINE_HISTORY_MINUTES, minuteOf, type MinuteLoad } from '@threadgarden/protocol';
import type { MemoryLimiter } from '../machine/memory-limit.js';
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

/** How long ago, in minutes, a mock machine nearly filled its memory. */
export const MOCK_PEAK = 540;
/** When it was off, in minutes ago. */
export const MOCK_OFF = { from: 300, to: 210 };
/** When it built something for a while. */
const BUILD = { from: 930, to: 860 };

/** 1 at `at` minutes ago, and quickly less before and after it. */
const spike = (ago: number, at: number, minutes: number): number =>
  Math.exp(-Math.abs(ago - at) / minutes);

const whole = (percent: number): number => Math.round(Math.min(99, Math.max(1, percent)));

/**
 * The last 24 hours of a mock machine, the oldest minute first: calmer than it is
 * now, but for a build and a peak of its RAM, and with a gap. The same whenever
 * it is asked for.
 */
export const mockDay = (m: MockMachine, now: number = Date.now()): MinuteLoad[] => {
  const last = minuteOf(now);
  const full = m.ram + 0.85 * (100 - m.ram);
  const day: MinuteLoad[] = [];
  for (let ago = MACHINE_HISTORY_MINUTES - 1; ago >= 0; ago--) {
    if (ago < MOCK_OFF.from && ago >= MOCK_OFF.to) continue;
    const recent = spike(ago, 0, 40);
    const peak = spike(ago, MOCK_PEAK, 25);
    const building = ago < BUILD.from && ago >= BUILD.to;
    const ram = m.ram - 8 * (1 - recent) + 4 * sway(ago, 400);
    const cpu = m.cpu * (0.55 + 0.45 * recent + 0.25 * sway(ago, 47));
    day.push({
      minute: last - ago,
      ram: whole(ram + (full - ram) * peak + (building ? 0.2 * (full - ram) : 0)),
      cpu: whole(cpu + 35 * peak + (building ? 45 : 0)),
      disk: m.disk,
    });
  }
  return day;
};

/** A memory limit that is only remembered: a mock never touches the systemd of the computer it runs on. */
export const mockMemoryLimiter = (m: MockMachine): MemoryLimiter => {
  let percent: number | null = 75;
  const read = () => Promise.resolve({ percent, totalBytes: m.memoryGb * GB, usedBytes: 3.2 * GB });
  return {
    read,
    set: (p) => {
      percent = p;
      return read();
    },
  };
};
