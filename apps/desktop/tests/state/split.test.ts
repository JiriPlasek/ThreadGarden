import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceClient } from '../../src/lib/service/client';
import { TabsState } from '../../src/lib/state/tabs.svelte';
import { FakeServer } from '../service/fake-ws';

/** Whole chats side by side in the top tab row (files-in-chat spec, "Side by side for the chat tabs"). */

let server: FakeServer;
let client: ServiceClient;
const store = new Map<string, unknown>();
const flushAsync = () => vi.advanceTimersByTimeAsync(0);
/** Without a known local machine id, a bare session id is This PC's ('local'). */
const k = (sessionId: string): string => `local/${sessionId}`;

beforeEach(async () => {
  vi.useFakeTimers();
  server = new FakeServer();
  client = new ServiceClient({ WebSocketImpl: server.Impl });
  const p = client.connect('ws://x:1', 't');
  await flushAsync();
  await p;
  store.clear();
  server.handlers['uiState.get'] = (p) => ({
    value: store.get((p as { key: string }).key) ?? null,
  });
  server.handlers['uiState.set'] = (p) => {
    const { key, value } = p as { key: string; value: unknown };
    store.set(key, value);
    return {};
  };
});
afterEach(() => {
  client.close();
  vi.useRealTimers();
});

const tabsWith = (...ids: string[]): TabsState => {
  const t = new TabsState();
  t.init(client);
  ids.forEach(t.openTab);
  return t;
};

describe('selection', () => {
  it('Ctrl+click starts from the active chat and toggles tabs in and out', () => {
    const t = tabsWith('a', 'b', 'c');
    t.activate('a');
    t.toggleSelect('b');
    expect(t.selection).toEqual([k('a'), k('b')]);
    t.toggleSelect('c');
    expect(t.selection).toEqual([k('a'), k('b'), k('c')]);
    t.toggleSelect('a');
    expect(t.selection).toEqual([k('b'), k('c')]);
    // The active tab is the start of a selection: a Ctrl+click on it alone keeps it.
    t.clearSelection();
    t.toggleSelect('a');
    expect(t.selection).toEqual([k('a')]);
  });

  it('a plain switch clears the selection; a closed tab leaves it', () => {
    const t = tabsWith('a', 'b', 'c');
    t.toggleSelect('a');
    expect(t.selection).toEqual([k('c'), k('a')]);
    t.close('a');
    expect(t.selection).toEqual([k('c')]);
    t.toggleSelect('b');
    t.activate('b');
    expect(t.selection).toEqual([]);
  });

  it('the Analytics view is never in a selection', () => {
    const t = tabsWith('a', 'b');
    t.showAnalytics();
    t.toggleSelect('a');
    expect(t.selection).toEqual([k('a')]);
  });
});

