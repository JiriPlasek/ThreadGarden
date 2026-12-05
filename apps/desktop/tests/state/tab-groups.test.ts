import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceClient } from '../../src/lib/service/client';
import { groupsOf, type Layout } from '../../src/lib/state/layout.svelte';
import { ANALYTICS_TAB, TabsState, type TopTab } from '../../src/lib/state/tabs.svelte';
import { FakeServer } from '../service/fake-ws';

/** The chat tabs in editor groups (editor groups spec §1, top level). */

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

/** The groups as their tabs' session ids (`*` marks each group's active tab). */
const shape = (l: Layout<TopTab>): unknown =>
  l.kind === 'group'
    ? l.tabs
        .map((x) => {
          const id = x.id.replace(/^local\//, '');
          return x.id === l.active ? `*${id}` : id;
        })
        .join(' ')
    : { [l.dir]: l.children.map(shape) };

describe('groups of chat tabs', () => {
  it('splits a tab off to the right; the new group is focused; new chats open there', () => {
    const t = tabsWith('s1', 's2', 's3');
    t.splitTab('s3', 'right');
    expect(shape(t.layout.root)).toEqual({ row: ['s1 *s2', '*s3'] });
    expect(t.active).toBe(k('s3'));
    expect(t.shown).toEqual([k('s2'), k('s3')]);
    t.openTab('s4');
    expect(shape(t.layout.root)).toEqual({ row: ['s1 *s2', 's3 *s4'] });
    // Opening a chat that is open elsewhere shows it where it is.
    t.openTab('s1');
    expect(shape(t.layout.root)).toEqual({ row: ['*s1 s2', 's3 *s4'] });
    expect(t.active).toBe(k('s1'));
    expect(t.open).toEqual(['s1', 's2', 's3', 's4'].map(k));
  });

  it('only the focused group counts while the groups do not fit', () => {
    const t = tabsWith('s1', 's2');
    t.splitTab('s2', 'right');
    t.layout.setFits(false);
    expect(t.shown).toEqual([k('s2')]);
    t.layout.setFits(true);
    expect(t.shown).toEqual([k('s1'), k('s2')]);
  });

  it('a chat shown in a group without the focus is "in an unfocused pane"', () => {
    const t = tabsWith('s1', 's2', 's3');
    t.splitTab('s3', 'bottom');
    expect(t.inUnfocusedPane('s2')).toBe(true);
    expect(t.inUnfocusedPane('s3')).toBe(false);
    // Behind another tab of its group it isn't shown at all.
    expect(t.inUnfocusedPane('s1')).toBe(false);
  });

  it('moves a tab to another group, and drops it on an edge or between tabs', () => {
    const t = tabsWith('s1', 's2', 's3');
    t.splitTab('s3', 'right');
    const right = t.groupOf(k('s3'))!;
    const left = t.groupOf(k('s1'))!;
    t.moveToGroup('s1', right);
    expect(shape(t.layout.root)).toEqual({ row: ['*s2', 's3 *s1'] });
    t.drop(k('s2'), { kind: 'tabs', group: right, index: 0, x: 0 });
    expect(shape(t.layout.root)).toBe('*s2 s3 s1');
    expect(t.groupOf(k('s2'))).toBe(right);
    expect(t.layout.group(left)).toBeUndefined();
    t.drop(k('s1'), { kind: 'zone', group: right, zone: 'bottom' });
    expect(shape(t.layout.root)).toEqual({ column: ['*s2 s3', '*s1'] });
  });

  it('Ctrl+Shift+arrows move a tab within its group, saving the order', async () => {
    const t = tabsWith('s1', 's2', 's3');
    t.move('s1', 2);
    expect(t.open).toEqual(['s2', 's3', 's1'].map(k));
    await flushAsync();
    expect(store.get('tabs')).toMatchObject({ open: ['s2', 's3', 's1'].map(k), active: k('s1') });
  });

  it('close others, close to the right and close all act on the tab’s group', () => {
    const t = tabsWith('s1', 's2', 's3', 's4');
    t.splitTab('s4', 'right');
    t.closeToRight('s2');
    expect(shape(t.layout.root)).toEqual({ row: ['s1 *s2', '*s4'] });
    t.closeOthers('s2');
    expect(shape(t.layout.root)).toEqual({ row: ['*s2', '*s4'] });
    t.openTab('s5');
    t.closeAll('s4');
    expect(shape(t.layout.root)).toBe('s2 *s5');
  });

  it('Analytics opens first in the focused group; closing it brings back the chat it covered', () => {
    const t = tabsWith('s1', 's2');
    t.splitTab('s2', 'right');
    t.showAnalytics();
    expect(shape(t.layout.root)).toEqual({ row: ['*s1', `*${ANALYTICS_TAB} s2`] });
    expect(t.analyticsShown).toBe(true);
    expect(t.active).toBeNull();
    // The chat in the other group is still on screen.
    expect(t.shown).toEqual([k('s1')]);
    t.closeAnalytics();
    expect(t.active).toBe(k('s2'));
    expect(t.analyticsOpen).toBe(false);
  });

  it('retarget follows a chat that moved to another machine, in its group', () => {
    const t = new TabsState();
    t.init(client);
    t.openTab({ machineId: 'pc', sessionId: 's1' });
    t.openTab({ machineId: 'pc', sessionId: 's2' });
    t.splitTab('pc/s2', 'right');
    t.retarget({ machineId: 'pc', sessionId: 's2' }, { machineId: 'ubuntu', sessionId: 's2' });
    expect(t.open).toEqual(['pc/s1', 'ubuntu/s2']);
    expect(t.active).toBe('ubuntu/s2');
    expect(t.layout.groups).toHaveLength(2);
  });

  it('a removed machine takes its tabs, and any group left empty, with it', () => {
    const t = new TabsState();
    t.init(client);
    t.openTab({ machineId: 'pc', sessionId: 's1' });
    t.openTab({ machineId: 'gone', sessionId: 's2' });
    t.splitTab('gone/s2', 'right');
    t.closeMachine('gone');
    expect(t.open).toEqual(['pc/s1']);
    expect(t.layout.groups).toHaveLength(1);
  });

  it('closing asks first and goes ahead only on yes', async () => {
    const t = tabsWith('s1', 's2');
    let answer!: (yes: boolean) => void;
    t.setGuard(() => new Promise<boolean>((r) => (answer = r)));
    t.closeOthers('s1');
    expect(t.open).toEqual([k('s1'), k('s2')]);
    answer(true);
    await flushAsync();
    expect(t.open).toEqual([k('s1')]);
  });
});

describe('saving and restoring (Review Focus 2)', () => {
  it('saves the groups with the tabs and restores them, focus and sizes too', async () => {
    const a = tabsWith('s1', 's2', 's3');
    a.splitTab('s3', 'right');
    a.layout.resize(a.layout.root.id, [0.7, 0.3]);
    a.activate('s1');
    a.showAnalytics();
    await flushAsync();
    const saved = store.get('tabs') as Record<string, unknown>;
    // What builds before editor groups read, the Analytics tab left out.
    expect(saved).toMatchObject({ open: ['s1', 's2', 's3'].map(k), active: k('s1') });
    expect(JSON.stringify(saved)).not.toContain(`"${ANALYTICS_TAB}"`);

    const b = new TabsState();
    b.init(client);
    const told = vi.fn();
    b.subscribe(told);
    await b.restore();
    expect(shape(b.layout.root)).toEqual({ row: ['*s1 s2', '*s3'] });
    expect(b.active).toBe(k('s1'));
    expect(b.layout.root.kind === 'split' && b.layout.root.sizes).toEqual([0.7, 0.3]);
    expect(told).toHaveBeenCalledOnce();
  });

  it('a #116 split becomes a row of groups; the focused chat’s group takes the other tabs', async () => {
    store.set('tabs', {
      open: ['s1', 's2', 's3', 's4'].map(k),
      active: k('s3'),
      split: { keys: [k('s1'), k('s3')], sizes: [0.4, 0.6], focused: k('s3') },
    });
    const t = new TabsState();
    t.init(client);
    await t.restore();
    expect(shape(t.layout.root)).toEqual({ row: ['*s1', 's2 *s3 s4'] });
    expect(t.layout.root.kind === 'split' && t.layout.root.sizes).toEqual([0.4, 0.6]);
    expect(t.active).toBe(k('s3'));
  });

  it('a #116 split with stale keys, of one chat, or malformed, is one group of every tab', async () => {
    for (const split of [
      { keys: [k('s1'), k('gone')], sizes: [0.5, 0.5], focused: k('gone') },
      { keys: 'x' },
      7,
    ]) {
      store.set('tabs', { open: [k('s1'), k('s2')], active: k('s2'), split });
      const t = new TabsState();
      t.init(client);
      await t.restore();
      expect(shape(t.layout.root)).toBe('s1 *s2');
    }
  });

  it('a malformed stored layout keeps the listed tabs, in one group', async () => {
    for (const layout of [
      7,
      'x',
      { kind: 'group', tabs: 'nope' },
      { kind: 'split', children: [] },
    ]) {
      store.set('tabs', { open: [k('s1'), k('s2'), 3], active: k('s2'), layout, focused: 'g9' });
      const t = new TabsState();
      t.init(client);
      await t.restore();
      expect(shape(t.layout.root)).toBe('s1 *s2');
    }
  });

  it('a stored layout of six groups, an empty group, stale keys: still every tab, valid', async () => {
    const group = (id: string, tabs: string[]) => ({
      kind: 'group',
      id,
      tabs,
      active: tabs[0] ?? '',
    });
    store.set('tabs', {
      open: ['s1', 's2', 's3', 's4', 's5', 's6'].map(k),
      active: k('s1'),
      focused: 'nope',
      layout: {
        kind: 'split',
        id: 'r',
        dir: 'row',
        sizes: [1, 1, 1, 1, 1, 1],
        children: [
          group('a', [k('s1')]),
          group('b', []),
          group('c', [k('s2'), 7 as unknown as string]),
          group('d', [k('s3')]),
          group('e', [k('s4')]),
          group('f', [k('s5')]),
        ],
      },
    });
    const t = new TabsState();
    t.init(client);
    await t.restore();
    expect(groupsOf(t.layout.root)).toHaveLength(4);
    // s6 was listed but in no group: the focused group (the first) took it.
    expect(shape(t.layout.root)).toEqual({ row: ['*s1 s6', '*s2', '*s3', '*s4 s5'] });
    expect(t.active).toBe(k('s1'));
  });

  it('a stored entry from before This PC’s id was known becomes This PC’s', async () => {
    store.set('tabs', {
      open: ['local/s1'],
      active: 'local/s1',
      layout: { kind: 'group', id: 'g1', tabs: ['local/s1'], active: 'local/s1' },
    });
    const t = new TabsState();
    t.init(client, { localMachineId: () => 'pc' });
    await t.restore();
    expect(t.open).toEqual(['pc/s1']);
    expect(t.active).toBe('pc/s1');
  });
});
