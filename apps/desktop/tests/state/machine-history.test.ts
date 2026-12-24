import {
  MACHINE_HISTORY_CAPABILITY,
  MACHINE_HISTORY_MINUTES,
  MACHINE_STATS_CAPABILITY,
  type MachineHistory,
} from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/lib/state/context';
import { load } from '../bar/helpers';
import { advertise, LOCAL, M1, setup, setupTwoMachines } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';

/** Each machine's last 24 hours as the Machines window reads them. */

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 30);

let apps: AppState[] = [];
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  for (const a of apps) {
    a.machineStats.dispose();
    a.machineHistory.dispose();
  }
  apps = [];
  vi.useRealTimers();
});
const flush = () => vi.advanceTimersByTimeAsync(0);

/** A record that says the same for each minute. */
const record = (ram: number, cpu = 10): MachineHistory => {
  const list = (v: number) => Array.from({ length: MACHINE_HISTORY_MINUTES }, () => v);
  return {
    from: (Math.floor(Date.now() / MINUTE) - MACHINE_HISTORY_MINUTES + 1) * MINUTE,
    ram: list(ram),
    cpu: list(cpu),
    disk: list(50),
  };
};
const recording = (s: FakeServer): void => {
  advertise(s, MACHINE_STATS_CAPABILITY, MACHINE_HISTORY_CAPABILITY);
  s.handlers['machine.stats'] = () => ({ ...load(40, 12, 50), at: Date.now() });
  s.handlers['machine.history'] = () => record(70);
};
const asked = (s: FakeServer): number => s.calls('machine.history').length;

const started = async (configureRemote: (s: FakeServer) => void = recording) => {
  const env = await setupTwoMachines({ configureRemote });
  apps.push(env.app);
  await flush();
  return { ...env, history: env.app.machineHistory };
};
/** M1's link goes, and is back. */
const reconnect = async (env: Awaited<ReturnType<typeof started>>): Promise<void> => {
  env.remote.drop();
  expect(env.app.machines.get(M1)?.status).not.toBe('on');
  await vi.waitFor(() => expect(env.app.machines.get(M1)?.status).toBe('on'));
  await flush();
};
/** The figure of the minute this long ago. */
const ramAgo = (env: { app: AppState }, minutes: number, id = M1) =>
  env.app.machineHistory.day(id, Date.now()).ram.at(-1 - minutes);

