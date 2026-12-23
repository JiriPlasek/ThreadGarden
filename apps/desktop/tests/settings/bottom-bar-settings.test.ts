import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BAR_AT_FIRST, BAR_LABELS } from '../../src/lib/bar/items';
import SettingsDialog from '../../src/lib/components/SettingsDialog.svelte';
import BottomBarSettings from '../../src/lib/components/settings/BottomBarSettings.svelte';
import { categoriesFor } from '../../src/lib/settings/categories';
import { setup } from '../layout/harness';

/** Settings → Bottom bar (bottom bar design): the same arrangement as on the bar, applied at once. */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const page = async () => {
  const env = await setup();
  render(BottomBarSettings, { context: env.context });
  return { ...env, bottomBar: env.app.bottomBar };
};
type ListName = 'Left side' | 'Right side' | 'Hidden';
const list = (name: ListName): HTMLElement => screen.getByRole('list', { name });
const row = (item: string): HTMLElement => grip(item).closest('li')!;
const grip = (item: string): HTMLElement => screen.getByRole('button', { name: `Move ${item}` });
const inList = (name: ListName): string[] =>
  within(list(name))
    .queryAllByRole('listitem')
    .map((li) => li.textContent!.trim());
const labels = (ids: readonly (keyof typeof BAR_LABELS)[]) => ids.map((id) => BAR_LABELS[id]);
const click = (name: string, role = 'button') => userEvent.click(screen.getByRole(role, { name }));

/** The three lists side by side, each 200 px wide and 400 high, with rows of 20 px. */
const layOut = (): void => {
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const holder = this.closest<HTMLElement>('[data-bar-list]');
    if (!holder) return real.call(this);
    const x = 200 * ['left', 'right', 'hidden'].indexOf(holder.dataset.barList!);
    if (this === holder) return new DOMRect(x, 0, 200, 400);
    const rows = [...holder.querySelectorAll('[data-bar-row]')];
    return new DOMRect(x, 20 * rows.indexOf(this), 200, 20);
  });
};
const pointer = (target: EventTarget, type: string, x: number, y: number) =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      pointerId: 7,
      pointerType: 'mouse',
    }),
  );
const moveTo = async (x: number, y: number): Promise<void> => {
  pointer(window, 'pointermove', x, y);
  await new Promise((done) => requestAnimationFrame(done));
  await tick();
};

