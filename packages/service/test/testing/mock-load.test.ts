import {
  MACHINE_HISTORY_MINUTES,
  loadOf,
  minuteOf,
  type MachineStats,
} from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { MachineStatsSampler } from '../../src/machine/stats.js';
import { MOCK_OFF, MOCK_PEAK, mockDay, mockLoad } from '../../src/testing/mock-load.js';

const GB = 1024 ** 3;
const machine = { ram: 48, cpu: 15, disk: 61, cores: 16, memoryGb: 32, diskGb: 1024, upDays: 3 };

/** The README's pictures come from the mock: what it says of itself must be nobody's real machine. */
describe('a mock machine’s made-up load', () => {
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

describe('a mock machine’s made-up last day', () => {
  const NOW = 1_797_000_000_000;
  const last = minuteOf(NOW);
  const day = mockDay(machine, NOW);
  const ago = (minute: number): number => last - minute;

  it('has every minute of 24 hours, but for a while when it was off', () => {
    const missing = Array.from({ length: MACHINE_HISTORY_MINUTES }, (_, i) => i).filter(
      (i) => !day.some((l) => ago(l.minute) === i),
    );
    expect(day[0]!.minute).toBe(last - MACHINE_HISTORY_MINUTES + 1);
    expect(day.at(-1)!.minute).toBe(last);
    expect(missing).toEqual(
      Array.from({ length: MOCK_OFF.from - MOCK_OFF.to }, (_, i) => MOCK_OFF.to + i),
    );
  });

  it('nearly fills its memory once, and is itself for the rest of it', () => {
    const top = day.reduce((a, b) => (b.ram > a.ram ? b : a));
    expect(ago(top.minute)).toBe(MOCK_PEAK);
    expect(top.ram).toBeGreaterThanOrEqual(90);
    const calm = day.filter((l) => Math.abs(ago(l.minute) - MOCK_PEAK) > 120);
    expect(Math.min(...calm.map((l) => l.ram))).toBeGreaterThanOrEqual(30);
    expect(Math.max(...calm.map((l) => l.ram))).toBeLessThanOrEqual(55);
    // Where its figures now go on.
    expect(Math.abs(day.at(-1)!.ram - machine.ram)).toBeLessThanOrEqual(3);
    expect(Math.abs(day.at(-1)!.cpu! - machine.cpu)).toBeLessThanOrEqual(6);
  });

  it('stays within whole percents, also for a machine that is full', () => {
    for (const l of [...day, ...mockDay({ ...machine, ram: 97, cpu: 95 }, NOW)])
      for (const percent of [l.ram, l.cpu!, l.disk!]) {
        expect(Number.isInteger(percent)).toBe(true);
        expect(percent).toBeGreaterThanOrEqual(0);
        expect(percent).toBeLessThanOrEqual(100);
      }
  });

  it('looks the same whenever it is asked for', () => {
    const later = mockDay(machine, NOW + 12_345_678);
    expect(later.map((l) => [l.ram, l.cpu, l.disk])).toEqual(
      day.map((l) => [l.ram, l.cpu, l.disk]),
    );
  });
});
