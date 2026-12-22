import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BottomBar from '../../src/lib/components/bar/BottomBar.svelte';
import MachinesWindow from '../../src/lib/components/machines/MachinesWindow.svelte';
import { ORDER_KEY } from '../../src/lib/state/machine-order.svelte';
import { fiveMachines, load } from '../bar/helpers';
import { ghost, moveTo, pointer } from '../bar/pointer';
import { LOCAL, M1, setup } from '../layout/harness';
import type { FakeServer } from '../service/fake-ws';
import { loaded, rowsOf, shownMachine, textOf, win } from './helpers';

/**
 * Ordering the machines in the Machines window (bottom bar design, "The machine
 * order"). This PC, Ubuntu PC, Studio, Rocket and Laptop stand in rows of 40 px,
 * so their middles are at 20, 60, 100, 140 and 180.
 */

const ROW = 40;
const AT_FIRST = ['This PC', 'Ubuntu PC', 'Studio', 'Rocket', 'Laptop'];

beforeEach(() => {
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.dataset.machineRow === undefined) return real.call(this);
    return new DOMRect(0, ROW * [...this.parentElement!.children].indexOf(this), 300, ROW);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const calm = load(48, 12, 61);

/** The window on Ubuntu PC, with the bar behind it. */
const shown = async () => {
  const env = await fiveMachines([calm, calm, calm, calm, calm]);
  render(BottomBar, { context: env.context });
  render(MachinesWindow, { context: env.context });
  env.app.interaction.openMachine(M1);
  await waitFor(() => win());
  return env;
};
const row = (name: string): HTMLElement =>
  within(win()).getByRole('option', { name: new RegExp(`^${name}:`) });
const names = (): string[] => rowsOf().map((r) => r.replace(/^> |:.*/g, ''));
const onBar = (): (string | undefined)[] =>
  [...document.querySelectorAll<HTMLElement>('footer [data-bar-machine]')].map(
    (chip) => chip.dataset.barMachine,
  );
const stored = (server: FakeServer): unknown[] =>
  server
    .calls('uiState.set')
    .map((c) => c.params as { key: string; value: unknown })
    .filter((p) => p.key === ORDER_KEY)
    .map((p) => p.value);

describe('dragging a machine', () => {
  it('puts it elsewhere, which the bar shows at once', async () => {
    const env = await shown();
    pointer(row('Ubuntu PC'), 'pointerdown', 150, 60);
    await moveTo(150, 95);
    expect(names()).toEqual(AT_FIRST);
    expect(ghost()).toBe('Ubuntu PC');
    expect(row('Ubuntu PC').dataset.dragged).toBeDefined();
    await moveTo(150, 105);
    expect(names()).toEqual(['This PC', 'Studio', 'Ubuntu PC', 'Rocket', 'Laptop']);
    // Studio's middle is at 60 now.
    await moveTo(150, 65);
    expect(names()).toEqual(['This PC', 'Studio', 'Ubuntu PC', 'Rocket', 'Laptop']);
    await moveTo(150, 55);
    expect(names()).toEqual(AT_FIRST);
    await moveTo(150, 10);
    expect(names()).toEqual(['Ubuntu PC', 'This PC', 'Studio', 'Rocket', 'Laptop']);
    expect(onBar()).toEqual([M1, LOCAL, 'm2', 'm3', 'm4']);
    expect(stored(env.server)).toEqual([]);

    pointer(window, 'pointerup', 150, 10);
    await waitFor(() => expect(stored(env.server)).toEqual([[M1, LOCAL, 'm2', 'm3', 'm4']]));
    expect(names()).toEqual(['Ubuntu PC', 'This PC', 'Studio', 'Rocket', 'Laptop']);
    expect(ghost()).toBeNull();
    expect(row('Ubuntu PC').dataset.dragged).toBeUndefined();
  });

  it('goes to the end, however far below the list it is let go', async () => {
    const env = await shown();
    pointer(row('This PC'), 'pointerdown', 150, 20);
    await moveTo(400, 700);
    pointer(window, 'pointerup', 400, 700);
    await waitFor(() => expect(names().at(-1)).toBe('This PC'));
    await waitFor(() => expect(stored(env.server)).toEqual([[M1, 'm2', 'm3', 'm4', LOCAL]]));
  });

  it('puts it back on Escape, and the window stays open', async () => {
    const env = await shown();
    pointer(row('Laptop'), 'pointerdown', 150, 180);
    await moveTo(150, 10);
    expect(names()[0]).toBe('Laptop');
    await userEvent.keyboard('{Escape}');
    expect(names()).toEqual(AT_FIRST);
    expect(ghost()).toBeNull();
    expect(stored(env.server)).toEqual([]);
    expect(env.app.interaction.machinesOpen).toBe(true);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('selects nothing', async () => {
    await shown();
    const laptop = row('Laptop');
    pointer(laptop, 'pointerdown', 150, 180);
    await moveTo(150, 10);
    pointer(window, 'pointerup', 150, 10);
    laptop.click();
    expect(names()[0]).toBe('Laptop');
    expect(rowsOf()[2]).toMatch(/^> Ubuntu PC/);
    // A press that goes nowhere does.
    await new Promise((done) => setTimeout(done));
    pointer(laptop, 'pointerdown', 150, 10);
    pointer(window, 'pointerup', 152, 11);
    laptop.click();
    await waitFor(() => expect(rowsOf()[0]).toMatch(/^> Laptop/));
  });

  it('gives the focus back to the machine on show', async () => {
    await shown();
    for (const end of ['pointerup', 'pointercancel']) {
      const laptop = row('Laptop');
      pointer(laptop, 'pointerdown', 150, 180);
      // As a browser does with a press on it.
      laptop.focus();
      await moveTo(150, 10);
      pointer(window, end, 150, 10);
      await waitFor(() => expect(document.activeElement).toBe(row('Ubuntu PC')));
    }
  });

  it('keeps it in view where the list scrolls', async () => {
    const seen: (string | undefined)[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (
      this: HTMLElement,
    ) {
      seen.push(this.dataset.machineRow);
    });
    await shown();
    pointer(row('Laptop'), 'pointerdown', 150, 180);
    await moveTo(150, 175);
    await moveTo(150, 170);
    expect(seen).toEqual([]);
    await moveTo(150, 90);
    await waitFor(() => expect(seen).toEqual(['m4']));
  });

  it('ends with the window', async () => {
    const env = await shown();
    pointer(row('Laptop'), 'pointerdown', 150, 180);
    await moveTo(150, 10);
    env.app.interaction.machinesOpen = false;
    await waitFor(() => expect(ghost()).toBeNull());
    expect(env.app.machines.list.map((m) => m.id)).toEqual([LOCAL, M1, 'm2', 'm3', 'm4']);
  });
});

describe('by the keyboard', () => {
  const said = (): string =>
    within(win()).getAllByRole('status').map(textOf).filter(Boolean).join(' | ');

  it('Alt+↑ and Alt+↓ move the machine on show, keep the focus on it and say where it is', async () => {
    const env = await shown();
    await waitFor(() => expect(document.activeElement).toBe(row('Ubuntu PC')));
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(names()).toEqual(['This PC', 'Studio', 'Ubuntu PC', 'Rocket', 'Laptop']);
    await waitFor(() => expect(said()).toBe('Ubuntu PC: 3 of 5'));
    expect(document.activeElement).toBe(row('Ubuntu PC'));
    expect(shownMachine('Ubuntu PC')).toBeTruthy();

    // As far as the first place, and no further.
    for (let i = 0; i < 3; i++) await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(names()).toEqual(['Ubuntu PC', 'This PC', 'Studio', 'Rocket', 'Laptop']);
    await waitFor(() => expect(said()).toBe('Ubuntu PC: 1 of 5'));
    expect(document.activeElement).toBe(row('Ubuntu PC'));
    await waitFor(() => expect(stored(env.server).at(-1)).toEqual([M1, LOCAL, 'm2', 'm3', 'm4']));

    // The arrow keys alone go on moving the selection.
    await userEvent.keyboard('{ArrowDown}');
    expect(rowsOf()[1]).toMatch(/^> This PC/);
  });

  it('stops at the last place', async () => {
    await shown();
    await waitFor(() => expect(document.activeElement).toBe(row('Ubuntu PC')));
    await userEvent.keyboard('{End}');
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(names()).toEqual(AT_FIRST);
    expect(rowsOf()[4]).toMatch(/^> Laptop/);
  });
});

describe('by the menu', () => {
  const menuOn = async (name: string): Promise<HTMLElement> => {
    await fireEvent.contextMenu(row(name));
    return screen.findByRole('menu', { name });
  };
  const choose = (menu: HTMLElement, name: string) =>
    userEvent.setup({ pointerEventsCheck: 0 }).click(within(menu).getByRole('menuitem', { name }));
  const gone = () => waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  /** What it offers, with the keys that do the same, but not what is disabled. */
  const offers = (menu: HTMLElement): string[] =>
    within(menu)
      .getAllByRole('menuitem')
      .filter((m) => m.getAttribute('aria-disabled') !== 'true')
      .map(textOf);

  it('moves the machine it was opened on, which is on show then', async () => {
    const env = await shown();
    await choose(await menuOn('Studio'), 'Move up');
    await gone();
    expect(names()).toEqual(['This PC', 'Studio', 'Ubuntu PC', 'Rocket', 'Laptop']);
    expect(shownMachine('Studio')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(row('Studio')));
    await waitFor(() => expect(stored(env.server)).toEqual([[LOCAL, 'm2', M1, 'm3', 'm4']]));

    await choose(await menuOn('Studio'), 'Move down');
    await gone();
    expect(names()).toEqual(AT_FIRST);
  });

  it('offers only a way there is', async () => {
    const env = await shown();
    expect(offers(await menuOn('This PC'))).toEqual(['Move down Alt+↓']);
    await userEvent.keyboard('{Escape}');
    await gone();
    expect(offers(await menuOn('Studio'))).toEqual(['Move up Alt+↑', 'Move down Alt+↓']);
    await userEvent.keyboard('{Escape}');
    await gone();
    expect(offers(await menuOn('Laptop'))).toEqual(['Move up Alt+↑']);
    // It goes with the window.
    env.app.interaction.machinesOpen = false;
    await gone();
  });
});

it('one machine has nothing to order', async () => {
  const env = await setup(loaded(calm));
  render(MachinesWindow, { context: env.context });
  env.app.interaction.openMachine(LOCAL);
  await waitFor(() => win());
  expect(win().querySelector('[data-grip]')).toBeNull();
  await fireEvent.contextMenu(row('This PC'));
  expect(screen.queryByRole('menu')).toBeNull();
  pointer(row('This PC'), 'pointerdown', 150, 20);
  await moveTo(150, 90);
  expect(ghost()).toBeNull();
});
