import { describe, expect, it } from 'vitest';
import {
  MACHINE_STATS_CAPABILITY,
  MachineInfoSchema,
  MachineStatsSchema,
  events,
  methods,
} from '../src/index.js';

const full = {
  at: 1,
  memory: { total: 16e9, used: 14e9 },
  cpu: { percent: 37, cores: 8 },
  disk: { total: 250e9, free: 120e9 },
  uptime: 3600,
};

describe('machine stats', () => {
  it('accepts a full reading', () => {
    expect(MachineStatsSchema.parse(full)).toEqual(full);
  });

  it('reads a malformed cpu percent, disk or uptime as absent', () => {
    const parsed = MachineStatsSchema.parse({
      ...full,
      cpu: { percent: 'x', cores: 8 },
      disk: 'x',
      uptime: -1,
    });
    expect(parsed.cpu.percent).toBeNull();
    expect(parsed.disk).toBeNull();
    expect(parsed.uptime).toBe(0);
  });

  it('has the method, the event and the capability', () => {
    expect(methods['machine.stats']).toBeDefined();
    expect(events['machine.stats']).toBeDefined();
    expect(MACHINE_STATS_CAPABILITY).toBe('machine-stats');
  });

  it('MachineInfo carries an optional distro', () => {
    const base = {
      id: 'm',
      name: 'M',
      platform: 'linux',
      headless: true,
      home: '/h',
      capabilities: [],
    };
    expect(MachineInfoSchema.parse({ ...base, distro: 'Ubuntu' }).distro).toBe('Ubuntu');
    expect(MachineInfoSchema.parse(base).distro).toBeUndefined();
    expect(MachineInfoSchema.parse({ ...base, distro: 5 }).distro).toBeUndefined();
  });
});