describe('side by side', () => {
  it('shows two or three selected chats in tab order, equal, the active one focused', async () => {
    const t = tabsWith('a', 'b', 'c', 'd');
    t.activate('c');
    t.toggleSelect('a');
    expect(t.canSideBySide).toBe(true);
    t.sideBySide();
    expect(t.split).toEqual({ keys: [k('a'), k('c')], sizes: [0.5, 0.5], focused: k('c') });
    expect(t.active).toBe(k('c'));
    expect(t.selection).toEqual([]);
    expect(t.shown).toEqual([k('a'), k('c')]);
    await flushAsync();
    expect(store.get('tabs')).toEqual({
      open: [k('a'), k('b'), k('c'), k('d')],
      active: k('c'),
      split: { keys: [k('a'), k('c')], sizes: [0.5, 0.5], focused: k('c') },
    });
  });

  it('needs two or three chats', () => {
    const t = tabsWith('a', 'b', 'c', 'd');
    t.toggleSelect('d');
    expect(t.canSideBySide).toBe(false);
    t.sideBySide();
    expect(t.split).toBeNull();
    t.toggleSelect('a');
    t.toggleSelect('b');
    t.toggleSelect('c');
    expect(t.selection).toHaveLength(4);
    expect(t.canSideBySide).toBe(false);
    t.sideBySide();
    expect(t.split).toBeNull();
    t.toggleSelect('a');
    t.sideBySide();
    expect(t.split?.keys).toEqual([k('b'), k('c'), k('d')]);
    expect(t.split?.sizes.reduce((s, x) => s + x, 0)).toBeCloseTo(1);
  });

  it('a tab in the split takes the focus; one outside replaces the focused pane', () => {
    const t = tabsWith('a', 'b', 'c');
    t.sideBySide([k('a'), k('b')]);
    t.setSplitSizes([0.3, 0.7]);
    t.activate('a');
    expect(t.split).toEqual({ keys: [k('a'), k('b')], sizes: [0.3, 0.7], focused: k('a') });
    expect(t.active).toBe(k('a'));
    t.activate('c');
    // c takes a's pane (and its width); the panes keep to the tab order.
    expect(t.split).toEqual({ keys: [k('b'), k('c')], sizes: [0.7, 0.3], focused: k('c') });
    expect(t.active).toBe(k('c'));
    expect(t.open).toEqual([k('a'), k('b'), k('c')]);
    // Opening a chat (from the list) goes to the focused pane too.
    t.openTab('n');
    expect(t.split?.keys).toEqual([k('b'), k('n')]);
    expect(t.active).toBe(k('n'));
  });

  it('reordering the tabs reorders the panes, each keeping its width', async () => {
    const t = tabsWith('a', 'b', 'c', 'd');
    t.sideBySide([k('a'), k('c')]);
    t.setSplitSizes([0.3, 0.7]);
    // A drag passing places: live, saved on the drop.
    t.moveBefore(k('c'), k('a'));
    expect(t.split?.keys).toEqual([k('c'), k('a')]);
    expect(t.split?.sizes).toEqual([0.7, 0.3]);
    t.saveOrder();
    await flushAsync();
    expect((store.get('tabs') as { split: unknown }).split).toMatchObject({
      keys: [k('c'), k('a')],
      sizes: [0.7, 0.3],
    });
    // Ctrl+Shift+Left/Right too.
    t.move(k('a'), 0);
    expect(t.split?.keys).toEqual([k('a'), k('c')]);
    expect(t.split?.sizes).toEqual([0.3, 0.7]);
  });

  it('too narrow for the split: only the focused chat is on screen', () => {
    const t = tabsWith('a', 'b', 'c');
    t.sideBySide([k('a'), k('b')]);
    t.activate('a');
    const changes = vi.fn();
    t.subscribe(changes);
    t.setSplitFits(false);
    expect(t.shown).toEqual([k('a')]);
    expect(t.isShown(k('b'))).toBe(false);
    expect(changes).toHaveBeenCalledTimes(1);
    t.setSplitFits(false);
    expect(changes).toHaveBeenCalledTimes(1);
    t.setSplitFits(true);
    expect(t.shown).toEqual([k('a'), k('b')]);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('closing a chat in the split removes its pane; its space goes to a neighbour', () => {
    const t = tabsWith('a', 'b', 'c', 'd');
    t.sideBySide([k('a'), k('b'), k('c')]);
    t.setSplitSizes([0.2, 0.3, 0.5]);
    t.activate('b');
    t.close('b');
    expect(t.split).toEqual({ keys: [k('a'), k('c')], sizes: [0.5, 0.5], focused: k('a') });
    expect(t.active).toBe(k('a'));
    // A tab outside the split closes as before.
    t.close('d');
    expect(t.split?.keys).toEqual([k('a'), k('c')]);
    // One chat left: no split, that chat is shown.
    t.close('a');
    expect(t.split).toBeNull();
    expect(t.active).toBe(k('c'));
  });

  it('closing an unfocused pane keeps the focus where it is', () => {
    const t = tabsWith('a', 'b', 'c');
    t.sideBySide([k('a'), k('b'), k('c')]);
    t.activate('c');
    t.close('a');
    expect(t.split).toEqual({
      keys: [k('b'), k('c')],
      sizes: [expect.closeTo(2 / 3), expect.closeTo(1 / 3)],
      focused: k('c'),
    });
    expect(t.active).toBe(k('c'));
  });

  it('unsplit shows the focused chat alone', async () => {
    const t = tabsWith('a', 'b');
    t.sideBySide([k('a'), k('b')]);
    t.activate('a');
    t.unsplit();
    expect(t.split).toBeNull();
    expect(t.active).toBe(k('a'));
    expect(t.shown).toEqual([k('a')]);
    await flushAsync();
    expect(store.get('tabs')).toEqual({ open: [k('a'), k('b')], active: k('a') });
  });

  it('close others, close all and close chats end the split', () => {
    const t = tabsWith('a', 'b', 'c');
    t.sideBySide([k('a'), k('b')]);
    t.closeOthers('c');
    expect(t.split).toBeNull();
    const u = tabsWith('a', 'b');
    u.sideBySide([k('a'), k('b')]);
    u.closeAll();
    expect(u.split).toBeNull();
    const v = tabsWith('a', 'b');
    v.sideBySide([k('a'), k('b')]);
    v.showAnalytics();
    v.closeChats();
    expect(v.split).toBeNull();
  });

  it('close to the right keeps the panes that stay', () => {
    const t = tabsWith('a', 'b', 'c', 'd');
    t.sideBySide([k('a'), k('b'), k('d')]);
    t.activate('d');
    t.closeToRight('c');
    // The focused pane went: its neighbour takes its space and the focus.
    expect(t.split).toEqual({
      keys: [k('a'), k('b')],
      sizes: [expect.closeTo(1 / 3), expect.closeTo(2 / 3)],
      focused: k('b'),
    });
    expect(t.active).toBe(k('b'));
    t.closeToRight('a');
    expect(t.split).toBeNull();
    expect(t.active).toBe(k('a'));
  });

  it('Analytics covers the split and the split comes back after; it cannot join', () => {
    const t = tabsWith('a', 'b', 'c');
    t.sideBySide([k('a'), k('b')]);
    t.activate('b');
    t.showAnalytics();
    expect(t.split?.keys).toEqual([k('a'), k('b')]);
    expect(t.shown).toEqual([]);
    expect(t.sideBySideWith(k('c'))).toEqual([k('a'), k('b'), k('c')]);
    t.closeAnalytics();
    expect(t.active).toBe(k('b'));
    expect(t.shown).toEqual([k('a'), k('b')]);
    // Behind the Analytics view, a split tab clicked brings the split back.
    t.showAnalytics();
    t.activate('a');
    expect(t.analyticsShown).toBe(false);
    expect(t.split?.focused).toBe(k('a'));
  });

  it('the right-click set: the selection, else the chats on screen and this one', () => {
    const t = tabsWith('a', 'b', 'c', 'd');
    t.activate('a');
    expect(t.sideBySideWith(k('c'))).toEqual([k('a'), k('c')]);
    t.toggleSelect('b');
    expect(t.sideBySideWith(k('b'))).toEqual([k('a'), k('b')]);
    // A tab outside the selection: the selection is not what was meant.
    expect(t.sideBySideWith(k('d'))).toEqual([k('a'), k('d')]);
    t.clearSelection();
    t.sideBySide([k('a'), k('b')]);
    expect(t.sideBySideWith(k('c'))).toEqual([k('a'), k('b'), k('c')]);
    t.sideBySide(t.sideBySideWith(k('c')));
    expect(t.split?.keys).toEqual([k('a'), k('b'), k('c')]);
    expect(t.sideBySideWith(k('d'))).toHaveLength(4);
  });

  it('retarget follows a chat that moved to another machine', () => {
    const t = new TabsState();
    t.init(client);
    t.openTab({ machineId: 'pc', sessionId: 's1' });
    t.openTab({ machineId: 'pc', sessionId: 's2' });
    t.sideBySide(['pc/s1', 'pc/s2']);
    t.activate('pc/s1');
    t.retarget({ machineId: 'pc', sessionId: 's1' }, { machineId: 'ubuntu', sessionId: 's1' });
    expect(t.split).toMatchObject({ keys: ['ubuntu/s1', 'pc/s2'], focused: 'ubuntu/s1' });
    expect(t.active).toBe('ubuntu/s1');
  });

  it('a removed machine takes its panes with it', () => {
    const t = new TabsState();
    t.init(client);
    t.openTab({ machineId: 'pc', sessionId: 's1' });
    t.openTab({ machineId: 'ubuntu', sessionId: 's2' });
    t.sideBySide(['pc/s1', 'ubuntu/s2']);
    t.closeMachine('ubuntu');
    expect(t.split).toBeNull();
    expect(t.active).toBe('pc/s1');
  });

  it('sizes are kept as fractions that sum to 1', () => {
    const t = tabsWith('a', 'b', 'c');
    t.sideBySide([k('a'), k('b'), k('c')]);
    t.setSplitSizes([2, 1, 1]);
    expect(t.split?.sizes).toEqual([0.5, 0.25, 0.25]);
    t.setSplitSizes([1, 1]);
    expect(t.split?.sizes).toEqual([0.5, 0.25, 0.25]);
    t.setSplitSizes([1, Number.NaN, 1]);
    expect(t.split?.sizes).toEqual([0.5, 0.25, 0.25]);
  });
});

describe('persistence', () => {
  it('the split is saved with the tabs and restored', async () => {
    const a = tabsWith('a', 'b', 'c');
    a.sideBySide([k('a'), k('c')]);
    a.setSplitSizes([0.4, 0.6]);
    a.activate('a');
    await flushAsync();

    const b = new TabsState();
    b.init(client);
    await b.restore();
    expect(b.split).toEqual({ keys: [k('a'), k('c')], sizes: [0.4, 0.6], focused: k('a') });
    expect(b.active).toBe(k('a'));
  });

  it('chats gone from the tabs leave the split cleanly', async () => {
    store.set('tabs', {
      open: ['a', 'b'],
      active: 'b',
      split: { keys: ['a', 'gone', 'b'], sizes: [0.2, 0.5, 0.3], focused: 'gone' },
    });
    const t = new TabsState();
    t.init(client);
    await t.restore();
    expect(t.split).toEqual({ keys: [k('a'), k('b')], sizes: [0.4, 0.6], focused: k('b') });
    expect(t.active).toBe(k('b'));
  });

  it('a split of one chat, or a malformed one, is dropped', async () => {
    for (const split of [
      { keys: ['a', 'gone'], sizes: [0.5, 0.5], focused: 'a' },
      { keys: 'a,b', sizes: [0.5, 0.5], focused: 'a' },
      { keys: ['a', 'a'], sizes: [0.5, 0.5], focused: 'a' },
      'nope',
    ]) {
      store.set('tabs', { open: ['a', 'b'], active: 'a', split });
      const t = new TabsState();
      t.init(client);
      await t.restore();
      expect(t.split).toBeNull();
      expect(t.open).toEqual([k('a'), k('b')]);
    }
  });

  it('bad sizes are made equal; four chats keep the first three', async () => {
    store.set('tabs', {
      open: ['a', 'b', 'c', 'd'],
      active: 'a',
      split: { keys: ['a', 'b', 'c', 'd'], sizes: [0, -1, 'x'], focused: 'a' },
    });
    const t = new TabsState();
    t.init(client);
    await t.restore();
    expect(t.split).toEqual({
      keys: [k('a'), k('b'), k('c')],
      sizes: [1 / 3, 1 / 3, 1 / 3],
      focused: k('a'),
    });
  });
});
