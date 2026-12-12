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
