import { loadOf, type MachineStats } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { MachineStatsSampler } from '../../src/machine/stats.js';
import { mockLoad } from '../../src/testing/mock-load.js';

const GB = 1024 ** 3;

/** The README's pictures come from the mock: what it says of itself must be nobody's real machine. */
describe('a mock machine’s made-up load', () => {
  const machine = { ram: 48, cpu: 15, disk: 61, cores: 16, memoryGb: 32, diskGb: 1024, upDays: 3 };

  it('is the machine it was told to be', async () => {
    let now = 1_000_000;
    const clock = () => now;
    const sampler = new MachineStatsSampler({
      emit: () => {},
      sources: mockLoad(machine, clock),
      now: clock,
    });
    await sampler.sample();
    now += 60_000;
    const stats = await sampler.sample();

    expect(stats.memory.total).toBe(32 * GB);
    expect(stats.cpu.cores).toBe(16);
    expect(stats.disk?.total).toBe(1024 * GB);
    expect(stats.uptime).toBe(3 * 86_400 + 60);
    expect(loadOf(stats).disk).toBe(61);
  });

  it('stays near its figures for a day, and moves', async () => {
    let now = 1_000_000;
    const clock = () => now;
    const sampler = new MachineStatsSampler({
      emit: () => {},
      sources: mockLoad(machine, clock),
      now: clock,
    });
    await sampler.sample();
    const seen: MachineStats[] = [];
    for (let i = 0; i < 2_000; i++) {
      now += 43_000;
      seen.push(await sampler.sample());
    }
    const ram = seen.map((s) => loadOf(s).ram);
    const cpu = seen.map((s) => loadOf(s).cpu!);

    expect(Math.min(...ram)).toBeGreaterThanOrEqual(45);
    expect(Math.max(...ram)).toBeLessThanOrEqual(51);
    expect(new Set(ram).size).toBeGreaterThan(2);
    expect(Math.min(...cpu)).toBeGreaterThanOrEqual(8);
    expect(Math.max(...cpu)).toBeLessThanOrEqual(22);
    expect(new Set(cpu).size).toBeGreaterThan(2);
  });

  it('reads the same whoever else asks in between', async () => {
    let now = 1_000_000;
    const clock = () => now;
    const sources = mockLoad(machine, clock);
    const often = new MachineStatsSampler({ emit: () => {}, sources, now: clock });
    const seldom = new MachineStatsSampler({ emit: () => {}, sources, now: clock });
    await often.sample();
    await seldom.sample();
    const parts: number[] = [];
    for (let i = 0; i < 6; i++) {
      now += 5_000;
      parts.push((await often.sample()).cpu.percent!);
    }
    const whole = (await seldom.sample()).cpu.percent!;

    expect(whole).toBeGreaterThanOrEqual(Math.min(...parts));
    expect(whole).toBeLessThanOrEqual(Math.max(...parts));
  });
});
