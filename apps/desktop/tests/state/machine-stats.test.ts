import type { MachineStats } from '@threadgarden/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/lib/state/context';
import { advertise, M1, setup, setupTwoMachines } from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';

const GB = 1024 ** 3;
const reading = (used: number): MachineStats => ({
  at: 1,
  memory: { total: 16 * GB, used: used * GB },
  cpu: { percent: 10, cores: 8 },
  disk: null,
  uptime: 100,
});

let apps: AppState[] = [];
afterEach(() => {
  for (const a of apps) a.machineStats.dispose();
  apps = [];
});

const capable = (s: FakeServer, used = 4): void => {
  advertise(s, 'machine-stats');
  s.handlers['machine.stats'] = () => reading(used);
};

describe('MachineStatsState', () => {
  it('asks a capable machine on open and keeps its reading', async () => {
    const env = await setupTwoMachines({ configureRemote: capable });
    apps.push(env.app);
    await vi.waitFor(() => expect(env.app.machineStats.reading(M1)).toEqual(reading(4)));
    expect(env.remote.calls('machine.stats')).toHaveLength(1);
  });

  it('follows the machine.stats event', async () => {
    const env = await setupTwoMachines({ configureRemote: capable });
    apps.push(env.app);
    await vi.waitFor(() => expect(env.app.machineStats.reading(M1)).not.toBeNull());
    env.remote.push('machine.stats', reading(9));
    expect(env.app.machineStats.reading(M1)).toEqual(reading(9));
  });

  it('reads This PC too', async () => {
    const env = await setup(capable);
    apps.push(env.app);
    const id = () => env.app.machines.local!.id;
    await vi.waitFor(() => expect(env.app.machineStats.reading(id())).toEqual(reading(4)));
    env.server.push('machine.stats', reading(7));
    expect(env.app.machineStats.reading(id())).toEqual(reading(7));
  });

  it("drops a machine's reading when its link closes", async () => {
    const env = await setupTwoMachines({ configureRemote: capable });
    apps.push(env.app);
    await vi.waitFor(() => expect(env.app.machineStats.reading(M1)).not.toBeNull());
    env.remote.drop();
    await vi.waitFor(() => expect(env.app.machineStats.reading(M1)).toBeNull());
  });

  it('never asks a machine without the capability', async () => {
    const env = await setupTwoMachines({
      configureRemote: (s) => (s.handlers['machine.stats'] = () => reading(4)),
    });
    apps.push(env.app);
    await vi.waitFor(() => expect(env.app.machines.get(M1)?.status).toBe('on'));
    await new Promise((r) => setTimeout(r, 20));
    expect(env.remote.sent.map((s) => s.method)).not.toContain('machine.stats');
    expect(env.app.machineStats.reading(M1)).toBeNull();
  });

  it('forgets a removed machine', async () => {
    const env = await setupTwoMachines({ configureRemote: capable });
    apps.push(env.app);
    await vi.waitFor(() => expect(env.app.machineStats.reading(M1)).not.toBeNull());
    env.server.handlers['machines.remove'] = () => ({ revoked: true });
    await env.app.machines.remove(M1);
    expect(env.app.machineStats.reading(M1)).toBeNull();
  });

  it('ignores a malformed reading, from the event and from the answer', async () => {
    const env = await setupTwoMachines({ configureRemote: capable });
    apps.push(env.app);
    await vi.waitFor(() => expect(env.app.machineStats.reading(M1)).toEqual(reading(4)));
    const broken: Partial<MachineStats> = { ...reading(9) };
    delete broken.memory;
    env.remote.push('machine.stats', broken);
    await new Promise((r) => setTimeout(r, 20));
    expect(env.app.machineStats.reading(M1)).toEqual(reading(4));
  });

  it('keeps no reading when the first answer is malformed', async () => {
    const env = await setupTwoMachines({
      configureRemote: (s) => {
        advertise(s, 'machine-stats');
        s.handlers['machine.stats'] = () => ({ at: 1 });
      },
    });
    apps.push(env.app);
    await vi.waitFor(() => expect(env.remote.calls('machine.stats')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(env.app.machineStats.reading(M1)).toBeNull();
  });
});

describe('the figures written out for being high', () => {
  /** A reading of these percentages. `at` is the machine's clock, which nothing here goes by. */
  const load = (ram: number, cpu: number | null = 10, disk: number | null = null) => ({
    at: 1,
    memory: { total: 100, used: ram },
    cpu: { percent: cpu, cores: 8 },
    disk: disk === null ? null : { total: 100, free: 100 - disk },
    uptime: 100,
  });

  /** A paired machine that is on, with the clock in the test's hands. */
  const started = async () => {
    vi.useFakeTimers();
    const env = await setupTwoMachines({ configureRemote: capable });
    apps.push(env.app);
    await vi.waitFor(() => expect(env.app.machineStats.reading(M1)).not.toBeNull());
    return {
      ...env,
      high: () => env.app.machineStats.high(M1),
      read: (...figures: Parameters<typeof load>) =>
        env.remote.push('machine.stats', load(...figures)),
    };
  };
  afterEach(() => vi.useRealTimers());

  it('is high from 80 % and stays until a minute below 75 %', async () => {
    const { high, read } = await started();
    read(79);
    expect(high()).toEqual([]);
    read(80);
    expect(high()).toEqual(['ram']);
    read(74);
    vi.advanceTimersByTime(55_000);
    read(74);
    expect(high()).toEqual(['ram']);
    vi.advanceTimersByTime(5_000);
    read(74);
    expect(high()).toEqual([]);
    // Between the two it is as it was.
    read(79);
    expect(high()).toEqual([]);
  });

  it('starts the minute over at a reading of 75 % or more', async () => {
    const { high, read } = await started();
    read(81);
    read(74);
    vi.advanceTimersByTime(30_000);
    read(76);
    vi.advanceTimersByTime(5_000);
    read(74);
    vi.advanceTimersByTime(55_000);
    read(74);
    expect(high()).toEqual(['ram']);
    vi.advanceTimersByTime(5_000);
    read(74);
    expect(high()).toEqual([]);
  });

  it('goes by the readings alone: none, and nothing changes', async () => {
    const { high, read } = await started();
    read(81);
    read(74);
    vi.advanceTimersByTime(10 * 60_000);
    expect(high()).toEqual(['ram']);
    read(74);
    expect(high()).toEqual([]);
  });

  it('takes each figure by itself, in the order they are shown', async () => {
    const { high, read } = await started();
    read(50, 95, 88);
    expect(high()).toEqual(['cpu', 'disk']);
    read(85, 95, 88);
    expect(high()).toEqual(['ram', 'cpu', 'disk']);
    read(85, 20, 88);
    vi.advanceTimersByTime(60_000);
    read(85, 20, 88);
    expect(high()).toEqual(['ram', 'disk']);
  });

  it('keeps one that is not read for a moment, not one that is gone', async () => {
    const { high, read } = await started();
    read(50, 95, 88);
    // The first reading after a link was back within its grace has no CPU.
    read(50, null, 88);
    expect(high()).toEqual(['cpu', 'disk']);
    vi.advanceTimersByTime(5_000);
    read(50, 95, null);
    vi.advanceTimersByTime(60_000);
    read(50, 95, null);
    expect(high()).toEqual(['cpu']);
  });

  it('forgets a machine whose link goes', async () => {
    const { high, read, remote, app } = await started();
    read(95);
    expect(high()).toEqual(['ram']);
    remote.drop();
    expect(high()).toEqual([]);
    await vi.waitFor(() => expect(app.machines.get(M1)?.status).toBe('on'));
    read(78);
    expect(high()).toEqual([]);
  });

  it('follows This PC too', async () => {
    const env = await setup(capable);
    apps.push(env.app);
    const id = () => env.app.machines.local!.id;
    await vi.waitFor(() => expect(env.app.machineStats.reading(id())).not.toBeNull());
    env.server.push('machine.stats', load(91));
    expect(env.app.machineStats.high(id())).toEqual(['ram']);
  });
});
