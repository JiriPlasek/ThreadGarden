import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { settingsDefaults } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BottomBar from '../../src/lib/components/bar/BottomBar.svelte';
import MachineHeading from '../../src/lib/components/layout/MachineHeading.svelte';
import MachinesWindow from '../../src/lib/components/machines/MachinesWindow.svelte';
import QuickSwitcher from '../../src/lib/components/QuickSwitcher.svelte';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import { appVersion } from '../../src/lib/native';
import type { AppState } from '../../src/lib/state/context';
import { VERSIONS_KEY } from '../../src/lib/state/machines.svelte';
import { chips, load } from '../bar/helpers';
import { LOCAL, M1, ordered, setup, setupTwoMachines } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';
import { selectMachine, showCategory } from '../settings/category';
import {
  fakePlots,
  linesOn,
  loaded,
  MINUTE,
  recordOf,
  rowsOf,
  shownMachine,
  textOf,
  win,
} from './helpers';

/** The Machines window (bottom bar design, part 2). */

vi.setConfig({ testTimeout: 15_000 });

/** Noon, here. */
const NOON = new Date(2026, 11, 20, 12, 0).getTime();

let apps: AppState[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
  fakePlots(620);
});
afterEach(() => {
  for (const a of apps) {
    a.machineStats.dispose();
    a.pings.dispose();
  }
  apps = [];
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const user = () => userEvent.setup({ pointerEventsCheck: 0 });
/** Ubuntu PC: 60 % RAM all day, but 99 % at 03:41 for ten minutes, and 22 % CPU. */
const day = () => recordOf(Date.now(), (ago) => (ago <= 499 && ago > 489 ? 99 : 60));
const ubuntu = loaded(load(91, 37, 52), day);

type Setup = Parameters<typeof setupTwoMachines>[0];
const two = async (o: Setup = {}) => {
  const env = await setupTwoMachines({
    configure: loaded(load(48, 12, 61), () => recordOf(Date.now(), () => 45)),
    configureRemote: ubuntu,
    ...o,
  });
  apps.push(env.app);
  return env;
};
type Env = { app: AppState; context: Map<unknown, unknown> };
/** The window on Ubuntu PC. */
const open = async <E extends Env>(env: E, id = M1): Promise<E> => {
  render(MachinesWindow, { context: env.context });
  env.app.interaction.openMachine(id);
  await waitFor(() => win());
  return env;
};
const button = (name: string | RegExp) => within(win()).getByRole('button', { name });
const note = (): string | null => {
  const el = win().querySelector('[data-record-note]');
  return el ? textOf(el) : null;
};

describe('the ways in and out', () => {
  it('opens on a machine from its chip on the bar', async () => {
    const env = await two();
    render(BottomBar, { context: env.context });
    render(MachinesWindow, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(2));
    await user().click(chips()[1]!);
    await waitFor(() => expect(shownMachine('Ubuntu PC')).toBeTruthy());
    expect(env.app.interaction.settingsOpen).toBe(false);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user().click(chips()[0]!);
    await waitFor(() => expect(shownMachine('This PC')).toBeTruthy());
  });

  it('opens from Ctrl+K on the machine it was on, at first on This PC', async () => {
    const env = await two({ configure: ordered(M1, LOCAL) });
    render(QuickSwitcher, { context: env.context });
    render(MachinesWindow, { context: env.context });
    const command = async () => {
      await userEvent.keyboard('{Control>}k{/Control}');
      await user().click(await screen.findByRole('option', { name: 'Machines' }));
      await waitFor(() => win());
    };
    await command();
    expect(shownMachine('This PC')).toBeTruthy();
    await user().click(within(win()).getByRole('option', { name: /^Ubuntu PC/ }));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await command();
    expect(shownMachine('Ubuntu PC')).toBeTruthy();
  });

  it('takes the place of Settings, and Settings its', async () => {
    const env = await two({
      configure: (s) => (s.handlers['settings.get'] = () => settingsDefaults),
    });
    render(SettingsDialog, { context: env.context });
    render(MachinesWindow, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const settings = await screen.findByRole('dialog', { name: 'Settings' });
    await showCategory(settings, 'Machines');
    const detail = await selectMachine(settings, 'Ubuntu PC');
    await user().click(within(detail).getByRole('button', { name: 'History' }));
    await waitFor(() => expect(shownMachine('Ubuntu PC')).toBeTruthy());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull());

    await user().click(button('Settings'));
    const again = await screen.findByRole('dialog', { name: 'Settings' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Machines' })).toBeNull());
    expect(within(again).getByRole('group', { name: 'Ubuntu PC' })).toBeTruthy();
  });

  it('"Open settings" in the left column still leads to Settings', async () => {
    const env = await two({ m1Status: 'refused' });
    render(MachineHeading, {
      context: env.context,
      props: { machine: env.app.machines.get(M1)!, collapsed: false, onToggle: () => {} },
    });
    await user().click(screen.getByRole('button', { name: 'Open settings' }));
    expect(env.app.interaction.settingsMachine).toBe(M1);
    expect(env.app.interaction.settingsOpen).toBe(true);
    expect(env.app.interaction.machinesOpen).toBe(false);
  });
});

describe('the list', () => {
  it("has every machine in the user's order, one that isn't on with its state", async () => {
    const env = await two({
      configure: (s) => {
        loaded(load(48, 12, 61))(s);
        ordered('m2', M1, LOCAL)(s);
      },
      more: [
        { id: 'm2', name: 'Studio' },
        { id: 'm3', name: 'Laptop' },
      ],
    });
    env.others.m3!.refuse = true;
    env.others.m3!.drop();
    await open(env);
    await waitFor(() =>
      expect(rowsOf()).toEqual([
        'Studio: no readings',
        '> Ubuntu PC: RAM 91%, CPU 37%',
        'This PC: RAM 48%, CPU 12%',
        'Laptop: Unreachable',
      ]),
    );
    const row = (name: RegExp) => textOf(within(win()).getByRole('option', { name }));
    expect(row(/^Ubuntu PC/)).toBe('Ubuntu PC 91% 37%');
    expect([...win().querySelectorAll('[role="option"] [data-tone]')].map(textOf)).toEqual(['91%']);
    expect(row(/^Laptop/)).toBe('Laptop Unreachable');
  });

  it('moves the selection with the arrow keys, Home and End', async () => {
    const env = await two({ more: [{ id: 'm2', name: 'Studio' }] });
    await open(env);
    const selected = () => rowsOf().findIndex((r) => r.startsWith('> '));
    // It has the focus at once.
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Ubuntu PC/),
    );
    await userEvent.keyboard('{ArrowDown}');
    expect(selected()).toBe(2);
    expect(shownMachine('Studio')).toBeTruthy();
    expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^Studio/);
    await userEvent.keyboard('{ArrowDown}');
    expect(selected()).toBe(2);
    await userEvent.keyboard('{Home}');
    expect(selected()).toBe(0);
    await userEvent.keyboard('{ArrowUp}');
    expect(selected()).toBe(0);
    await userEvent.keyboard('{End}');
    expect(selected()).toBe(2);
  });

  it('goes on with This PC when the machine on show is removed', async () => {
    const env = await open(await two());
    await env.app.machines.remove(M1);
    await waitFor(() => expect(shownMachine('This PC')).toBeTruthy());
    expect(rowsOf()).toHaveLength(1);
  });
});

describe("a machine's last day", () => {
  it('draws RAM and CPU, with the highest and the average in words', async () => {
    await open(await two());
    const machine = shownMachine('Ubuntu PC');
    const heading = (name: RegExp) => textOf(within(machine).getByRole('heading', { name }));
    await waitFor(() =>
      expect(heading(/^RAM/)).toBe('RAM 91% 29.1 of 32 GB · highest 99% at 03:41'),
    );
    expect(heading(/^CPU/)).toBe('CPU 37% of 16 cores · average 22%');
    expect(textOf(machine)).toContain('up 6 days');

    const [ram, ...others] = linesOn('ram');
    expect(others).toEqual([]);
    expect(ram).toHaveLength(288);
    expect(ram![0]).toEqual({ x: 0, y: 40 });
    // 03:40, 187 steps after 12:05.
    expect(ram![187]!.y).toBe(1);
    expect(ram![187]!.x).toBeCloseTo((187 / 287) * 620);
    expect(ram!.at(-1)).toEqual({ x: 620, y: 9 });
    expect(linesOn('cpu')[0]!.at(-1)).toEqual({ x: 620, y: 63 });
  });

  it('breaks the line where nothing was recorded', async () => {
    const asleep = () => recordOf(Date.now(), (ago) => (ago < 300 && ago > 100 ? null : 60));
    await open(await two({ configureRemote: loaded(load(91, 37, 52), asleep) }));
    await waitFor(() => expect(linesOn('ram')).toHaveLength(2));
  });

  it('goes on with each reading', async () => {
    const env = await open(await two());
    await waitFor(() => expect(linesOn('ram')[0]?.at(-1)).toEqual({ x: 620, y: 9 }));
    env.remote.push('machine.stats', { ...load(97, 80, 52), at: Date.now() });
    await waitFor(() => expect(linesOn('ram')[0]?.at(-1)).toEqual({ x: 620, y: 3 }));
  });

  it('shows the last hour, and keeps to it when it is opened again', async () => {
    const env = await open(await two());
    await user().click(within(win()).getByRole('radio', { name: 'Last hour' }));
    const ram = () => textOf(within(win()).getByRole('heading', { name: /^RAM/ }));
    await waitFor(() => expect(ram()).toBe('RAM 91% 29.1 of 32 GB · highest 91% at 12:00'));
    expect(linesOn('ram')[0]).toHaveLength(60);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    env.app.interaction.openMachine(M1);
    await waitFor(() => win());
    expect(within(win()).getByRole<HTMLInputElement>('radio', { name: 'Last hour' }).checked).toBe(
      true,
    );
  });

  it('has as many times below as their size leaves room for', async () => {
    const env = await open(await two());
    const times = () => win().querySelectorAll('[data-load-graph="ram"] [data-tick]').length;
    await waitFor(() => expect(times()).toBe(12));
    env.app.settings.scale = 1.5;
    await waitFor(() => expect(times()).toBe(8));
  });

  it('has the time go on while nothing is read, as after this PC slept', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: NOON });
    await open(await two());
    const times = () =>
      [...win().querySelectorAll('[data-load-graph="ram"] [data-tick]')].map((t) => t.textContent);
    await waitFor(() => expect(times().at(-1)).toBe('12:00'));
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(288));
    vi.setSystemTime(NOON + 6 * 60 * MINUTE);
    vi.advanceTimersByTime(5000);
    await waitFor(() => expect(times().at(-1)).toBe('18:00'));
    // Nothing is known of the hours since.
    expect(linesOn('ram')[0]!.at(-1)!.x).toBeCloseTo((215 / 287) * 620);
  });
});

