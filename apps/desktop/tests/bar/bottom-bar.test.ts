import { PROCESSES_CAPABILITY, type ProcessRun } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BottomBar from '../../src/lib/components/bar/BottomBar.svelte';
import { BAR_ITEMS } from '../../src/lib/bar/items';
import { BottomBarState } from '../../src/lib/state/bottom-bar.svelte';
import { LOCAL, advertise, ordered, setup, setupTwoMachines } from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';
import {
  bar,
  chipNames,
  chips,
  fakeLayout,
  fiveMachines,
  load,
  M1,
  onBar,
  PX,
  reports,
  rows,
} from './helpers';

vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const user = () => userEvent.setup({ pointerEventsCheck: 0 });
const calm = load(48, 12, 61);
/** The card a hover brings up. */
const card = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-tooltip-content]');

const run = (over: Partial<ProcessRun> = {}): ProcessRun => ({
  runId: 'r1',
  key: 'k1',
  name: 'dev',
  command: 'pnpm run dev',
  runFolder: '/elsewhere',
  entry: { kind: 'script', file: 'package.json', name: 'dev' },
  cols: 80,
  rows: 24,
  startedAt: Date.now() - 60_000,
  state: 'running',
  port: 5173,
  ...over,
});
const runs =
  (...list: ProcessRun[]) =>
  (s: FakeServer): void => {
    advertise(s, PROCESSES_CAPABILITY);
    s.handlers['processes.all'] = () => ({ runs: list });
    s.handlers['processes.get'] = () => ({ run: list[0], output: 'ready\r\n', offset: 0 });
    s.handlers['processes.unwatch'] = () => ({});
  };

/** Clicks something floating-ui will measure (jsdom gives it no box). */
const press = async (el: HTMLElement): Promise<void> => {
  el.getClientRects = () => [new DOMRect(0, 0, 80, 24)] as unknown as DOMRectList;
  await user().click(el);
};

