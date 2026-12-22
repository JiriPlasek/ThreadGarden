import {
  GIT_CAPABILITY,
  MACHINE_STATS_CAPABILITY,
  POWER_CAPABILITY,
  type MachinePowerStatus,
  type PowerConfig,
  type ScheduledSend,
  type UsageWindow,
} from '@threadgarden/protocol';
import { cleanup, render, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BottomBar from '../../src/lib/components/bar/BottomBar.svelte';
import { BAR_ITEMS, type BarItemId } from '../../src/lib/bar/items';
import type { AppState } from '../../src/lib/state/context';
import { GitStub } from '../git/stub';
import { advertise, here, M1, setup, setupTwoMachines } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';
import { bar, load, onBar, rows } from './helpers';

/** The bottom bar's items that aren't simply what the strip showed (bottom bar design, "The others"). */

const MIN = 60_000;
/** A Wednesday, noon. */
const NOON = new Date(2026, 10, 11, 12, 0).getTime();
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 10, day, hour, minute).getTime();

let apps: AppState[] = [];
beforeEach(() => {
  // Only the clock: the services answer in real time.
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
});
/** Call before the bar is there: then `later` moves its clocks on. */
const holdClocks = (): { later: (ms: number) => void } => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: NOON });
  return {
    later: (ms) => {
      vi.setSystemTime(NOON + ms);
      vi.advanceTimersByTime(30_000);
    },
  };
};
afterEach(() => {
  cleanup();
  for (const app of apps) {
    app.power.stop();
    app.pings.dispose();
    app.spend.dispose();
  }
  apps = [];
  vi.useRealTimers();
});

const user = () => userEvent.setup({ pointerEventsCheck: 0 });

type Env = { app: AppState; context: Map<unknown, unknown> };
/** The bar with these items alone. */
const show = async <E extends Env>(env: E, ...items: BarItemId[]): Promise<E> => {
  apps.push(env.app);
  const { bottomBar } = env.app;
  for (const id of BAR_ITEMS) {
    if (items.includes(id)) bottomBar.show(id);
    else bottomBar.hide(id);
  }
  render(BottomBar, { context: env.context });
  await tick();
  return env;
};

const item = (id: BarItemId): HTMLElement =>
  bar().querySelector<HTMLElement>(`[data-bar-item="${id}"]`)!;
/** Its button, once it has something to show. */
const button = (id: BarItemId): Promise<HTMLElement> =>
  waitFor(() => within(item(id)).getByRole('button'));

/** What an element shows in this form, as the bar's stylesheet has it (jsdom applies none). */
const shownText = (el: HTMLElement, hidden: string): string => {
  const copy = el.cloneNode(true) as HTMLElement;
  for (const x of copy.querySelectorAll(hidden)) x.remove();
  return copy.textContent!.replace(/\s+/g, ' ').trim();
};
const inFull = (el: HTMLElement) => shownText(el, '[data-brief]');
const inShort = (el: HTMLElement) => shownText(el, '[data-words]');
/** What of it stands out, with its tone. */
const toned = (el: HTMLElement) =>
  [...el.querySelectorAll<HTMLElement>('[data-tone]')].map((t) => [
    t.dataset.tone,
    t.textContent!.trim(),
  ]);

/** The card a hover brings up. */
const hover = async (el: HTMLElement): Promise<HTMLElement> => {
  await user().hover(el);
  return waitFor(() => {
    const card = document.querySelector<HTMLElement>('[data-tooltip-content]');
    if (!card) throw new Error('no card yet');
    return card;
  });
};
const linesOf = (el: HTMLElement) =>
  [...el.querySelectorAll('p, li')].map((p) => p.textContent!.replace(/\s+/g, ' ').trim());

const counts = (needsYou: number, running: number) => (s: FakeServer) => {
  s.handlers['places.counts'] = () => ({
    needsYou,
    running,
    all: 9,
    active: 9,
    onHold: 0,
    archived: 0,
  });
};

