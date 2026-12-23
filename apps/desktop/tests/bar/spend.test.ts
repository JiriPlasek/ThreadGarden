import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../src/lib/state/context';
import { SpendState, spendText } from '../../src/lib/state/spend.svelte';
import { LOCAL, M1, setupTwoMachines } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';

/** Today's cost and the six days before, over every machine that is on (the bottom bar's Spend). */

/** The second paired machine. */
const M2 = 'machine-2';

/** What a machine's models cost, by day; null: a model without a price. */
type Costs = Record<string, (number | null)[]>;

let apps: AppState[] = [];
let zone: string | undefined;

beforeAll(() => {
  // Ahead of UTC, and with days of 23 and 25 hours: a local day is neither UTC's nor always 24 h.
  zone = process.env.TZ;
  process.env.TZ = 'Europe/Prague';
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 14, 12, 0));
});
afterEach(() => {
  for (const app of apps) app.spend.dispose();
  apps = [];
  vi.useRealTimers();
});

/** Lets a fake service answer `analytics.get` with these costs. */
const costs = (server: FakeServer, days: Costs): void => {
  server.handlers['analytics.get'] = () => ({
    tokens: { costDays: Object.entries(days).map(([day, values]) => ({ day, values })) },
  });
};
const asked = (server: FakeServer) => server.calls('analytics.get').length;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const changed = (server: FakeServer) => server.push('sessions.changed', { sessionIds: ['s1'] });

/** This PC cost $2.50 today, the "Ubuntu PC" $3. */
const started = async (o: Parameters<typeof setupTwoMachines>[0] = {}) => {
  const env = await setupTwoMachines({
    configure: (s) => costs(s, { '2026-11-14': [2.5] }),
    configureRemote: (s) => costs(s, { '2026-11-14': [3] }),
    ...o,
  });
  apps.push(env.app);
  const { spend } = env.app;
  return { ...env, spend, today: () => spend.days?.at(-1)?.cost };
};

describe('what it adds up', () => {
  it('adds up the machines by day, today last', async () => {
    const { server, remote, spend } = await started();
    costs(server, { '2026-11-13': [1, null], '2026-11-14': [2, 0.5] });
    costs(remote, { '2026-11-07': [100], '2026-11-08': [4], '2026-11-14': [null, 3] });
    spend.watch();
    expect(spend.days).toBeNull();
    await pass(0);
    expect(spend.days).toEqual([
      { day: '2026-11-08', cost: 4 },
      { day: '2026-11-09', cost: 0 },
      { day: '2026-11-10', cost: 0 },
      { day: '2026-11-11', cost: 0 },
      { day: '2026-11-12', cost: 0 },
      { day: '2026-11-13', cost: 1 },
      { day: '2026-11-14', cost: 5.5 },
    ]);
    expect(spend.missing).toEqual([]);
    expect(remote.calls('analytics.get').map((c) => c.params)).toEqual([{ range: '7d' }]);
  });

  it('names machines that are off or too old', async () => {
    const { remote, others, spend, today } = await started({
      more: [{ id: M2, name: 'Studio' }],
    });
    // A service from before costs, and a machine that is off.
    remote.handlers['analytics.get'] = () => ({ tokens: { models: [], days: [], totals: [] } });
    others[M2]!.refuse = true;
    others[M2]!.drop();
    expect(spend.missing).toEqual([LOCAL, M1, M2]);
    spend.watch();
    await pass(0);
    expect(today()).toBe(2.5);
    expect(spend.missing).toEqual([M1, M2]);
  });

  it('knows nothing until one machine answered with costs', async () => {
    const { server, remote, spend, today } = await started();
    let answer = (): void => {};
    remote.handlers['analytics.get'] = () =>
      new Promise((resolve) => {
        answer = () => resolve({ tokens: { costDays: [{ day: '2026-11-14', values: [3] }] } });
      });
    // Not what the app understands: no costs either, and nothing breaks.
    server.handlers['analytics.get'] = () => ({ tokens: { costDays: [{ day: 5 }] } });
    spend.watch();
    await pass(0);
    expect(spend.days).toBeNull();
    expect(spend.missing).toEqual([LOCAL, M1]);
    answer();
    await pass(0);
    expect(today()).toBe(3);
    expect(spend.missing).toEqual([LOCAL]);
  });

  it('counts a machine only while it is on', async () => {
    const { remote, spend, today, app } = await started();
    spend.watch();
    await pass(0);
    expect(today()).toBe(5.5);
    remote.refuse = true;
    remote.drop();
    expect(today()).toBe(2.5);
    expect(spend.missing).toEqual([M1]);
    remote.refuse = false;
    await pass(60_000);
    expect(app.machines.get(M1)?.status).toBe('on');
    expect(today()).toBe(5.5);
    expect(spend.missing).toEqual([]);
    await app.machines.remove(M1);
    expect(today()).toBe(2.5);
    expect(spend.missing).toEqual([]);
  });
});