describe("a machine's own record", () => {
  it('is asked for while somebody looks at it, and again when it connects', async () => {
    const env = await started();
    expect(asked(env.remote)).toBe(0);
    expect(env.history.record(M1)).toBe('none');
    const stop = env.history.show(M1);
    expect(env.history.record(M1)).toBe('asking');
    await flush();
    expect(env.history.record(M1)).toBe('here');
    expect(ramAgo(env, 600)).toBe(70);
    expect(asked(env.remote)).toBe(1);

    await reconnect(env);
    expect(asked(env.remote)).toBe(2);
    stop();
    await reconnect(env);
    expect(asked(env.remote)).toBe(2);
  });

  it('is asked for anew once the clock it stands by was set', async () => {
    const env = await started();
    const stop = env.history.show(M1);
    await flush();
    const reads = async (behind: number): Promise<void> => {
      env.remote.push('machine.stats', { ...load(40, 12, 50), at: Date.now() - behind });
      await flush();
    };
    await reads(0);
    expect(asked(env.remote)).toBe(1);
    await reads(180 * MINUTE);
    expect(asked(env.remote)).toBe(2);
    await reads(180 * MINUTE);
    expect(asked(env.remote)).toBe(2);
    // Nobody looks: it is asked for when somebody does.
    stop();
    await reads(0);
    expect(asked(env.remote)).toBe(2);
  });

  it("is asked for on This PC's service too", async () => {
    const env = await setup(recording);
    apps.push(env.app);
    await flush();
    env.app.machineHistory.show(LOCAL);
    await flush();
    expect(env.app.machineHistory.record(LOCAL)).toBe('here');
    expect(ramAgo(env, 600, LOCAL)).toBe(70);
  });

  it("is asked for once This PC's service was started again as one that keeps it", async () => {
    const env = await setup((s) => advertise(s, MACHINE_STATS_CAPABILITY));
    apps.push(env.app);
    await flush();
    env.app.machineHistory.show(LOCAL);
    await flush();
    expect(env.app.machineHistory.record(LOCAL)).toBe('none');
    recording(env.server);
    env.server.drop();
    await vi.waitFor(() => expect(env.app.machineHistory.record(LOCAL)).toBe('here'));
    expect(ramAgo(env, 600, LOCAL)).toBe(70);
  });

  it('is not asked for where the service keeps none', async () => {
    const env = await started((s) => {
      const { hello } = s.handlers;
      recording(s);
      s.handlers.hello = hello!;
      advertise(s, MACHINE_STATS_CAPABILITY);
    });
    expect(env.app.machines.get(M1)!.keepsRecord).toBe(false);
    env.history.show(M1);
    env.history.again(M1);
    await flush();
    expect(asked(env.remote)).toBe(0);
    expect(env.history.record(M1)).toBe('none');
  });

  it('is asked for once more after it was refused or made no sense', async () => {
    const env = await started();
    const answer = env.remote.handlers['machine.history']!;
    env.remote.handlers['machine.history'] = () => {
      throw new RpcFail('INTERNAL', 'the disk is full');
    };
    env.history.show(M1);
    await flush();
    expect(env.history.record(M1)).toBe('failed');
    // What the app saw itself is there all the same.
    expect(ramAgo(env, 0)).toBe(40);

    env.remote.handlers['machine.history'] = () => ({ ...record(70), ram: [1, 2, 3] });
    env.history.again(M1);
    expect(env.history.record(M1)).toBe('asking');
    await flush();
    expect(env.history.record(M1)).toBe('failed');

    env.remote.handlers['machine.history'] = answer;
    env.history.again(M1);
    await flush();
    expect(env.history.record(M1)).toBe('here');
    expect(ramAgo(env, 600)).toBe(70);
  });

  it('stays while a newer one is on its way', async () => {
    const env = await started();
    env.history.show(M1);
    await flush();
    env.remote.silent.add('machine.history');
    await reconnect(env);
    expect(asked(env.remote)).toBe(2);
    expect(env.history.record(M1)).toBe('here');
    expect(ramAgo(env, 600)).toBe(70);
  });

  it('counts as not asked for yet when the link goes before it came', async () => {
    const env = await started();
    env.remote.silent.add('machine.history');
    env.history.show(M1);
    expect(env.history.record(M1)).toBe('asking');
    env.remote.drop();
    await flush();
    expect(env.history.record(M1)).toBe('none');
  });

  it('is dropped when a newer one overtook it', async () => {
    const env = await started();
    let late: ((r: MachineHistory) => void) | undefined;
    env.remote.handlers['machine.history'] = () => new Promise((resolve) => (late = resolve));
    env.history.show(M1);
    await flush();
    env.remote.handlers['machine.history'] = () => record(75);
    env.history.again(M1);
    await flush();
    expect(ramAgo(env, 600)).toBe(75);
    late!(record(20));
    await flush();
    expect(ramAgo(env, 600)).toBe(75);
    expect(env.history.record(M1)).toBe('here');
  });
});

describe('what the app saw itself', () => {
  it('is there from before anybody looked', async () => {
    const env = await started();
    expect(ramAgo(env, 0)).toBe(40);
    expect(env.history.since(M1)).toBe(NOW - 30_000);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    env.remote.push('machine.stats', { ...load(55, 12, 50), at: Date.now() });
    expect([ramAgo(env, 2), ramAgo(env, 1), ramAgo(env, 0)]).toEqual([40, null, 55]);
    expect(env.history.since(M1)).toBe(NOW - 30_000);
  });

  it('outlasts the machine going away, and goes when it is removed', async () => {
    const env = await started();
    env.history.show(M1);
    await flush();
    env.remote.refuse = true;
    env.remote.drop();
    await flush();
    expect(env.app.machineStats.reading(M1)).toBeNull();
    expect(ramAgo(env, 0)).toBe(70);

    await env.app.machines.remove(M1);
    expect(env.history.record(M1)).toBe('none');
    expect(env.history.since(M1)).toBeNull();
    expect(ramAgo(env, 0)).toBeNull();
  });
});

it('starts with the last 24 hours', async () => {
  const env = await started();
  expect(env.history.range).toBe('day');
});
