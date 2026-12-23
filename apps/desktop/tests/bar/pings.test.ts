import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/lib/state/context';
import { MachinePings, pingText, pingTone } from '../../src/lib/state/machine-pings.svelte';
import { advertise, LOCAL, M1, pairedMachine, setupTwoMachines } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';

/** How long each paired machine takes to answer (the bottom bar's Connection). */

const HOUR = 3_600_000;
/** The second paired machine. */
const M2 = 'machine-2';

/** How long a machine takes to answer the next ping. */
let delay: number;
/** What a sleeping PC's clock is ahead of its timers. */
let slept: number;
let apps: AppState[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  delay = 40;
  slept = 0;
});
afterEach(() => {
  for (const app of apps) app.pings.dispose();
  apps = [];
  vi.useRealTimers();
});

/** Answers `machine.stats` after `delay`. */
const answers = (server: FakeServer): void => {
  server.handlers['machine.stats'] = () =>
    new Promise((resolve) => setTimeout(() => resolve({}), delay));
};
const capable = (server: FakeServer): void => {
  advertise(server, 'machine-stats');
  answers(server);
};

const page = () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  return {
    doc: doc as unknown as Document,
    show: (state: 'visible' | 'hidden') => {
      doc.visibilityState = state;
      doc.dispatchEvent(new Event('visibilitychange'));
    },
  };
};

