import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import ChatPane from '../../src/lib/components/layout/ChatPane.svelte';
import TabsBar from '../../src/lib/components/layout/TabsBar.svelte';
import { here, setup } from './harness';

/** Whole chats side by side from the top tab row (files-in-chat spec). */

const tabOf = (id: string): HTMLElement =>
  screen.getByRole('tablist').querySelector<HTMLElement>(`[data-chat-key="${here(id)}"]`)!;

const ctrlClick = (el: HTMLElement) => fireEvent.click(el, { ctrlKey: true });

describe('side by side in the tab row', () => {
  it('Ctrl+click picks tabs; Side by side shows them; Unsplit goes back to one', async () => {
    const { app, context } = await setup();
    ['s1', 's2', 's3'].forEach(app.tabs.openTab);
    app.tabs.activate('s1');
    render(TabsBar, { context });
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(3));
    expect(screen.queryByRole('button', { name: 'Side by side' })).toBeNull();

    await ctrlClick(tabOf('s3'));
    // The click picked a tab: it did not switch to it.
    expect(app.tabs.active).toBe(here('s1'));
    expect(tabOf('s1').dataset.picked).toBe('true');
    expect(tabOf('s3').dataset.picked).toBe('true');
    expect(tabOf('s2').dataset.picked).toBeUndefined();

    await userEvent.click(screen.getByRole('button', { name: 'Side by side' }));
    expect(app.tabs.split?.keys).toEqual([here('s1'), here('s3')]);
    expect(tabOf('s1').dataset.picked).toBeUndefined();
    // Both tabs read as on screen; the focused one is the selected tab.
    expect(tabOf('s1').dataset.shown).toBe('true');
    expect(tabOf('s3').dataset.shown).toBe('true');
    expect(tabOf('s2').dataset.shown).toBeUndefined();
    expect(tabOf('s1').getAttribute('aria-selected')).toBe('true');
    expect(tabOf('s3').getAttribute('aria-selected')).toBe('false');

    await userEvent.click(screen.getByRole('button', { name: 'Unsplit' }));
    expect(app.tabs.split).toBeNull();
    expect(app.tabs.active).toBe(here('s1'));
    expect(screen.queryByRole('button', { name: 'Unsplit' })).toBeNull();
  });

  it('Side by side is offered for two or three chats only; Esc drops the selection', async () => {
    const { app, context } = await setup();
    ['s1', 's2', 's3', 's4'].forEach(app.tabs.openTab);
    render(TabsBar, { context });
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(4));
    for (const id of ['s1', 's2', 's3']) await ctrlClick(tabOf(id));
    const button = screen.getByRole('button', { name: 'Side by side' });
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.title).toMatch(/up to 3/i);
    await ctrlClick(tabOf('s3'));
    expect(screen.getByRole('button', { name: 'Side by side' }).hasAttribute('disabled')).toBe(
      false,
    );
    await fireEvent.keyDown(window, { key: 'Escape' });
    expect(app.tabs.selection).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Side by side' })).toBeNull();
  });

  it('a plain click on a tab outside the split puts it in the focused pane', async () => {
    const { app, context } = await setup();
    ['s1', 's2', 's3'].forEach(app.tabs.openTab);
    app.tabs.sideBySide([here('s1'), here('s2')]);
    app.tabs.activate('s2');
    render(TabsBar, { context });
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(3));
    await userEvent.click(tabOf('s3'));
    expect(app.tabs.split?.keys).toEqual([here('s1'), here('s3')]);
    expect(app.tabs.active).toBe(here('s3'));
  });

  it("a tab's right-click menu offers Side by side with the chat on screen, and Unsplit in a split", async () => {
    document.body.removeAttribute('style');
    const { app, context } = await setup();
    ['s1', 's2', 's3'].forEach(app.tabs.openTab);
    app.tabs.activate('s1');
    render(TabsBar, { context });
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(3));

    await fireEvent.contextMenu(tabOf('s2'));
    let menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Side by side' }));
    expect(app.tabs.split?.keys).toEqual([here('s1'), here('s2')]);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    // Another chat joins: three side by side.
    await fireEvent.contextMenu(tabOf('s3'));
    menu = await screen.findByRole('menu');
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Side by side' }));
    expect(app.tabs.split?.keys).toEqual([here('s1'), here('s2'), here('s3')]);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    await fireEvent.contextMenu(tabOf('s2'));
    menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: 'Side by side' })).toBeNull();
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Unsplit' }));
    expect(app.tabs.split).toBeNull();
  });

  it('the Analytics tab cannot be picked', async () => {
    const { app, context } = await setup();
    ['s1', 's2'].forEach(app.tabs.openTab);
    app.tabs.showAnalytics();
    app.tabs.activate('s1');
    render(TabsBar, { context });
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(3));
    await ctrlClick(screen.getByRole('tab', { name: 'Analytics' }));
    expect(app.tabs.selection).toEqual([]);
    expect(app.tabs.analyticsShown).toBe(true);
  });
});