describe('agent counts', () => {
  it('says how many work and how many need you, over every machine', async () => {
    const env = await show(
      await setupTwoMachines({ configure: counts(1, 2), configureRemote: counts(0, 1) }),
      'agentCounts',
    );
    const b = await button('agentCounts');
    await waitFor(() => expect(inFull(b)).toBe('3 working · 1 needs you'));
    expect(inShort(b)).toBe('3 1');
    expect(b.getAttribute('aria-label')).toBe('Agents: 3 working, 1 needs you');
    // The same numbers as beside Needs you and Running in the left column.
    expect(env.app.places.counts).toMatchObject({ needsYou: 1, running: 3 });
  });

  it('counts a machine that asks before it shuts down, as the left column does', async () => {
    const env = await setup(counts(1, 0));
    env.app.power.blockedIds = () => ['m9'];
    await show(env, 'agentCounts');
    const b = await button('agentCounts');
    await waitFor(() => expect(inFull(b)).toBe('2 need you'));
    expect(inShort(b)).toBe('2');
  });

  it('stays with nobody at work', async () => {
    await show(await setup(), 'agentCounts');
    const b = await button('agentCounts');
    expect(inFull(b)).toBe('No agents working');
    expect(inShort(b)).toBe('0');
    expect(b.getAttribute('aria-label')).toBe('No agents working');
  });

  it('opens Needs you when somebody waits, else Running', async () => {
    let waiting = 1;
    const env = await setup((s) => {
      s.handlers['places.counts'] = () => ({
        needsYou: waiting,
        running: 2,
        all: 9,
        active: 9,
        onHold: 0,
        archived: 0,
      });
    });
    await show(env, 'agentCounts');
    const b = await button('agentCounts');
    await waitFor(() => expect(inFull(b)).toContain('needs you'));
    await user().click(b);
    expect(env.app.places.selected.kind).toBe('needsYou');
    waiting = 0;
    env.server.push('sessions.changed', { sessionIds: ['s1'] });
    await waitFor(() => expect(inFull(b)).toBe('2 working'));
    await user().click(b);
    expect(env.app.places.selected.kind).toBe('running');
  });
});

describe('connection', () => {
  const reporting = (s: FakeServer): void => {
    advertise(s, MACHINE_STATS_CAPABILITY);
    s.handlers['machine.stats'] = () => load(10, 10, 10);
  };
  const two = () =>
    setupTwoMachines({
      configureRemote: reporting,
      more: [
        { id: 'm2', name: 'Studio' },
        { id: 'm3', name: 'Rocket' },
      ],
    });
  /** Answers with these pings instead of timing the fakes. */
  const pinged = (env: Env, ms: Record<string, number | 'none'>): void => {
    env.app.pings.of = (id) => ms[id] ?? null;
  };

  it("shows the slowest machine's ping, and lists every machine on hover", async () => {
    const env = await two();
    pinged(env, { [M1]: 42, m2: 7 });
    await show(env, 'connection');
    const b = await button('connection');
    expect(inFull(b)).toBe('42 ms');
    expect(inShort(b)).toBe('42 ms');
    expect(b.getAttribute('aria-label')).toBe('Connection: Ubuntu PC is the slowest, 42 ms');
    expect(toned(b)).toEqual([]);
    // Rocket is too old to be asked.
    expect(rows(await hover(b)).slice(1)).toEqual(['Ubuntu PC 42 ms', 'Studio 7 ms', 'Rocket —']);
    await user().click(b);
    expect(env.app.interaction.settingsMachine).toBe(M1);
  });

  it('turns amber and red, and puts one that does not answer first', async () => {
    const env = await two();
    pinged(env, { [M1]: 150, m2: 7 });
    await show(env, 'connection');
    expect(toned(await button('connection'))).toEqual([['amber', '150 ms']]);
    cleanup();
    pinged(env, { [M1]: 900, m2: 'none' });
    await show(env, 'connection');
    const b = await button('connection');
    expect(toned(b)).toEqual([['red', 'no answer']]);
    expect(b.getAttribute('aria-label')).toBe('Connection: Studio gives no answer');
  });

  it('is gone with no paired machine on', async () => {
    const env = await show(await setupTwoMachines({ configureRemote: reporting }), 'connection');
    await waitFor(() => expect(onBar()).toEqual(['connection']));
    env.remote.refuse = true;
    env.remote.drop();
    await waitFor(() => expect(onBar()).toEqual([]));
  });

  it('has the machines asked only while it is on the bar', async () => {
    const env = await setupTwoMachines({ configureRemote: reporting });
    const stop = vi.fn();
    const watch = vi.spyOn(env.app.pings, 'watch').mockReturnValue(stop);
    await show(env, 'agentCounts');
    expect(watch).not.toHaveBeenCalled();
    env.app.bottomBar.show('connection');
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
    env.app.bottomBar.hide('connection');
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  });
});