describe('machines on the bottom bar', () => {
  it('shows each machine that is on with a reading, in order, with its figures', async () => {
    const env = await setupTwoMachines({
      configure: reports(calm),
      configureRemote: reports(load(91, 37, 52)),
      // On, but too old to say how loaded it is.
      more: [{ id: 'm2', name: 'Studio' }],
    });
    render(BottomBar, { context: env.context });
    await waitFor(() =>
      expect(chipNames()).toEqual([
        'This PC: RAM 48%, CPU 12%, disk 61%',
        'Ubuntu PC: RAM 91%, CPU 37%, disk 52%',
      ]),
    );
    expect(chips()[1]!.textContent?.replace(/\s+/g, ' ').trim()).toBe('91% 37% 52%');
    // Amber from 80 %, red from 90 %.
    expect(
      within(chips()[1]!).getByText('91%').closest('[data-tone]')?.getAttribute('data-tone'),
    ).toBe('red');
    expect(within(chips()[1]!).getByText('37%').closest('[data-tone]')).toBeNull();

    env.remote.drop();
    await waitFor(() => expect(chipNames()).toEqual(['This PC: RAM 48%, CPU 12%, disk 61%']));
  });

  it("shows them in the user's order", async () => {
    const env = await setupTwoMachines({
      configure: (s) => {
        reports(calm)(s);
        ordered('m2', LOCAL, M1)(s);
      },
      configureRemote: reports(load(91, 37, 52)),
      more: [{ id: 'm2', name: 'Studio', capabilities: ['remote', 'machine-stats'] }],
    });
    env.others.m2!.push('machine.stats', load(30, 20, 10));
    render(BottomBar, { context: env.context });
    const names = () => chipNames().map((n) => n.split(':')[0]);
    await waitFor(() => expect(names()).toEqual(['Studio', 'This PC', 'Ubuntu PC']));
    env.app.machines.order.place(LOCAL, null);
    await waitFor(() => expect(names()).toEqual(['Studio', 'Ubuntu PC', 'This PC']));
  });

  it('shows — for a CPU not read yet and leaves out a disk that cannot be read', async () => {
    const env = await setup(reports(load(48, null, null)));
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chipNames()).toEqual(['This PC: RAM 48%, CPU not read yet']));
    expect(chips()[0]!.textContent?.replace(/\s+/g, ' ').trim()).toBe('48% —');
  });

  it('shows the chosen figures only', async () => {
    const env = await setup(reports(calm));
    env.app.bottomBar.setFigure('ram', false);
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chipNames()).toEqual(['This PC: CPU 12%, disk 61%']));
    env.app.bottomBar.setFigure('disk', false);
    await waitFor(() => expect(chipNames()).toEqual(['This PC: CPU 12%']));
  });

  it('little bars write a high figure out', async () => {
    const env = await setupTwoMachines({
      configure: reports(calm),
      configureRemote: reports(load(91, 37, 52)),
    });
    env.app.bottomBar.setLook('bars');
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(2));
    const [here, there] = chips() as [HTMLElement, HTMLElement];
    expect(here.textContent?.trim()).toBe('');
    expect(there.textContent?.trim()).toBe('91%');
    // A bar per figure, as long as the figure is large.
    const lengths = (chip: HTMLElement) =>
      [...chip.querySelectorAll<HTMLElement>('[data-bar-figure]')].map((b) => [
        b.dataset.barFigure,
        b.style.width,
      ]);
    expect(lengths(there)).toEqual([
      ['ram', '91%'],
      ['cpu', '37%'],
      ['disk', '52%'],
    ]);
    // The names say it all the same.
    expect(chipNames()[0]).toBe('This PC: RAM 48%, CPU 12%, disk 61%');
  });

  it("shows the machine's name where icons are disabled", async () => {
    const env = await setupTwoMachines({
      configure: reports(calm),
      configureRemote: reports(calm),
    });
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(2));
    expect(within(chips()[1]!).queryByText('Ubuntu PC')).toBeNull();
    env.app.machines.setIconsDisabled(true);
    await waitFor(() => expect(within(chips()[1]!).getByText('Ubuntu PC')).toBeTruthy());
  });

  it('opens Settings on the machine', async () => {
    const env = await setupTwoMachines({ configureRemote: reports(calm) });
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(1));
    await user().click(chips()[0]!);
    expect(env.app.interaction.settingsSection).toBe('machines');
    expect(env.app.interaction.settingsMachine).toBe(M1);
    expect(env.app.interaction.settingsOpen).toBe(true);
  });

  it('tells the whole story on hover', async () => {
    const env = await setupTwoMachines({
      configureRemote: reports(load(50, 37.4, 52)),
      m1Host: 'wsl',
    });
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(1));
    await user().hover(chips()[0]!);
    await waitFor(() => expect(card()).not.toBeNull(), { timeout: 2000 });
    expect(rows(card()!)).toEqual([
      "RAM 50% 16 of 32 GB (WSL's share)",
      'CPU 37% 16 cores',
      'Disk 52% 480 GB free',
    ]);
    const text = card()!.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('Ubuntu PC · WSL');
    expect(text).toContain('No agents working');
  });
});

