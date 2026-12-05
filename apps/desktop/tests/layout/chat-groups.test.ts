import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { flushSync } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ChatPane from '../../src/lib/components/layout/ChatPane.svelte';
import { here, setup } from './harness';

/** Whole chats in editor groups, from the top tab rows (editor groups spec §1). */

const rows = (): HTMLElement[] => screen.getAllByRole('tablist');
const tabIn = (row: HTMLElement, id: string): HTMLElement =>
  row.querySelector<HTMLElement>(`[data-chat-key="${here(id)}"]`)!;
const keysIn = (row: HTMLElement): string[] =>
  [...row.querySelectorAll<HTMLElement>('[data-chat-key]')].map((t) => t.dataset.chatKey!);

/** Chats s1..s3 open (s3 in front), the pane on screen. */
const open = async () => {
  document.body.removeAttribute('style');
  const env = await setup();
  ['s1', 's2', 's3'].forEach(env.app.tabs.openTab);
  render(ChatPane, { context: env.context });
  await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(3));
  return env;
};

const menuOn = async (tab: HTMLElement) => {
  await fireEvent.contextMenu(tab);
  return screen.findByRole('menu');
};

/** Moves `tab` to group `n` from its menu (the submenu opens on ArrowRight). */
const moveToGroup = async (tab: HTMLElement, n: number) => {
  const menu = await menuOn(tab);
  await waitFor(() => expect(document.activeElement?.closest('[role=menu]')).not.toBeNull());
  const sub = within(menu).getByRole('menuitem', { name: 'Move to group' });
  await waitFor(() => {
    sub.focus();
    expect(document.activeElement).toBe(sub);
  });
  await userEvent.keyboard('{ArrowRight}');
  // The submenu takes the focus on its first group; Down goes to the next.
  const item = await waitFor(() => {
    const found = screen
      .queryAllByRole('menuitem', { hidden: true })
      .find((m) => m.textContent?.trim() === `Group ${n}`);
    expect(document.activeElement?.closest('[role=menu]')).toBe(found?.closest('[role=menu]'));
    return found!;
  });
  while (document.activeElement !== item) await userEvent.keyboard('{ArrowDown}');
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
};

afterEach(() => {
  vi.useRealTimers();
});

