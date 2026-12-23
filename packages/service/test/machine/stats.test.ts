import type { CpuInfo } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MachineStatsSampler, type StatsSources } from '../../src/machine/stats';

const cpu = (idle: number, busy: number): CpuInfo =>
  ({ model: 'x', speed: 1, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }) as CpuInfo;

const sources = (over: Partial<StatsSources> = {}): StatsSources => ({
  totalmem: () => 16,
  freemem: () => 4,
  cpus: () => [cpu(0, 0), cpu(0, 0)],
  uptime: () => 99,
  statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 250 }),
  home: '/home/u',
  ...over,
});

const make = (over: Partial<StatsSources> = {}, emit = vi.fn()) => ({
  emit,
  sampler: new MachineStatsSampler({ emit, sources: sources(over), now: () => Date.now() }),
});

describe('MachineStatsSampler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reads memory as total minus free', async () => {
    const { sampler } = make();
    expect((await sampler.sample()).memory).toEqual({ total: 16, used: 12 });
  });

  it('has no CPU figure until it has two samples', async () => {
    const { sampler } = make();
    const s = await sampler.sample();
    expect(s.cpu).toEqual({ percent: null, cores: 2 });
  });

  it('computes CPU from the change in times', async () => {
    const readings = [[cpu(100, 100)], [cpu(700, 500)]];
    const { sampler } = make({ cpus: () => readings.shift()! });
    await sampler.sample();
    vi.advanceTimersByTime(2_000);
    expect((await sampler.sample()).cpu.percent).toBe(40);
  });

  it('reads the disk of the home directory', async () => {
    const statfs = vi.fn(async () => ({ bsize: 4096, blocks: 1000, bavail: 250 }));
    const { sampler } = make({ statfs });
    expect((await sampler.sample()).disk).toEqual({ total: 4096000, free: 1024000 });
    expect(statfs).toHaveBeenCalledWith('/home/u');
  });

  it('sends disk: null when statfs fails', async () => {
    const { sampler } = make({ statfs: () => Promise.reject(new Error('nope')) });
    expect((await sampler.sample()).disk).toBeNull();
  });

  it('does not tick, or read the CPU, while inactive; ticks resume after setActive(true)', async () => {
    const cpus = vi.fn(() => [cpu(0, 0)]);
    const { sampler, emit } = make({ cpus });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(emit).not.toHaveBeenCalled();
    expect(cpus).not.toHaveBeenCalled();
    sampler.setActive(true);
    sampler.setActive(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(emit).toHaveBeenCalledTimes(2);
    sampler.setActive(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(emit).toHaveBeenCalledTimes(2);
    sampler.setActive(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(emit).toHaveBeenCalledTimes(3);
    sampler.stop();
  });

  it('reports a CPU figure on ticks after activation', async () => {
    let n = 0;
    const { sampler, emit } = make({ cpus: () => [cpu(n * 10, n++ * 10)] });
    sampler.setActive(true);
    await vi.advanceTimersByTimeAsync(5_000);
    sampler.stop();
    expect(emit.mock.calls[0]![0].cpu.percent).toBe(50);
  });

  it('reports no CPU figure over a window under a second, and keeps the baseline', async () => {
    const readings = [cpu(100, 100), cpu(150, 150), cpu(700, 500)];
    let i = 0;
    const { sampler } = make({ cpus: () => [readings[i++]!] });
    await sampler.sample();
    vi.advanceTimersByTime(500);
    expect((await sampler.sample()).cpu.percent).toBeNull();
    vi.advanceTimersByTime(1_000);
    // Measured from the first reading, not the second.
    expect((await sampler.sample()).cpu.percent).toBe(40);
  });

  it('skips a tick while the previous reading is still running', async () => {
    const statfs = vi.fn(() => new Promise<never>(() => {}));
    const { sampler } = make({ statfs });
    sampler.setActive(true);
    await vi.advanceTimersByTimeAsync(20_000);
    sampler.stop();
    expect(statfs).toHaveBeenCalledTimes(1);
  });

  it('latest() reuses a fresh sample and takes one when none is fresh', async () => {
    const totalmem = vi.fn(() => 16);
    const { sampler } = make({ totalmem });
    await sampler.latest();
    await sampler.latest();
    expect(totalmem).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    await sampler.latest();
    expect(totalmem).toHaveBeenCalledTimes(2);
  });

  it('stop() ends the ticks', async () => {
    const { sampler, emit } = make();
    sampler.setActive(true);
    await vi.advanceTimersByTimeAsync(5_000);
    sampler.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('stop() drops the reading under way', async () => {
    let answer = () => {};
    const { sampler, emit } = make({
      statfs: () =>
        new Promise((resolve) => {
          answer = () => resolve({ bsize: 4096, blocks: 1000, bavail: 250 });
        }),
    });
    sampler.setActive(true);
    await vi.advanceTimersByTimeAsync(5_000);
    sampler.stop();
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).not.toHaveBeenCalled();
    // The next one, once it is active again, comes through.
    sampler.setActive(true);
    await vi.advanceTimersByTimeAsync(5_000);
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).toHaveBeenCalledTimes(1);
    sampler.stop();
  });

  it('a failing tick goes to onError', async () => {
    const onError = vi.fn();
    const boom = new Error('boom');
    const sampler = new MachineStatsSampler({
      emit: () => {
        throw boom;
      },
      sources: sources(),
      onError,
    });
    sampler.setActive(true);
    await vi.advanceTimersByTimeAsync(5_000);
    sampler.stop();
    expect(onError).toHaveBeenCalledWith(boom);
  });
});