describe('power', () => {
  const CONFIG: PowerConfig = {
    kind: 'tasmota-zigbee',
    address: '192.168.1.9',
    device: 'PC plug',
    offWatts: 5,
    minOffSeconds: 90,
    measured: { running: null, standby: null },
  };
  const status = (over: Partial<MachinePowerStatus> = {}): MachinePowerStatus => ({
    configured: true,
    busy: false,
    idleSince: null,
    shutsDownAt: null,
    keepAwake: { mode: 'off', until: null },
    phase: 'running',
    unpushed: [],
    problem: null,
    ...over,
  });
  /** "Ubuntu PC" and Studio on plugs; `watts` and `says` by machine. */
  const plugged = async (
    watts: Record<string, number | null>,
    says: Record<string, Partial<MachinePowerStatus>> = {},
  ) => {
    const env = await setupTwoMachines({
      m1Capabilities: ['remote', POWER_CAPABILITY],
      powerPasswords: { [M1]: 'pw', m2: 'pw' },
      more: [{ id: 'm2', name: 'Studio', capabilities: ['remote', POWER_CAPABILITY] }],
      configure: (s) => {
        s.handlers['power.list'] = () =>
          Object.keys(watts).map((machineId) => ({ machineId, config: CONFIG }));
        s.handlers['power.reading'] = (p) => ({
          on: true,
          watts: watts[(p as { machineId: string }).machineId] ?? null,
          at: Date.now(),
        });
        s.handlers['power.unlock'] = () => ({});
        s.handlers['power.noteMeasurement'] = () => ({});
      },
      configureRemote: (s) => {
        s.handlers['power.status'] = () => status(says[M1]);
        s.handlers['power.adopt'] = () => ({});
      },
    });
    env.others.m2!.handlers['power.status'] = () => status(says.m2);
    env.others.m2!.handlers['power.adopt'] = () => ({});
    return env;
  };

  it('adds up the plugs and gives the soonest shutdown', async () => {
    const { later } = holdClocks();
    const env = await show(
      await plugged(
        { [M1]: 60.2, m2: 25.6 },
        { [M1]: { shutsDownAt: NOON + 12.5 * MIN }, m2: { shutsDownAt: NOON + 40.5 * MIN } },
      ),
      'power',
    );
    env.others.m2!.push('power.changed', status({ shutsDownAt: NOON + 40.5 * MIN }));
    const b = await button('power');
    await waitFor(() => expect(inFull(b)).toBe('86 W · off in 12 min'));
    expect(inShort(b)).toBe('86 W');
    expect(b.getAttribute('aria-label')).toBe('Power: 86 W, Ubuntu PC shuts down in 12 min');
    expect(rows(await hover(b)).slice(1)).toEqual([
      'Ubuntu PC 60.2 W Shuts down in 12 min',
      'Studio 25.6 W Shuts down in 40 min',
    ]);
    await user().click(b);
    expect(env.app.interaction.settingsMachine).toBe(M1);
    // It counts down.
    later(2 * MIN);
    await waitFor(() => expect(inFull(b)).toBe('86 W · off in 10 min'));
  });

  it('says nothing of a shutdown while the machine is kept awake', async () => {
    await show(
      await plugged(
        { [M1]: 60 },
        { [M1]: { shutsDownAt: NOON + 5 * MIN, keepAwake: { mode: 'always', until: null } } },
      ),
      'power',
    );
    const b = await button('power');
    await waitFor(async () => expect(rows(await hover(b))[1]).toBe('Ubuntu PC 60 W Kept awake'));
    expect(inFull(b)).toBe('60 W');
    expect(b.getAttribute('aria-label')).toBe('Power: 60 W');
  });

  it('is gone without a reading', async () => {
    const env = await show(await plugged({ [M1]: null }), 'power');
    await waitFor(() => expect(env.app.power.reading(M1)).not.toBeNull());
    expect(onBar()).toEqual([]);
  });
});