describe('chats in groups', () => {
  it('Split right from a tab’s menu: two groups, each its own tab row and chat', async () => {
    const { app } = await open();
    // No more Side by side or Unsplit.
    expect(screen.queryByRole('button', { name: /side by side|unsplit/i })).toBeNull();
    const menu = await menuOn(tabIn(rows()[0]!, 's2'));
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Split right' }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    const [left, right] = rows() as [HTMLElement, HTMLElement];
    expect(left.getAttribute('aria-label')).toBe('Open chats, group 1');
    expect(keysIn(left)).toEqual([here('s1'), here('s3')]);
    expect(keysIn(right)).toEqual([here('s2')]);
    // Both chats are on screen; the one split off has the focus.
    expect(app.tabs.shown).toEqual([here('s3'), here('s2')]);
    expect(app.tabs.active).toBe(here('s2'));
    const panels = screen.getAllByRole('tabpanel', { hidden: true });
    expect(panels.map((p) => p.getAttribute('aria-labelledby'))).toEqual([
      `tab-${here('s3')}`,
      `tab-${here('s2')}`,
    ]);
    expect(panels.map((p) => p.dataset.focused)).toEqual([undefined, 'true']);
    expect(screen.getAllByRole('separator', { name: 'Resize chats' })).toHaveLength(1);
    // A tab shown in a group that isn't focused reads as shown, not selected.
    expect(tabIn(left, 's3').dataset.shown).toBe('true');
    expect(tabIn(left, 's3').getAttribute('aria-selected')).toBe('true');
  });

  it('Move to group moves a tab; a group left empty goes', async () => {
    const { app } = await open();
    app.tabs.splitTab(here('s2'), 'right');
    await waitFor(() => expect(rows()).toHaveLength(2));
    await moveToGroup(tabIn(rows()[0]!, 's1'), 2);
    expect(keysIn(rows()[1]!)).toEqual([here('s2'), here('s1')]);
    await moveToGroup(tabIn(rows()[0]!, 's3'), 2);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(keysIn(rows()[0]!)).toEqual([here('s2'), here('s1'), here('s3')]);
    expect(screen.queryByRole('separator', { name: 'Resize chats' })).toBeNull();
  });

  it('working in a group focuses it; shortcuts act on its chat once', async () => {
    const { app } = await open();
    app.tabs.splitTab(here('s2'), 'right');
    await waitFor(() => expect(screen.getAllByRole('tabpanel', { hidden: true })).toHaveLength(2));
    const left = screen.getAllByRole('tabpanel')[0]!;
    await userEvent.click(await within(left).findByRole('textbox'));
    expect(app.tabs.active).toBe(here('s3'));
    await waitFor(() => expect(left.dataset.focused).toBe('true'));

    await fireEvent.keyDown(window, { key: 'F2' });
    const dialogs = await screen.findAllByRole('dialog');
    expect(dialogs).toHaveLength(1);
    expect(within(dialogs[0]!).getByRole<HTMLInputElement>('textbox').value).toBe('Chat s3');
  });

  it('New chat in a group’s row starts it in that group', async () => {
    const { app } = await open();
    app.tabs.splitTab(here('s2'), 'right');
    await waitFor(() => expect(rows()).toHaveLength(2));
    const left = rows()[0]!.closest<HTMLElement>('[data-layout-group]')!;
    await userEvent.click(within(left).getByRole('button', { name: 'New chat' }));
    expect(app.tabs.layout.focused).toBe(left.dataset.layoutGroup);
    // The new chat's tab (once it starts) opens in the focused group.
    app.tabs.openTab('s4');
    await waitFor(() => expect(keysIn(rows()[0]!)).toHaveLength(3));
    expect(keysIn(rows()[1]!)).toEqual([here('s2')]);
  });

  it('a closed chat’s group goes when it was its last tab', async () => {
    const { app } = await open();
    app.tabs.splitTab(here('s2'), 'right');
    await waitFor(() => expect(rows()).toHaveLength(2));
    app.tabs.close(here('s2'));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(app.tabs.active).toBe(here('s3'));
  });

  it('too small for every group: the focused chat alone, with a note', async () => {
    const real = globalThis.ResizeObserver;
    class Narrow {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(el: Element): void {
        this.cb(
          [{ target: el, contentRect: new DOMRect(0, 0, 500, 500) } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = window.ResizeObserver = Narrow as unknown as typeof ResizeObserver;
    try {
      const { app } = await open();
      app.tabs.splitTab(here('s2'), 'right');
      await waitFor(() => expect(app.tabs.layout.fits).toBe(false));
      expect(app.tabs.shown).toEqual([here('s2')]);
      expect(screen.getByText(/not enough room for every group/i)).toBeTruthy();
      // The other group is kept, hidden.
      expect(screen.getAllByRole('tabpanel', { hidden: true })).toHaveLength(2);
    } finally {
      globalThis.ResizeObserver = window.ResizeObserver = real;
    }
  });
});

describe('dragging a chat tab', () => {
  const rect = (left: number, top: number, width: number, height: number): DOMRect =>
    ({
      left,
      top,
      width,
      height,
      x: left,
      y: top,
      right: left + width,
      bottom: top + height,
      toJSON: () => ({}),
    }) as DOMRect;

  const pointer = (target: EventTarget, type: string, x: number, y: number) =>
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        pointerId: 3,
        pointerType: 'mouse',
      }),
    );

  it('to a group’s right edge: a preview of its right half, then a new group there', async () => {
    const { app } = await open();
    // The one group fills 1000 × 600; its tab row is the top 36 px.
    const group = document.querySelector<HTMLElement>('[data-layout-group]')!;
    group.getBoundingClientRect = () => rect(0, 0, 1000, 600);
    group.querySelector<HTMLElement>('[data-group-tabrow]')!.getBoundingClientRect = () =>
      rect(0, 0, 1000, 36);
    const tab = tabIn(rows()[0]!, 's1');
    await waitFor(() => expect(tab.textContent).toContain('Chat s1'));
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    pointer(tab, 'pointerdown', 40, 18);
    pointer(tab, 'pointermove', 60, 40);
    pointer(tab, 'pointermove', 950, 300);
    vi.advanceTimersByTime(20);
    flushSync();
    expect(document.documentElement.dataset.tabDragging).toBe('');
    expect(document.querySelector('[data-drag-ghost]')?.textContent).toContain('Chat s1');
    expect(document.querySelector<HTMLElement>('[data-drop-preview]')?.dataset.dropPreview).toBe(
      'right',
    );
    pointer(window, 'pointerup', 950, 300);
    flushSync();
    vi.useRealTimers();
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(keysIn(rows()[1]!)).toEqual([here('s1')]);
    expect(app.tabs.active).toBe(here('s1'));
    expect(document.querySelector('[data-drop-preview]')).toBeNull();
    expect(document.documentElement.dataset.tabDragging).toBeUndefined();
  });

  it('a tab closed while it is dragged ends the drag at once, ghost and all', async () => {
    const { app } = await open();
    const group = document.querySelector<HTMLElement>('[data-layout-group]')!;
    group.getBoundingClientRect = () => rect(0, 0, 1000, 600);
    const tab = tabIn(rows()[0]!, 's1');
    await waitFor(() => expect(tab.textContent).toContain('Chat s1'));
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    pointer(tab, 'pointerdown', 40, 18);
    pointer(tab, 'pointermove', 60, 40);
    vi.advanceTimersByTime(20);
    flushSync();
    expect(document.querySelector('[data-drag-ghost]')).not.toBeNull();
    // Ctrl+W meanwhile (or the chat removed): no pointer move follows.
    app.tabs.close(here('s1'));
    flushSync();
    vi.useRealTimers();
    await waitFor(() => expect(document.querySelector('[data-drag-ghost]')).toBeNull());
    expect(document.documentElement.dataset.tabDragging).toBeUndefined();
  });
});

describe('groups in reading order', () => {
  it('after a split to the left, the numbers and the reading flow follow the screen', async () => {
    const { app } = await open();
    app.tabs.splitTab(here('s2'), 'left');
    await waitFor(() => expect(rows()).toHaveLength(2));
    // The page keeps the first group first (nothing made again); it is group 2 on screen.
    const [old, added] = rows() as [HTMLElement, HTMLElement];
    expect(keysIn(added)).toEqual([here('s2')]);
    expect(old.getAttribute('aria-label')).toBe('Open chats, group 2');
    expect(added.getAttribute('aria-label')).toBe('Open chats, group 1');
    const placed = (row: HTMLElement) => row.closest('[data-layout-group]')!.parentElement!;
    expect(placed(added).getAttribute('aria-flowto')).toBe(placed(old).id);
    expect(placed(old).hasAttribute('aria-flowto')).toBe(false);
    // Ctrl+1 is the inner level's; the top level's first group is the one on the left.
    expect(app.tabs.layout.groups[0]!.tabs.map((t) => t.id)).toEqual([here('s2')]);
  });
});