describe('reading the graphs', () => {
  const graphs = () => within(win()).getByRole('group', { name: /arrow keys/ });
  const said = () => textOf(within(graphs()).getByRole('status'));
  const tip = () => win().querySelector('[data-load-tip]');
  const point = (x: number) =>
    fireEvent(graphs(), new PointerEvent('pointermove', { clientX: 40 + x, bubbles: true }));
  /** Where each graph's dot stands. */
  const dots = () =>
    [...win().querySelectorAll('[data-load-plot] circle')].map((c) => ({
      x: Number(c.getAttribute('cx')),
      y: Number(c.getAttribute('cy')),
    }));

  it('shows the time and both figures under the pointer, on one line through both', async () => {
    await open(await two());
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(288));
    expect(tip()).toBeNull();
    expect(dots()).toEqual([
      { x: 620, y: 9 },
      { x: 620, y: 63 },
    ]);
    await point((187 / 287) * 620 + 0.8);
    expect(textOf(tip()!)).toBe('03:40 99% RAM 22% CPU');
    expect(dots()).toEqual([
      { x: expect.closeTo((187 / 287) * 620), y: 1 },
      { x: expect.closeTo((187 / 287) * 620), y: 78 },
    ]);
    const lines = [...win().querySelectorAll('[data-crosshair]')];
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => Number(l.getAttribute('x1')))).toEqual([
      expect.closeTo((187 / 287) * 620),
      expect.closeTo((187 / 287) * 620),
    ]);
    // Past either end counts as the end.
    await point(-30);
    expect(textOf(tip()!)).toMatch(/^12:05 60% RAM/);
    await point(700);
    expect(textOf(tip()!)).toBe('12:00 91% RAM 37% CPU');
    await fireEvent.pointerLeave(graphs());
    expect(tip()).toBeNull();
  });

  it('stays on the graph when the range changes under the pointer', async () => {
    const env = await open(await two());
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(288));
    await point(620);
    env.app.machineHistory.range = 'hour';
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(60));
    expect(textOf(tip()!)).toBe('12:00 91% RAM 37% CPU');
    expect(dots()[0]).toEqual({ x: 620, y: 9 });
  });

  it('says them with the arrow keys', async () => {
    await open(await two());
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(288));
    graphs().focus();
    await waitFor(() => expect(said()).toBe('12:00: RAM 91%, CPU 37%'));
    await userEvent.keyboard('{ArrowLeft}');
    expect(said()).toBe('11:55: RAM 60%, CPU 22%');
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    expect(said()).toBe('12:00: RAM 91%, CPU 37%');
    await userEvent.keyboard('{Home}');
    expect(said()).toBe('12:05: RAM 60%, CPU 22%');
    await userEvent.keyboard('{End}');
    expect(said()).toBe('12:00: RAM 91%, CPU 37%');
  });

  /** The machine says how loaded it is now. */
  const reads = async (env: { remote: FakeServer }, ram: number, cpu: number) => {
    env.remote.push('machine.stats', { ...load(ram, cpu, 52), at: Date.now() });
    await waitFor(() =>
      expect(textOf(within(win()).getByRole('heading', { name: /^RAM/ }))).toContain(`RAM ${ram}%`),
    );
  };

  it('says only what it was asked for, whatever the machine goes on to say', async () => {
    const env = await open(await two());
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(288));
    graphs().focus();
    await waitFor(() => expect(said()).toBe('12:00: RAM 91%, CPU 37%'));
    // To see, it is the newest all the time.
    vi.setSystemTime(NOON + 5 * MINUTE);
    await reads(env, 95, 51);
    expect(textOf(tip()!)).toBe('12:05 95% RAM 51% CPU');
    expect(said()).toBe('12:00: RAM 91%, CPU 37%');
    await userEvent.keyboard('{End}');
    expect(said()).toBe('12:05: RAM 95%, CPU 51%');
    vi.setSystemTime(NOON + 10 * MINUTE);
    await reads(env, 62, 9);
    expect(textOf(tip()!)).toBe('12:10 62% RAM 9% CPU');
    expect(said()).toBe('12:05: RAM 95%, CPU 51%');
    // The pointer has the figures beside it.
    await point(0);
    expect(textOf(tip()!)).toMatch(/^12:15/);
    expect(said()).toBe('12:05: RAM 95%, CPU 51%');
    graphs().blur();
    await waitFor(() => expect(tip()).toBeNull());
    expect(said()).toBe('');
  });

  it('stays at the moment the arrow keys went to while the time goes on', async () => {
    const env = await open(await two());
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(288));
    graphs().focus();
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(said()).toBe('11:50: RAM 60%, CPU 22%');
    vi.setSystemTime(NOON + 5 * MINUTE);
    await reads(env, 70, 20);
    expect(textOf(tip()!)).toBe('11:50 60% RAM 22% CPU');
    await userEvent.keyboard('{ArrowLeft}');
    expect(said()).toBe('11:45: RAM 60%, CPU 22%');
    await userEvent.keyboard('{End}');
    expect(said()).toBe('12:05: RAM 70%, CPU 20%');
  });

  it('says so where nothing is known', async () => {
    const asleep = () =>
      recordOf(
        Date.now(),
        (ago) => (ago < 300 && ago > 100 ? null : 60),
        () => null,
      );
    await open(await two({ configureRemote: loaded(load(91, 37, 52), asleep) }));
    await waitFor(() => expect(linesOn('ram')).toHaveLength(2));
    graphs().focus();
    // 200 minutes back.
    await userEvent.keyboard('{ArrowLeft>40/}');
    expect(textOf(tip()!)).toBe('08:40 No readings');
    expect(dots()).toEqual([]);
    expect(said()).toBe('08:40: no readings');
    // A CPU that wasn't read is no 0 %.
    await userEvent.keyboard('{Home}');
    expect(textOf(tip()!)).toBe('12:05 60% RAM — CPU');
    expect(said()).toBe('12:05: RAM 60%, CPU not read');
  });
});