describe('machines folded into +N', () => {
  const hot = load(40, 95, 50);
  const plus = (): HTMLElement | null =>
    bar().querySelector<HTMLElement>('[data-bar-plus]:not([data-folded])');
  /** Room for Stop all work in short and three machines, with +N and its worst figure. */
  const THREE = PX.short + 3 * PX.machine + PX.plus + PX.plusHigh;

  it('names them, shows the worst and opens it', async () => {
    fakeLayout(THREE);
    const env = await fiveMachines([calm, load(91, 37, 52), calm, load(84, 10, 10), hot]);
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(3));
    expect(chips(true)).toHaveLength(5);
    expect(plus()!.getAttribute('aria-label')).toBe('2 more machines. Laptop: CPU 95%');
    expect(plus()!.textContent?.replace(/\s+/g, ' ').trim()).toBe('+2 95%');

    await user().hover(plus()!);
    await waitFor(() => expect(card()).not.toBeNull(), { timeout: 2000 });
    expect(rows(card()!)).toEqual([
      'Machine RAM CPU Disk',
      'Rocket 84% 10% 10%',
      'Laptop 40% 95% 50%',
    ]);

    await user().click(plus()!);
    expect(env.app.interaction.settingsMachine).toBe('m4');
  });

  it('opens the first one while none is high', async () => {
    fakeLayout(THREE);
    const env = await fiveMachines([calm, calm, calm, calm, calm]);
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(plus()?.getAttribute('aria-label')).toBe('2 more machines'));
    expect(plus()!.textContent?.trim()).toBe('+2');
    await user().click(plus()!);
    expect(env.app.interaction.settingsMachine).toBe('m3');
  });

  it('counts what is left when a folded machine goes off, and leaves no card behind', async () => {
    fakeLayout(THREE);
    const env = await fiveMachines([calm, calm, calm, calm, hot]);
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(plus()?.textContent).toContain('+2'));
    await user().hover(plus()!);
    await waitFor(() => expect(card()).not.toBeNull(), { timeout: 2000 });

    env.others.m4!.drop();
    await waitFor(() => expect(plus()?.textContent?.trim()).toBe('+1'));
    expect(plus()!.getAttribute('aria-label')).toBe('1 more machine');
    expect(within(card()!).queryByText('Laptop')).toBeNull();

    // Four chips fit as soon as nothing is left to fold but the fourth.
    env.others.m3!.drop();
    await waitFor(() => expect(plus()).toBeNull());
    await waitFor(() => expect(card()).toBeNull());
    expect(chips()).toHaveLength(3);
  });

  it('is measured by the longest name it can show where icons are disabled', async () => {
    const env = await fiveMachines([calm, calm, calm, calm, calm]);
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(5));
    const sample = () => bar().querySelector('[data-probe="plusHigh"]')!.textContent!;
    expect(sample().trim()).toBe('100%');
    env.app.machines.setIconsDisabled(true);
    // Any of them may be the worst one it names: each lies in the sample.
    for (const name of ['This PC', 'Ubuntu PC', 'Studio', 'Rocket', 'Laptop'])
      await waitFor(() => expect(sample()).toContain(name));
  });

  it('closes the card of a machine that folds away under the pointer', async () => {
    const layout = fakeLayout(1000);
    const env = await fiveMachines([calm, calm, calm, calm, calm]);
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(5));
    await user().hover(chips()[4]!);
    await waitFor(() => expect(card()).not.toBeNull(), { timeout: 2000 });
    layout.resize(THREE);
    await waitFor(() => expect(chips()).toHaveLength(3));
    await waitFor(() => expect(card()).toBeNull());
  });
});