/** The harness's two machines, with only the pings asking `machine.stats`. */
const started = async (o: Parameters<typeof setupTwoMachines>[0] = {}) => {
  const env = await setupTwoMachines({ configureRemote: capable, ...o });
  apps.push(env.app);
  const { pings, machines, machineStats } = env.app;
  machineStats.dispose();
  await vi.advanceTimersByTimeAsync(delay);
  const { doc, show } = page();
  pings.init(machines, { doc, clock: () => performance.now() + slept });
  const before = env.remote.calls('machine.stats').length;
  return {
    ...env,
    pings,
    machines,
    show,
    /** How often M1 was asked since. */
    asked: () => env.remote.calls('machine.stats').length - before,
  };
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('when a machine is timed', () => {
  it('times a request every 15 s while watched, one at a time per machine', async () => {
    const { pings, asked } = await started();
    pings.watch();
    expect(asked()).toBe(1);
    expect(pings.of(M1)).toBeNull();
    await pass(40);
    expect(pings.of(M1)).toBe(40);
    await pass(14_959);
    expect(asked()).toBe(1);
    delay = 20_000;
    await pass(1);
    expect(asked()).toBe(2);
    // The next one was due meanwhile: it goes as soon as this one is answered.
    await pass(19_999);
    expect(asked()).toBe(2);
    await pass(1);
    expect(asked()).toBe(3);
  });

  it('asks nothing unwatched or while the window is hidden', async () => {
    const { pings, asked, show } = await started();
    await pass(60_000);
    expect(asked()).toBe(0);
    const stop = pings.watch();
    const stopOther = pings.watch();
    expect(asked()).toBe(1);
    show('hidden');
    await pass(60_000);
    expect(asked()).toBe(1);
    show('visible');
    expect(asked()).toBe(2);
    await pass(15_000);
    expect(asked()).toBe(3);
    // One of two still looks, however often the other says it has stopped.
    stop();
    stop();
    await pass(15_000);
    expect(asked()).toBe(4);
    stopOther();
    await pass(60_000);
    expect(asked()).toBe(4);
  });

  it('asks nothing when it is first watched in a hidden window', async () => {
    const { pings, asked, show } = await started();
    show('hidden');
    pings.watch();
    await pass(60_000);
    expect(asked()).toBe(0);
    show('visible');
    expect(asked()).toBe(1);
  });

  it('never times This PC, nor a machine that does not report its load', async () => {
    const { pings, server, others } = await started({
      configure: capable,
      more: [{ id: M2, name: 'Studio' }],
    });
    // It would answer, but doesn't say so in its hello.
    answers(others[M2]!);
    const here = server.calls('machine.stats').length;
    pings.watch();
    await pass(20_000);
    expect(pings.of(M1)).toBe(40);
    expect(server.calls('machine.stats')).toHaveLength(here);
    expect(others[M2]!.calls('machine.stats')).toHaveLength(0);
    expect(pings.of(LOCAL)).toBeNull();
    expect(pings.of(M2)).toBeNull();
  });

  it('times a machine paired meanwhile, and none that was removed', async () => {
    const { pings, machines, server, others, asked } = await started({
      more: [{ id: M2, name: 'Studio' }],
      configure: (s) => (s.handlers['machines.list'] = () => [pairedMachine(M1, 'Ubuntu PC')]),
    });
    capable(others[M2]!);
    pings.watch();
    server.push('machines.changed', [pairedMachine(M1, 'Ubuntu PC'), pairedMachine(M2, 'Studio')]);
    await pass(40);
    expect(machines.get(M2)?.status).toBe('on');
    expect(pings.of(M2)).toBe(40);
    const count = asked();
    await machines.remove(M1);
    expect(pings.of(M1)).toBeNull();
    await pass(60_000);
    expect(asked()).toBe(count);
  });
});

describe('what is shown', () => {
  it('keeps the middle one of the last three', async () => {
    const { pings } = await started();
    const times = async (ms: number): Promise<unknown> => {
      delay = ms;
      await pass(15_000);
      return pings.of(M1);
    };
    pings.watch();
    await pass(14_999);
    expect(pings.of(M1)).toBe(40);
    expect(await times(900)).toBe(40);
    expect(await times(60)).toBe(60);
    expect(await times(70)).toBe(70);
  });

  it('says no answer after 5 s, and the time once it answers', async () => {
    const { pings } = await started();
    delay = 6_000;
    pings.watch();
    await pass(4_999);
    expect(pings.of(M1)).toBeNull();
    await pass(1);
    expect(pings.of(M1)).toBe('none');
    await pass(1_000);
    expect(pings.of(M1)).toBe(6_000);
  });

  it('goes on saying it, and asking, while a machine never answers', async () => {
    const { pings, remote, asked } = await started();
    remote.silent.add('machine.stats');
    pings.watch();
    await pass(5_000);
    expect(pings.of(M1)).toBe('none');
    // The request gives up after 30 s, and the next one goes.
    await pass(25_000);
    expect(asked()).toBe(2);
    remote.silent.clear();
    await pass(29_999);
    expect(pings.of(M1)).toBe('none');
    await pass(41);
    expect(pings.of(M1)).toBe(40);
  });

  it('takes a refusal for the answer it is', async () => {
    const { pings, remote } = await started();
    remote.handlers['machine.stats'] = () =>
      new Promise((_, reject) => setTimeout(() => reject(new RpcFail('INTERNAL')), delay));
    pings.watch();
    await pass(40);
    expect(pings.of(M1)).toBe(40);
  });

  it('forgets a machine that went off', async () => {
    const { pings, remote, asked, machines } = await started();
    pings.watch();
    await pass(40);
    expect(pings.of(M1)).toBe(40);
    // It goes with a ping under way.
    delay = 10_000;
    await pass(15_000);
    remote.refuse = true;
    remote.drop();
    expect(pings.of(M1)).toBeNull();
    const count = asked();
    await pass(60_000);
    expect(pings.of(M1)).toBeNull();
    expect(asked()).toBe(count);
    // Back on: timed at once, and nothing from before counts.
    remote.refuse = false;
    delay = 90;
    await pass(6_000);
    expect(machines.get(M1)?.status).toBe('on');
    expect(asked()).toBe(count + 1);
    expect(pings.of(M1)).toBe(90);
  });

  it('keeps it over a drop the machine is back from at once', async () => {
    const { pings, remote, asked, machines } = await started({ dropGraceMs: 5_000 });
    pings.watch();
    await pass(40);
    remote.drop();
    expect(machines.get(M1)?.status).toBe('on');
    expect(pings.of(M1)).toBe(40);
    await pass(250);
    expect(asked()).toBe(2);
    expect(pings.of(M1)).toBe(40);
  });

  it('forgets them all once nobody looks any more, also one still to be answered', async () => {
    const { pings, asked } = await started();
    const stop = pings.watch();
    const stopOther = pings.watch();
    await pass(40);
    stop();
    expect(pings.of(M1)).toBe(40);
    await pass(14_970);
    expect(asked()).toBe(2);
    stopOther();
    // A card may still show the machine: with a time from an hour ago, it would say what is not so.
    expect(pings.of(M1)).toBeNull();
    await pass(HOUR);
    expect(pings.of(M1)).toBeNull();
    // Looked at again: nothing until the first new one.
    delay = 300;
    pings.watch();
    await pass(299);
    expect(pings.of(M1)).toBeNull();
    await pass(1);
    expect(pings.of(M1)).toBe(300);
  });

  it('shows the last one until measuring goes on, then the first new one', async () => {
    const { pings, show } = await started();
    pings.watch();
    // Hidden with a ping under way, whose answer still comes.
    await pass(45_000);
    show('hidden');
    await pass(8 * HOUR);
    delay = 300;
    show('visible');
    expect(pings.of(M1)).toBe(40);
    await pass(300);
    expect(pings.of(M1)).toBe(300);
  });
});

describe('a PC that sleeps with a ping under way', () => {
  it('drops a ping the PC slept through', async () => {
    const { pings, asked } = await started();
    pings.watch();
    await pass(10);
    slept = 2 * HOUR;
    await pass(30);
    expect(pings.of(M1)).toBeNull();
    // Timed anew at once.
    expect(asked()).toBe(2);
    await pass(40);
    expect(pings.of(M1)).toBe(40);
  });

  it('does not take the night for a wait of 5 s', async () => {
    const { pings, remote, asked } = await started();
    remote.silent.add('machine.stats');
    pings.watch();
    await pass(10);
    slept = 8 * HOUR;
    // Every timer is overdue on waking up; the machine had no chance to answer yet.
    await pass(4_990);
    expect(pings.of(M1)).toBeNull();
    await pass(25_000);
    expect(asked()).toBe(2);
    await pass(5_000);
    expect(pings.of(M1)).toBe('none');
  });

  it('no longer says no answer once one came, late as it was', async () => {
    const { pings } = await started();
    delay = 8_000;
    pings.watch();
    await pass(5_000);
    expect(pings.of(M1)).toBe('none');
    slept = 2 * HOUR;
    delay = 40;
    await pass(3_000);
    expect(pings.of(M1)).toBeNull();
    await pass(40);
    expect(pings.of(M1)).toBe(40);
  });
});

describe('the words and colours', () => {
  it('amber from 150 ms, red from 500 ms and without an answer', () => {
    expect(pingTone(149)).toBe('neutral');
    expect(pingTone(150)).toBe('amber');
    expect(pingTone(499)).toBe('amber');
    expect(pingTone(500)).toBe('red');
    expect(pingTone('none')).toBe('red');
  });

  it('writes whole milliseconds, never 0', async () => {
    expect(pingText(42)).toBe('42 ms');
    expect(pingText('none')).toBe('no answer');
    const { pings, remote } = await started();
    remote.handlers['machine.stats'] = () => ({});
    pings.watch();
    await pass(0);
    expect(pings.of(M1)).toBe(1);
  });
});

it('serves a look that began before it was wired', async () => {
  const { machines, asked } = await started();
  const pings = new MachinePings();
  pings.watch();
  pings.init(machines, { doc: null });
  expect(asked()).toBe(1);
  await pass(40);
  expect(pings.of(M1)).toBe(40);
  // Let go with a ping under way: its answer must not bring the machine back.
  await pass(14_960);
  expect(asked()).toBe(2);
  pings.dispose();
  expect(pings.of(M1)).toBeNull();
  await pass(60_000);
  expect(pings.of(M1)).toBeNull();
  expect(asked()).toBe(2);
});

it('is wired to the app, with the page itself deciding whether it is seen', async () => {
  const env = await setupTwoMachines({ configureRemote: capable });
  apps.push(env.app);
  expect(env.app.pings).toBeInstanceOf(MachinePings);
  env.app.pings.watch();
  await pass(40);
  expect(env.app.pings.of(M1)).toBe(40);
});