describe('what it says when there is less', () => {
  it('an older service: since when, and what to do about it', async () => {
    const env = await open(await two({ configureRemote: loaded(load(91, 37, 52)) }));
    await waitFor(() =>
      expect(note()).toBe(
        'Readings since 12:00. Update Threadgarden on Ubuntu PC to see the whole day.',
      ),
    );
    expect(linesOn('ram')[0]).toHaveLength(1);
    // What was seen covers the hour by now.
    vi.setSystemTime(NOON + 70 * MINUTE);
    env.remote.push('machine.stats', { ...load(80, 30, 52), at: Date.now() });
    await user().click(within(win()).getByRole('radio', { name: 'Last hour' }));
    await waitFor(() => expect(note()).toBeNull());
  });

  it('one as new as the app that keeps no record (it has no database): only since when', async () => {
    await open(
      await two({
        configureRemote: (s) => {
          loaded(load(91, 37, 52))(s);
          const hello = s.handlers.hello!;
          s.handlers.hello = (p) => ({ ...(hello(p) as object), serviceVersion: appVersion });
        },
      }),
    );
    await waitFor(() => expect(note()).toBe('Readings since 12:00.'));
  });

  it("This PC's older service: restart it", async () => {
    const env = await setup(loaded(load(48, 12, 61)));
    apps.push(env.app);
    env.app.connection.restartNeeded = true;
    await open(env, LOCAL);
    await waitFor(() =>
      expect(note()).toBe('Readings since 12:00. Restart the service to see the whole day.'),
    );
    // As new as the app, it keeps no record because it has no database.
    env.app.connection.restartNeeded = false;
    await waitFor(() => expect(note()).toBe('Readings since 12:00.'));
  });

  it('one too old to say how loaded it is', async () => {
    await open(await two({ configureRemote: () => {} }));
    await waitFor(() =>
      expect(note()).toBe('Update Threadgarden on Ubuntu PC to see how loaded it is.'),
    );
  });

  it('off or unreachable: what was seen, and that its record comes back with it', async () => {
    const env = await open(await two());
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(288));
    env.remote.refuse = true;
    env.remote.drop();
    await waitFor(() => expect(note()).toBe('Its own record comes back with it.'));
    const machine = shownMachine('Ubuntu PC');
    expect(textOf(machine)).toContain('Unreachable');
    expect(textOf(within(machine).getByRole('heading', { name: /^RAM/ }))).toBe(
      'RAM highest 99% at 03:41',
    );
    expect(textOf(machine)).not.toContain('Disk');
    expect(linesOn('ram')[0]).toHaveLength(288);
  });

  /** Ubuntu PC off since the app was started; `seen`: what is remembered of it. */
  const offSinceStart = async (seen?: object) => {
    const env = await setupTwoMachines({
      waitForOn: false,
      configure: (s) => {
        const get = s.handlers['uiState.get']!;
        s.handlers['uiState.get'] = (p) =>
          (p as { key: string }).key === VERSIONS_KEY ? { value: { [M1]: seen } } : get(p);
      },
      configureRemote: (s: FakeServer) => (s.refuse = true),
    });
    apps.push(env.app);
    await waitFor(() => expect(env.app.machines.get(M1)).toBeTruthy());
    return open(env);
  };

  it('off since the app was started: that its record comes back with it', async () => {
    await offSinceStart({ version: '0.1.0', canUpdate: true, keepsRecord: true });
    await waitFor(() => expect(note()).toBe('Its own record comes back with it.'));
    expect(textOf(shownMachine('Ubuntu PC'))).toContain('No readings yet.');
  });

  it('nothing yet', async () => {
    await offSinceStart({ version: '0.1.0', canUpdate: true });
    expect(textOf(shownMachine('Ubuntu PC'))).toContain('No readings yet.');
    expect(note()).toBeNull();
    await user().click(within(win()).getByRole('radio', { name: 'Last hour' }));
    expect(textOf(shownMachine('Ubuntu PC'))).toContain('No readings yet.');
  });

  it('nothing in the hour shown', async () => {
    const env = await two();
    env.remote.refuse = true;
    env.remote.drop();
    vi.setSystemTime(NOON + 120 * MINUTE);
    await open(env);
    expect(textOf(shownMachine('Ubuntu PC'))).not.toContain('No readings');
    await user().click(within(win()).getByRole('radio', { name: 'Last hour' }));
    await waitFor(() =>
      expect(textOf(shownMachine('Ubuntu PC'))).toContain('No readings in the last hour.'),
    );
  });

  it('a failed request: try again', async () => {
    const env = await two({
      configureRemote: (s) => {
        ubuntu(s);
        s.handlers['machine.history'] = () => {
          throw new RpcFail('INTERNAL', 'nope');
        };
      },
    });
    await open(env);
    await waitFor(() => expect(note()).toContain("Couldn't load the last day."));
    expect(linesOn('ram')[0]).toHaveLength(1);
    env.remote.handlers['machine.history'] = day;
    await user().click(button('Try again'));
    await waitFor(() => expect(linesOn('ram')[0]).toHaveLength(288));
    expect(note()).toBeNull();
  });

  it('a slow answer: that it is on its way, though not at once', async () => {
    const env = await two();
    env.remote.silent.add('machine.history');
    const from = performance.now();
    await open(env);
    await waitFor(() => expect(note()).toBe('Loading the last day…'), { timeout: 5000 });
    expect(performance.now() - from).toBeGreaterThan(390);
  });
});

describe('what stands below', () => {
  const facts = () => textOf(win().querySelector('[data-machine-facts]')!);

  it('tells disk, ping and agents working', async () => {
    const env = await two();
    const real = env.app.pings.of;
    env.app.pings.of = (id) => (id === M1 ? 4 : real(id));
    await open(env);
    await waitFor(() => expect(facts()).toBe('Disk 52% · 480 GB free Ping 4 ms Agents working 0'));
    await user().click(within(win()).getByRole('option', { name: /^This PC/ }));
    await waitFor(() => expect(facts()).toBe('Disk 61% · 390 GB free Agents working 0'));
  });

  it('times the machines only while it is open', async () => {
    const env = await two();
    const stop = vi.fn();
    const watch = vi.fn(() => stop);
    env.app.pings.watch = watch;
    await open(env);
    expect(watch).toHaveBeenCalledTimes(1);
    await user().click(within(win()).getByRole('option', { name: /^This PC/ }));
    expect(stop).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(watch).toHaveBeenCalledTimes(1);
  });
});