describe('when it asks', () => {
  it('asks again after sessions.changed, at most once a minute', async () => {
    const { server, remote, spend, today } = await started();
    spend.watch();
    await pass(10_000);
    expect(asked(remote)).toBe(1);
    costs(remote, { '2026-11-14': [4] });
    for (let i = 0; i < 3; i++) changed(remote);
    await pass(49_999);
    expect(asked(remote)).toBe(1);
    expect(today()).toBe(5.5);
    await pass(1);
    expect(asked(remote)).toBe(2);
    expect(today()).toBe(6.5);
    // Quiet for longer than that: the next change is asked for at once.
    await pass(90_000);
    expect(asked(remote)).toBe(2);
    changed(remote);
    expect(asked(remote)).toBe(3);
    // Only the machine it happened on.
    expect(asked(server)).toBe(1);
  });

  it('asks nothing unwatched, and shows what it knew when watched again', async () => {
    const { server, remote, spend, today } = await started();
    await pass(120_000);
    changed(remote);
    expect(asked(remote)).toBe(0);
    const stop = spend.watch();
    const stopOther = spend.watch();
    await pass(0);
    expect([asked(server), asked(remote)]).toEqual([1, 1]);
    stop();
    stop();
    await pass(10_000);
    changed(remote);
    stopOther();
    await pass(120_000);
    changed(remote);
    expect([asked(server), asked(remote)]).toEqual([1, 1]);
    costs(remote, { '2026-11-14': [7] });
    spend.watch();
    expect(today()).toBe(5.5);
    await pass(0);
    expect([asked(server), asked(remote)]).toEqual([2, 2]);
    expect(today()).toBe(9.5);
  });

  it('asks a machine that comes on, and not twice within the minute', async () => {
    const { remote, spend, today, app } = await started({
      waitForOn: false,
      configureRemote: (s) => {
        costs(s, { '2026-11-14': [3] });
        s.refuse = true;
      },
    });
    spend.watch();
    await pass(10_000);
    expect(today()).toBe(2.5);
    remote.refuse = false;
    await pass(6_000);
    expect(app.machines.get(M1)?.status).toBe('on');
    expect(asked(remote)).toBe(1);
    expect(today()).toBe(5.5);
    // Off and on again.
    remote.drop();
    await pass(6_000);
    expect(app.machines.get(M1)?.status).toBe('on');
    expect(asked(remote)).toBe(1);
    await pass(54_000);
    expect(asked(remote)).toBe(2);
    expect(today()).toBe(5.5);
  });

  it('tries again once the minute is over when a machine could not say', async () => {
    const { remote, spend, today } = await started();
    remote.handlers['analytics.get'] = () => {
      throw new RpcFail('INTERNAL');
    };
    spend.watch();
    await pass(0);
    expect(spend.missing).toEqual([M1]);
    costs(remote, { '2026-11-14': [3] });
    await pass(59_999);
    expect(asked(remote)).toBe(1);
    await pass(1);
    expect(today()).toBe(5.5);
    // One that fails later costs nothing known.
    remote.handlers['analytics.get'] = () => {
      throw new RpcFail('INTERNAL');
    };
    await pass(60_000);
    changed(remote);
    await pass(0);
    expect(asked(remote)).toBe(3);
    expect(today()).toBe(5.5);
  });

  it('asks at once when the link is back, if the question never went out', async () => {
    const { remote, spend, today, app } = await started({ dropGraceMs: 5_000 });
    remote.refuse = true;
    remote.drop();
    // Still on as far as anyone can see, but nothing gets through.
    expect(app.machines.get(M1)?.status).toBe('on');
    spend.watch();
    await pass(1_000);
    expect(asked(remote)).toBe(0);
    remote.refuse = false;
    await pass(2_000);
    expect(asked(remote)).toBe(1);
    expect(today()).toBe(5.5);
  });
});