describe('git', () => {
  /** This PC with a chat in front, in the stub's repository. */
  const inRepo = async (stub: GitStub) => {
    const env = await setup((s) => advertise(s, GIT_CAPABILITY));
    stub.serve(env.server);
    env.app.tabs.openTab('s1');
    return env;
  };
  const changed = (): GitStub => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n', 'b.ts': 'b\n' } });
    stub.write('a.ts', 'a\nb\n');
    stub.write('c.ts', 'c\n');
    return stub;
  };

  it('shows the branch and how many files changed in the chat in front', async () => {
    const stub = changed();
    const env = await show(await inRepo(stub), 'git');
    const b = await button('git');
    expect(inFull(b)).toBe('main ±2');
    expect(inShort(b)).toBe('±2');
    expect(b.getAttribute('aria-label')).toBe('Git: main, 2 changed files');
    await user().click(b);
    expect(env.app.interaction.gitPanelFor).toBe(here('s1'));
  });

  it('says no number for a clean tree, but in short', async () => {
    await show(await inRepo(new GitStub({ files: { 'a.ts': 'a\n' } })), 'git');
    const b = await button('git');
    expect(inFull(b)).toBe('main');
    expect(inShort(b)).toBe('±0');
    expect(b.getAttribute('aria-label')).toBe('Git: main, no changes');
  });

  it('names the commit of a detached HEAD, and tells ahead and behind', async () => {
    const env = await inRepo(changed());
    const answer = env.server.handlers['git.status']!;
    let over: Record<string, unknown> = { branch: null };
    env.server.handlers['git.status'] = async (p) => ({
      ...((await answer(p)) as object),
      head: 'a1b2c3d4'.repeat(5),
      ...over,
    });
    await show(env, 'git');
    const b = await button('git');
    expect(inFull(b)).toBe('a1b2c3d ±2');
    expect(linesOf(await hover(b))).toEqual(['Detached at a1b2c3d', '2 changed files']);
    over = { branch: 'feat/login', upstream: 'origin/feat/login', ahead: 2, behind: 1 };
    env.server.push('git.changed', { sessionId: 's1' });
    await waitFor(() => expect(inFull(b)).toBe('feat/login ±2'));
    expect(linesOf(await hover(b))).toEqual([
      'feat/login · tracking origin/feat/login',
      '2 changed files · 2 ahead · 1 behind',
    ]);
  });

  it('is gone without a repository or a chat in front', async () => {
    const env = await show(await inRepo(changed()), 'git');
    await waitFor(() => expect(onBar()).toEqual(['git']));
    env.app.tabs.showAnalytics();
    await waitFor(() => expect(onBar()).toEqual([]));
    env.server.handlers['git.status'] = () => {
      throw new RpcFail('NOT_A_REPO', 'not a repository');
    };
    env.app.tabs.openTab('s2');
    await waitFor(() =>
      expect(env.server.calls('git.status').at(-1)?.params).toMatchObject({ sessionId: 's2' }),
    );
    await tick();
    expect(onBar()).toEqual([]);
  });
});