describe('what gives way', () => {
  it('takes the short forms when it is narrow, and the full ones back when it is wide', async () => {
    const layout = fakeLayout(PX.item + PX.machine);
    const env = await setup(reports(calm));
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(bar().hasAttribute('data-short')).toBe(false);
    layout.resize(PX.item + PX.machine - 1);
    await tick();
    expect(bar().hasAttribute('data-short')).toBe(true);
    // Its name doesn't depend on what is written on it.
    expect(within(bar()).getByRole('button', { name: 'Stop all work' })).toBeTruthy();
    layout.resize(1000);
    await tick();
    expect(bar().hasAttribute('data-short')).toBe(false);
  });

  it('decides again when something comes or goes', async () => {
    fakeLayout(PX.item + PX.short + PX.machine);
    const env = await setup((s) => {
      reports(calm)(s);
      runs()(s);
    });
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(1));
    expect(bar().hasAttribute('data-short')).toBe(false);
    env.server.push('process.run', run());
    await waitFor(() => expect(onBar()).toContain('processes'));
    await waitFor(() => expect(bar().hasAttribute('data-short')).toBe(true));
  });

  it('keeps its fit while it has no width', async () => {
    const layout = fakeLayout(PX.short + 3 * PX.machine + PX.plus + PX.plusHigh);
    const env = await fiveMachines([calm, calm, calm, calm, calm]);
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(3));
    layout.resize(0);
    await tick();
    expect(chips()).toHaveLength(3);
    expect(onBar()).toEqual(['machines', 'stopAll']);
    layout.resize(1000);
    await tick();
    expect(chips()).toHaveLength(5);
  });

  it('⋯ holds what left, working', async () => {
    fakeLayout(PX.short + PX.machine + PX.more);
    const env = await setup((s) => {
      reports(calm)(s);
      runs(run(), run({ runId: 'r2', key: 'k2', name: 'docs' }))(s);
    });
    render(BottomBar, { context: env.context });
    const more = await screen.findByRole('button', { name: 'More on the bar: Processes' });
    expect(onBar()).toEqual(['machines', 'stopAll']);
    await press(more);
    const panel = await screen.findByRole('dialog', { name: 'More on the bar' });
    expect(within(panel).getByText('Processes')).toBeTruthy();
    await press(within(panel).getByRole('button', { name: '▶ 2 processes' }));
    const list = await screen.findByRole('list', { name: 'Processes' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    // The list opened on top of the panel; an output is a dialog, and the panel would lie over it.
    expect(panel.isConnected).toBe(true);
    await user().click(within(list).getByRole('button', { name: /^dev/ }));
    expect(await screen.findByRole('dialog', { name: 'dev' })).toBeTruthy();
    await waitFor(() => expect(panel.isConnected).toBe(false));
  });

  it('⋯ closes once a click in it leads elsewhere, so as not to lie over that', async () => {
    fakeLayout(PX.short + PX.machine + PX.more);
    const env = await setup((s) => {
      reports(calm)(s);
      runs(run())(s);
    });
    env.app.updates.kind = 'windows';
    env.app.updates.available = { version: '0.22.0', notes: null };
    env.app.updates.phase = 'available';
    render(BottomBar, { context: env.context });
    const more = await screen.findByRole('button', { name: /^More on the bar: .*Updates/ });
    await press(more);
    const panel = await screen.findByRole('dialog', { name: 'More on the bar' });
    // A click beside the buttons leads nowhere.
    await user().click(within(panel).getByText('Updates'));
    expect(panel.isConnected).toBe(true);
    // The update would stop the process: it asks first.
    await press(within(panel).getByRole('button', { name: 'Restart to update' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Update and restart?' });
    await waitFor(() => expect(panel.isConnected).toBe(false));
    // The focus is where the question is, not on what opened the panel.
    await waitFor(() => expect(ask.contains(document.activeElement)).toBe(true));
  });
});

describe('the bar itself', () => {
  it('draws nothing until the arrangement was read', async () => {
    const env = await setup(reports(calm));
    const state = (env.app.bottomBar = new BottomBarState());
    state.init(env.client);
    render(BottomBar, { context: env.context });
    await tick();
    expect(onBar()).toEqual([]);
    await state.restore();
    await waitFor(() => expect(onBar()).toEqual(['machines', 'stopAll']));
  });

  it('follows the arrangement', async () => {
    const env = await setup(reports(calm));
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(onBar()).toEqual(['machines', 'stopAll']));
    env.app.bottomBar.show('agents');
    env.app.bottomBar.place('machines', 'right', null);
    await waitFor(() => expect(onBar()).toEqual(['agents', 'stopAll', 'machines']));
    const space = bar().querySelector('[data-bar-space]')!;
    const agents = bar().querySelector('[data-bar-item="agents"]')!;
    expect(agents.compareDocumentPosition(space)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('stays, empty, with every item hidden', async () => {
    const env = await setup(reports(calm));
    for (const item of BAR_ITEMS) env.app.bottomBar.hide(item);
    render(BottomBar, { context: env.context });
    await tick();
    expect(bar()).toBeTruthy();
    expect(onBar()).toEqual([]);
  });

  it("keeps a process's output open when the last process ends", async () => {
    const env = await setup(runs(run()));
    render(BottomBar, { context: env.context });
    await press(await screen.findByRole('button', { name: '▶ 1 process' }));
    const list = await screen.findByRole('list', { name: 'Processes' });
    await user().click(within(list).getByRole('button', { name: /^dev/ }));
    const output = await screen.findByRole('dialog', { name: 'dev' });
    env.server.push('process.run', run({ state: 'ended', endReason: 'stopped', endedAt: 2 }));
    await waitFor(() => expect(onBar()).not.toContain('processes'));
    expect(output.isConnected).toBe(true);
    expect(screen.getByRole('dialog', { name: 'dev' })).toBe(output);
  });

  it('opens This PC, too', async () => {
    const env = await setup(reports(calm));
    render(BottomBar, { context: env.context });
    await waitFor(() => expect(chips()).toHaveLength(1));
    await user().click(chips()[0]!);
    expect(env.app.interaction.settingsMachine).toBe(LOCAL);
  });
});
