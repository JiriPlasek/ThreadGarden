import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BottomBar from '../../src/lib/components/bar/BottomBar.svelte';
import { BAR_ITEMS, BAR_LABELS, type BarItemId } from '../../src/lib/bar/items';
import { setup } from '../layout/harness';
import { bar, chips, load, onBar, reports, sides } from './helpers';

/** Arranging the bottom bar by its right-click menu (bottom bar design). */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const shown = async () => {
  const env = await setup(reports(load(48, 12, 61)));
  render(BottomBar, { context: env.context });
  await waitFor(() => expect(sides()).toEqual(['machines', '|', 'stopAll']));
  return env;
};
const item = (id: BarItemId): HTMLElement =>
  bar().querySelector<HTMLElement>(`[data-bar-item="${id}"]`)!;
const space = (): HTMLElement => bar().querySelector<HTMLElement>('[data-bar-space]')!;
const menuOn = async (el: Element): Promise<HTMLElement> => {
  await fireEvent.contextMenu(el);
  return screen.findByRole('menu', { name: 'The bottom bar' });
};
const names = (menu: HTMLElement, role: string): string[] =>
  within(menu)
    .queryAllByRole(role)
    .map((m) => m.textContent!.trim());
const ticked = (menu: HTMLElement): string[] =>
  within(menu)
    .getAllByRole('menuitemcheckbox', { checked: true })
    .map((m) => m.textContent!.trim());
const choose = (menu: HTMLElement, name: string, role = 'menuitem') =>
  userEvent.setup({ pointerEventsCheck: 0 }).click(within(menu).getByRole(role, { name }));
const gone = () => waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

describe('the right-click menu', () => {
  it('offers Hide, the other side and every item with a tick', async () => {
    await shown();
    const menu = await menuOn(chips()[0]!);
    expect(names(menu, 'menuitem')).toEqual([
      'Hide Machines',
      'Move to the right side',
      'Customize the bar…',
    ]);
    expect(names(menu, 'menuitemcheckbox')).toEqual(BAR_ITEMS.map((id) => BAR_LABELS[id]));
    expect(ticked(menu)).toEqual(['Machines', 'Updates', 'Processes', 'Limits', 'Stop all work']);
  });

  it('on the free space leaves out the first two', async () => {
    await shown();
    const menu = await menuOn(space());
    expect(names(menu, 'menuitem')).toEqual(['Customize the bar…']);
    expect(names(menu, 'menuitemcheckbox')).toHaveLength(BAR_ITEMS.length);
  });

  it('says what the item under the pointer can do, each time anew', async () => {
    await shown();
    expect(names(await menuOn(chips()[0]!), 'menuitem')[0]).toBe('Hide Machines');
    await userEvent.keyboard('{Escape}');
    await gone();
    const menu = await menuOn(item('stopAll').firstElementChild!);
    expect(names(menu, 'menuitem')).toEqual([
      'Hide Stop all work',
      'Move to the left side',
      'Customize the bar…',
    ]);
  });

  it('hides, moves and shows again at the end of its side', async () => {
    const env = await shown();
    const { bottomBar } = env.app;
    await choose(await menuOn(chips()[0]!), 'Hide Machines');
    await waitFor(() => expect(onBar()).toEqual(['stopAll']));
    expect(bottomBar.setup.hidden).toContain('machines');
    await gone();

    // To the other side, next to where it was: across the free space.
    await choose(await menuOn(item('stopAll').firstElementChild!), 'Move to the left side');
    expect(sides()).toEqual(['stopAll', '|']);
    await gone();

    await choose(await menuOn(space()), 'Machines', 'menuitemcheckbox');
    await waitFor(() => expect(sides()).toEqual(['stopAll', 'machines', '|']));
    // The menu stays for the next one, with its ticks as things are now.
    const menu = screen.getByRole('menu');
    expect(ticked(menu)).toContain('Machines');
    await choose(menu, 'Agent counts', 'menuitemcheckbox');
    await choose(menu, 'Machines', 'menuitemcheckbox');
    await waitFor(() => expect(sides()).toEqual(['stopAll', 'agentCounts', '|']));
    expect(ticked(menu)).not.toContain('Machines');
  });

  it('puts one moved to the right side before what is there', async () => {
    const env = await shown();
    await choose(await menuOn(chips()[0]!), 'Move to the right side');
    expect(sides()).toEqual(['|', 'machines', 'stopAll']);
    expect(env.app.bottomBar.setup.right[0]).toBe('machines');
  });

  it('no longer offers to hide an item its own tick has hidden', async () => {
    await shown();
    const menu = await menuOn(chips()[0]!);
    await choose(menu, 'Machines', 'menuitemcheckbox');
    await waitFor(() => expect(names(menu, 'menuitem')).toEqual(['Customize the bar…']));
  });

  it('opens for the item with the focus from the keyboard', async () => {
    await shown();
    chips()[0]!.focus();
    // The menu key makes the browser ask for the menu of what has the focus.
    const menu = await menuOn(document.activeElement!);
    expect(names(menu, 'menuitem')[0]).toBe('Hide Machines');
  });

  it('Customize the bar… opens its page in Settings', async () => {
    const env = await shown();
    await choose(await menuOn(space()), 'Customize the bar…');
    expect(env.app.interaction.settingsSection).toBe('bottomBar');
    expect(env.app.interaction.settingsOpen).toBe(true);
  });
});