describe('scheduled messages', () => {
  const send = (id: string, over: Partial<ScheduledSend> = {}): ScheduledSend => ({
    id,
    sessionId: `chat-${id}`,
    text: `message ${id}`,
    imageCount: 0,
    sendAt: at(11, 14),
    createdAt: 1,
    state: 'pending',
    afterLimitReset: false,
    rescheduled: false,
    ...over,
  });
  const sends =
    (...items: ScheduledSend[]) =>
    (s: FakeServer) => {
      s.handlers['scheduled.list'] = () => ({ items });
    };

  it('counts them over every machine, with the next time', async () => {
    const env = await show(
      await setupTwoMachines({
        configure: sends(send('a', { sendAt: at(11, 18) })),
        configureRemote: sends(send('b')),
      }),
      'scheduled',
    );
    const b = await button('scheduled');
    await waitFor(() => expect(inFull(b)).toBe('2 scheduled · 14:00'));
    expect(inShort(b)).toBe('2');
    expect(b.getAttribute('aria-label')).toBe('Scheduled messages: 2, the next at 14:00');
    expect(linesOf(await hover(b))).toEqual(['14:00 message b', '18:00 message a']);
    await user().click(b);
    expect(env.app.tabs.active).toBe(`${M1}/chat-b`);
  });

  it('gives a later day with its day', async () => {
    await show(await setup(sends(send('a', { sendAt: at(14, 9) }))), 'scheduled');
    expect(inFull(await button('scheduled'))).toBe('1 scheduled · Sat 09:00');
  });

  it('puts what was not sent first, in red', async () => {
    const env = await show(
      await setup(
        sends(send('a'), send('b', { state: 'failed', error: 'The chat is gone.' }), send('c')),
      ),
      'scheduled',
    );
    const b = await button('scheduled');
    expect(inFull(b)).toBe('1 not sent · 2 scheduled · 14:00');
    expect(inShort(b)).toBe('1 not sent');
    expect(toned(b)).toEqual([['red', '1 not sent']]);
    expect(b.getAttribute('aria-label')).toBe(
      'Scheduled messages: 1 not sent; 2 more, the next at 14:00',
    );
    expect(linesOf(await hover(b))[0]).toBe('Not sent message b The chat is gone.');
    await user().click(b);
    expect(env.app.tabs.active).toBe(here('chat-b'));
  });

  it('is only a number for what waits for a machine, and says for which', async () => {
    const env = await setupTwoMachines({
      configure: (s) => {
        s.handlers['away.list'] = () => ({
          items: [
            {
              id: 'w1',
              machineId: M1,
              sessionId: 's9',
              kind: 'send',
              text: 'once you are back',
              imageCount: 0,
              cwd: null,
              createdAt: 1,
              state: 'waiting',
              reason: null,
              error: null,
            },
          ],
          states: [],
        });
      },
    });
    await show(env, 'scheduled');
    const b = await button('scheduled');
    expect(inFull(b)).toBe('1 scheduled');
    expect(b.getAttribute('aria-label')).toBe('Scheduled messages: 1');
    expect(linesOf(await hover(b))).toEqual(['When Ubuntu PC is on once you are back']);
  });

  it('is gone while none wait', async () => {
    const env = await show(await setup(sends(send('a'))), 'scheduled');
    await waitFor(() => expect(onBar()).toEqual(['scheduled']));
    env.server.push('scheduled.changed', { items: [] });
    await waitFor(() => expect(onBar()).toEqual([]));
  });

  it('lists no more than eight', async () => {
    const many = Array.from({ length: 11 }, (_, i) => send(`m${i}`, { sendAt: at(11, 13, i) }));
    await show(await setup(sends(...many)), 'scheduled');
    const lines = linesOf(await hover(await button('scheduled')));
    expect(lines).toHaveLength(9);
    expect(lines.at(-1)).toBe('and 3 more');
  });
});