describe('chats side by side in the main pane', () => {
  const split = async () => {
    const env = await setup();
    ['s1', 's2', 's3'].forEach(env.app.tabs.openTab);
    env.app.tabs.sideBySide([here('s1'), here('s2')]);
    env.app.tabs.activate('s1');
    render(ChatPane, { context: env.context });
    const panels = await waitFor(() => {
      // Hidden ones too: a pane can be kept but hidden (too narrow).
      const found = screen.getAllByRole('tabpanel', { hidden: true });
      expect(found).toHaveLength(2);
      for (const p of found) expect(within(p).getByRole('textbox', { hidden: true })).toBeTruthy();
      return found;
    });
    return { ...env, panels };
  };

  it('each pane is a whole chat with its own composer; both chats are opened', async () => {
    const { server, panels } = await split();
    expect(panels.map((p) => p.getAttribute('aria-labelledby'))).toEqual([
      `tab-${here('s1')}`,
      `tab-${here('s2')}`,
    ]);
    // (s3 was opened too: it was the active tab before the split.)
    expect(
      server.calls('chat.open').map((c) => (c.params as { sessionId: string }).sessionId),
    ).toEqual(expect.arrayContaining(['s1', 's2']));
    // The focused pane is marked; one divider sits between them.
    expect(panels.map((p) => p.dataset.focused)).toEqual(['true', undefined]);
    expect(screen.getAllByRole('separator', { name: 'Resize chats' })).toHaveLength(1);
  });

  it('working in a pane focuses it', async () => {
    const { app, panels } = await split();
    const composer = within(panels[1]!).getByRole('textbox');
    await userEvent.click(composer);
    expect(app.tabs.active).toBe(here('s2'));
    expect(app.tabs.split?.focused).toBe(here('s2'));
    await waitFor(() => expect(panels[1]!.dataset.focused).toBe('true'));
    expect(panels[0]!.dataset.focused).toBeUndefined();
  });

  it('shortcuts that act on the chat act on the focused pane once', async () => {
    const { app } = await split();
    const before = app.settings.activityOpen;
    await fireEvent.keyDown(window, { key: '.', code: 'Period', ctrlKey: true });
    expect(app.settings.activityOpen).toBe(!before);

    await fireEvent.keyDown(window, { key: 'F2' });
    const dialogs = await screen.findAllByRole('dialog');
    expect(dialogs).toHaveLength(1);
    expect(within(dialogs[0]!).getByRole<HTMLInputElement>('textbox').value).toBe('Chat s1');
  });

  it('too narrow for both: the focused chat alone is on screen, the other kept', async () => {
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
      const { app } = await split();
      await waitFor(() => expect(app.tabs.splitFits).toBe(false));
      expect(app.tabs.shown).toEqual([here('s1')]);
      expect(app.tabs.split?.keys).toEqual([here('s1'), here('s2')]);
      expect(screen.getByText(/too narrow for side by side/i)).toBeTruthy();
    } finally {
      globalThis.ResizeObserver = window.ResizeObserver = real;
    }
  });

  it('a pane whose chat closes goes; the other chat is shown alone', async () => {
    const { app } = await split();
    app.tabs.close('s1');
    await waitFor(() => expect(screen.getAllByRole('tabpanel')).toHaveLength(1));
    expect(screen.queryByRole('separator', { name: 'Resize chats' })).toBeNull();
    expect(app.tabs.active).toBe(here('s2'));
  });
});