it('serves a look that began before it was wired', async () => {
  const { app, client } = await started();
  const spend = new SpendState();
  spend.watch();
  await pass(0);
  expect(spend.days).toBeNull();
  expect(spend.missing).toEqual([]);
  spend.init(app.machines, client);
  await pass(0);
  expect(spend.days?.at(-1)).toEqual({ day: '2026-11-14', cost: 5.5 });
  await pass(12 * 3_600_000);
  expect(spend.days?.at(-1)).toEqual({ day: '2026-11-15', cost: 0 });
  spend.dispose();
});

describe('the days', () => {
  it('starts a new day at zero after midnight', async () => {
    const { spend } = await started();
    // Not a whole number of minutes before it: at midnight, not at the next look.
    vi.setSystemTime(new Date(2026, 10, 14, 23, 58, 30));
    spend.watch();
    await pass(89_999);
    expect(spend.days?.at(-1)).toEqual({ day: '2026-11-14', cost: 5.5 });
    await pass(1);
    expect(spend.days?.at(-1)).toEqual({ day: '2026-11-15', cost: 0 });
    expect(spend.days?.at(-2)).toEqual({ day: '2026-11-14', cost: 5.5 });
    expect(spend.days?.[0]?.day).toBe('2026-11-09');
    expect(spend.days).toHaveLength(7);
  });

  it('moves on also when the PC slept past midnight', async () => {
    const { spend } = await started();
    spend.watch();
    await pass(0);
    // Its timers slept too: the one for midnight has hours to go.
    vi.setSystemTime(new Date(2026, 10, 16, 8, 0));
    await pass(60_000);
    expect(spend.days?.at(-1)).toEqual({ day: '2026-11-16', cost: 0 });
    expect(spend.days?.at(-3)).toEqual({ day: '2026-11-14', cost: 5.5 });
  });

  it('is up to date when watched again on another day', async () => {
    const { spend } = await started();
    const stop = spend.watch();
    await pass(0);
    stop();
    await pass(24 * 3_600_000);
    expect(spend.days?.at(-1)?.day).toBe('2026-11-14');
    spend.watch();
    expect(spend.days?.at(-1)).toEqual({ day: '2026-11-15', cost: 0 });
  });

  it('counts a day the clocks change once', async () => {
    // Half past midnight, the day after one of 23 hours.
    vi.setSystemTime(new Date(2026, 2, 30, 0, 30));
    const { spend } = await started();
    spend.watch();
    await pass(0);
    expect(spend.days?.map((d) => d.day)).toEqual([
      '2026-03-24',
      '2026-03-25',
      '2026-03-26',
      '2026-03-27',
      '2026-03-28',
      '2026-03-29',
      '2026-03-30',
    ]);
  });
});

it('writes cents below $100, then as Analytics does', () => {
  expect(spendText(14.2)).toBe('≈ $14.20');
  expect(spendText(0)).toBe('≈ $0');
  expect(spendText(0.004)).toBe('< $0.01');
  expect(spendText(0.05)).toBe('≈ $0.05');
  expect(spendText(99.99)).toBe('≈ $99.99');
  expect(spendText(99.996)).toBe('≈ $100');
  expect(spendText(142.4)).toBe('≈ $142');
  expect(spendText(1432)).toBe('≈ $1.4K');
});