describe('spend', () => {
  const costs = (days: Record<string, number>) => (s: FakeServer) => {
    s.handlers['analytics.get'] = () => ({
      tokens: { costDays: Object.entries(days).map(([day, cost]) => ({ day, values: [cost] })) },
    });
  };

  it("shows today's cost and the week in columns, and opens Analytics", async () => {
    const env = await show(
      await setup(costs({ '2026-11-09': 7.1, '2026-11-10': 28.4, '2026-11-11': 14.2 })),
      'spend',
    );
    const b = await button('spend');
    expect(inFull(b)).toBe('≈ $14.20');
    expect(b.getAttribute('aria-label')).toBe('Spend today: ≈ $14.20');
    const columns = [...b.querySelectorAll<HTMLElement>('[data-spend-day]')];
    expect(columns.map((c) => c.dataset.spendDay)).toEqual([
      '2026-11-05',
      '2026-11-06',
      '2026-11-07',
      '2026-11-08',
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
    ]);
    // As high as they cost, the dearest day full.
    expect(columns.map((c) => c.style.height)).toEqual(['', '', '', '', '25%', '100%', '50%']);
    // They go with the words.
    expect(columns[0]!.closest('[data-words]')).toBeTruthy();
    const card = await hover(b);
    expect(rows(card).slice(1)).toEqual([
      'Thu, Nov 5 $0',
      'Fri, Nov 6 $0',
      'Sat, Nov 7 $0',
      'Sun, Nov 8 $0',
      'Mon, Nov 9 $7.10',
      'Tue, Nov 10 $28.40',
      'Today $14.20',
    ]);
    expect(linesOf(card)).toEqual(['Estimated at API list prices; your plan costs what it costs.']);
    await user().click(b);
    expect(env.app.tabs.analyticsShown).toBe(true);
  });

  it('names the machines that are not counted', async () => {
    await show(
      await setupTwoMachines({ configure: costs({ '2026-11-11': 1 }), m1Status: 'refused' }),
      'spend',
    );
    const lines = linesOf(await hover(await button('spend')));
    expect(lines[0]).toBe('Not counted: Ubuntu PC');
  });

  it('is gone until a machine has answered, and asks only while it is on the bar', async () => {
    const env = await setup((s) => {
      s.handlers['analytics.get'] = () => new Promise(() => {});
    });
    await show(env, 'agentCounts');
    expect(env.server.calls('analytics.get')).toHaveLength(0);
    env.app.bottomBar.show('spend');
    await waitFor(() => expect(env.server.calls('analytics.get')).toHaveLength(1));
    expect(onBar()).toEqual(['agentCounts']);
  });
});

describe('limit forecast', () => {
  const win = (key: string, utilization: number, resetsAt: number): UsageWindow => ({
    key,
    utilization,
    resetsAt,
    observedAt: NOON - MIN,
    source: 'usage',
  });
  const usage =
    (windows: UsageWindow[], runtime?: 'codex') =>
    (s: FakeServer): void => {
      s.handlers['usage.get'] = () => ({
        windows,
        refused: [],
        account: { email: 'me@x.cz', kind: 'login', ...(runtime ? { runtime } : {}) },
      });
    };

  it('says the next thing that happens to a limit, and opens Usage', async () => {
    const env = await show(
      await setup(usage([win('five_hour', 74.9, at(11, 15)), win('seven_day', 40, at(14, 14))])),
      'forecast',
    );
    const b = await button('forecast');
    expect(inFull(b)).toBe('5h runs out 12:40');
    expect(inShort(b)).toBe('12:40');
    expect(toned(b)).toEqual([['amber', '12:40']]);
    expect(b.getAttribute('aria-label')).toBe('Limit forecast: 5h runs out 12:40');
    expect(b.querySelector('[data-provider]')).toBeNull();
    expect(linesOf(await hover(b))).toEqual([
      '5-hour limit: runs out at 12:40',
      expect.stringMatching(/^Weekly limit: /),
    ]);
    await user().click(b);
    expect(env.app.usageAccounts.dialogOpen).toBe(true);
  });

  it("leads with the provider's logo when there are several accounts", async () => {
    await show(
      await setupTwoMachines({
        configure: usage([win('seven_day', 40, at(14, 14))]),
        configureRemote: usage([win('five_hour', 100, at(11, 15))], 'codex'),
      }),
      'forecast',
    );
    const b = await button('forecast');
    await waitFor(() => expect(inFull(b)).toBe('5h resets 15:00'));
    expect(toned(b)).toEqual([['red', '15:00']]);
    expect(b.querySelector('[data-provider="codex"]')).toBeTruthy();
    expect(b.getAttribute('aria-label')).toBe('Limit forecast: Codex, 5h resets 15:00');
  });

  it('moves on with the clock, and is gone while nothing is known', async () => {
    const { later } = holdClocks();
    await show(await setup(usage([win('five_hour', 1, at(11, 16, 45))])), 'forecast');
    // Fifteen minutes into its window.
    await tick();
    expect(onBar()).toEqual([]);
    later(16 * MIN);
    await waitFor(() => expect(onBar()).toEqual(['forecast']));
    expect(inFull(await button('forecast'))).toMatch(/^5h ends ≈ \d+%$/);
  });
});