describe('Settings → Bottom bar', () => {
  it('lists every item under Left side, Right side or Hidden', async () => {
    await page();
    expect(inList('Left side')).toEqual(labels(BAR_AT_FIRST.left));
    expect(inList('Right side')).toEqual(labels(BAR_AT_FIRST.right));
    expect(inList('Hidden')).toEqual(labels(BAR_AT_FIRST.hidden));
  });

  it('the eye hides an item and shows it again, and keeps the focus', async () => {
    const { bottomBar } = await page();
    await click('Hide Machines');
    expect(inList('Left side')).toEqual([]);
    expect(inList('Hidden')).toContain('Machines');
    expect(bottomBar.setup.hidden).toContain('machines');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Show Machines' })),
    );
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(inList('Left side')).toEqual(['Machines']));
  });

  it('drags a row within a list and into another, at once', async () => {
    const { bottomBar, server } = await page();
    layOut();
    // Limits, the third on the right, above Updates.
    pointer(row('Limits'), 'pointerdown', 250, 50);
    await moveTo(250, 12);
    expect(inList('Right side')).toEqual(['Updates', 'Limits', 'Processes', 'Stop all work']);
    await moveTo(250, 8);
    expect(inList('Right side')).toEqual(['Limits', 'Updates', 'Processes', 'Stop all work']);
    // Over to the left side, below Machines; the bar shows it while it is dragged.
    await moveTo(90, 300);
    expect(inList('Left side')).toEqual(['Machines', 'Limits']);
    expect(bottomBar.shown.left).toEqual(['machines', 'limits']);
    expect(row('Limits').dataset.dragged).toBeDefined();
    expect(document.querySelector('[data-drag-ghost]')!.textContent?.trim()).toBe('Limits');
    expect(server.calls('uiState.set')).toHaveLength(0);
    pointer(window, 'pointerup', 90, 300);
    await waitFor(() => expect(server.calls('uiState.set')).toHaveLength(1));
    expect(bottomBar.setup.left).toEqual(['machines', 'limits']);
    expect(document.querySelector('[data-drag-ghost]')).toBeNull();
  });

  it('beside the lists a row stays where it was last, and Escape puts it back', async () => {
    const { bottomBar } = await page();
    layOut();
    pointer(row('Limits'), 'pointerdown', 250, 50);
    await moveTo(90, 300);
    await moveTo(900, 300);
    expect(inList('Left side')).toEqual(['Machines', 'Limits']);
    await userEvent.keyboard('{Escape}');
    expect(inList('Left side')).toEqual(['Machines']);
    expect(inList('Right side')).toEqual(labels(BAR_AT_FIRST.right));
    expect(bottomBar.setup).toEqual(BAR_AT_FIRST);
  });

  it('ends a drag when the page goes, and moves only to another place', async () => {
    const { bottomBar } = await page();
    layOut();
    const tries = vi.spyOn(bottomBar, 'try');
    pointer(row('Limits'), 'pointerdown', 250, 50);
    await moveTo(250, 58);
    expect(tries).not.toHaveBeenCalled();
    await moveTo(250, 12);
    await moveTo(252, 14);
    expect(tries).toHaveBeenCalledOnce();
    cleanup();
    expect(bottomBar.shown).toBe(bottomBar.setup);
  });

  it('moves with the arrow keys from the grip and says where it is', async () => {
    const { bottomBar } = await page();
    const said = () => screen.getByRole('status').textContent;
    grip('Machines').focus();
    const press = async (key: string) => {
      await fireEvent.keyDown(document.activeElement!, { key });
      await tick();
      expect(document.activeElement).toBe(grip('Machines'));
    };
    await press('ArrowRight');
    expect(said()).toBe('Machines: Right side, 1 of 5');
    await press('ArrowDown');
    expect(said()).toBe('Machines: Right side, 2 of 5');
    expect(inList('Right side')[1]).toBe('Machines');
    await press('ArrowUp');
    await press('ArrowUp');
    expect(said()).toBe('Machines: Right side, 1 of 5');
    await press('ArrowRight');
    expect(said()).toBe('Machines: Hidden, 1 of 9');
    // Hidden is the last list.
    await press('ArrowRight');
    expect(bottomBar.setup.hidden[0]).toBe('machines');
    await press('ArrowLeft');
    await press('ArrowLeft');
    expect(said()).toBe('Machines: Left side, 1 of 1');
  });

  it('keeps the last figure ticked', async () => {
    const { bottomBar } = await page();
    const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
    await click('CPU', 'checkbox');
    expect(bottomBar.setup.figures).toEqual(['ram', 'disk']);
    expect(box('RAM').disabled).toBe(false);
    await click('RAM', 'checkbox');
    expect(bottomBar.setup.figures).toEqual(['disk']);
    expect(box('Disk').checked).toBe(true);
    expect(box('Disk').disabled).toBe(true);
    await click('CPU', 'checkbox');
    expect(bottomBar.setup.figures).toEqual(['cpu', 'disk']);
    expect(box('Disk').disabled).toBe(false);
  });

  it('switches the look', async () => {
    const { bottomBar } = await page();
    const look = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
    expect(look('Icons and figures').checked).toBe(true);
    await click('Little bars', 'radio');
    expect(bottomBar.setup.look).toBe('bars');
    expect(look('Little bars').checked).toBe(true);
    // As changed elsewhere (Reset).
    bottomBar.setLook('figures');
    await tick();
    expect(look('Icons and figures').checked).toBe(true);
  });

  it('Reset brings back what was there at first', async () => {
    const { bottomBar } = await page();
    const reset = screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement;
    expect(reset.disabled).toBe(true);
    bottomBar.show('git');
    bottomBar.setLook('bars');
    bottomBar.setFigure('disk', false);
    await tick();
    expect(reset.disabled).toBe(false);
    await userEvent.click(reset);
    expect(bottomBar.setup).toEqual(BAR_AT_FIRST);
    expect(inList('Hidden')).toEqual(labels(BAR_AT_FIRST.hidden));
  });

  it('has no unsaved mark, and Cancel undoes nothing', async () => {
    const env = await setup();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
    const tab = within(dialog).getByRole('tab', { name: 'Bottom bar' });
    await userEvent.click(tab);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hide Limits' }));
    expect(within(dialog).queryByText(/unsaved changes/i)).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(env.app.bottomBar.setup.hidden).toContain('limits');
  });

  it("settingsSection 'bottomBar' opens on it with its heading focused", async () => {
    const env = await setup();
    render(SettingsDialog, { context: env.context });
    env.app.interaction.settingsSection = 'bottomBar';
    env.app.interaction.settingsOpen = true;
    const dialog = await screen.findByRole('dialog', { name: /^settings$/i });
    const tab = within(dialog).getByRole('tab', { name: 'Bottom bar' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(document.activeElement?.id).toBe('settings-bottom-bar'));
  });

  it('is not on the phone', () => {
    expect(categoriesFor(false).map((c) => c.id)).toContain('bottomBar');
    expect(categoriesFor(true).map((c) => c.id)).not.toContain('bottomBar');
  });
});
