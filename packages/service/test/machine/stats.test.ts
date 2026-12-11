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

const make = (over: Partial<StatsSources> = {}, active = () => true, emit = vi.fn()) => ({
  emit,
  sampler: new MachineStatsSampler({ emit, active, sources: sources(over), now: () => Date.now() }),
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

  it('emits every interval only while active', async () => {
    let calls = 0;
    const cpus = vi.fn(() => [cpu(calls * 10, calls * 10)]);
    const active = vi.fn(() => ++calls > 2);
    const { sampler, emit } = make({ cpus }, active);
    sampler.start();
    await vi.advanceTimersByTimeAsync(15_000);
    sampler.stop();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(cpus).toHaveBeenCalledTimes(3);
    expect(emit.mock.calls[0]![0].cpu.percent).not.toBeNull();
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
    sampler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    sampler.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('a failing tick goes to onError', async () => {
    const onError = vi.fn();
    const boom = new Error('boom');
    const sampler = new MachineStatsSampler({
      emit: () => {
        throw boom;
      },
      active: () => true,
      sources: sources(),
      onError,
    });
    sampler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    sampler.stop();
    expect(onError).toHaveBeenCalledWith(boom);
  });
});
