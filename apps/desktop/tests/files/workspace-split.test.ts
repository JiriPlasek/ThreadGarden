import { describe, expect, it, vi } from 'vitest';
import { TabsState } from '../../src/lib/state/tabs.svelte';
import {
  WORKSPACES_KEY,
  WorkspacesState,
  wireWorkspaces,
} from '../../src/lib/state/workspaces.svelte';
import { fakeApi } from './fake-api';

/** A chat's own tabs side by side (files-in-chat spec, "Side by side"). */

const CHAT = 'pc/s1';

/** A wired state; `paused` says whether chats are side by side in the top row. */
const make = (o: { stored?: unknown; answer?: boolean } = {}) => {
  const f = fakeApi({ 'uiState.get': () => ({ value: o.stored ?? null }) });
  const ws = new WorkspacesState();
  let paused = false;
  ws.init(f.api, {
    apiFor: () => f.api,
    supports: () => true,
    ask: vi.fn(async () => o.answer ?? true),
    saveDelayMs: 0,
    paused: () => paused,
  });
  return { ws, ...f, pause: (p: boolean) => (paused = p) };
};

const flush = () => new Promise((r) => setTimeout(r, 5));

/** A workspace with the chat and files a, b, c (c active). */
const withFiles = (ws: WorkspacesState) => {
  const w = ws.of(CHAT);
  const a = w.open({ kind: 'file', path: 'a.ts' });
  const b = w.open({ kind: 'file', path: 'b.ts' });
  const c = w.open({ kind: 'file', path: 'c.ts' });
  return { w, a, b, c };
};

describe('picking tabs and Side by side', () => {
  it('Ctrl+click picks from the tab on screen; two or three can go side by side, in tab order', () => {
    const { ws } = make();
    const { w, a, b, c } = withFiles(ws);
    w.activate(b);
    w.toggleSelect(a);
    expect(w.selection).toEqual([b, a]);
    expect(w.active).toBe(b);
    expect(w.canSideBySide).toBe(true);
    w.toggleSelect('chat');
    w.toggleSelect(c);
    expect(w.selection).toHaveLength(4);
    expect(w.canSideBySide).toBe(false);
    w.toggleSelect(c);
    w.sideBySide();
    // The chat tab can be one of them; the active tab keeps the focus.
    expect(w.split).toEqual({ tabs: ['chat', a, b], sizes: [1 / 3, 1 / 3, 1 / 3], focused: b });
    expect(w.active).toBe(b);
    expect(w.selection).toEqual([]);
    expect(w.shownSplit).toBe(w.split);
  });

  it('picking the tab on screen alone picks only it; a second Ctrl+click drops it', () => {
    const { ws } = make();
    const { w, a } = withFiles(ws);
    w.activate(a);
    w.toggleSelect(a);
    expect(w.selection).toEqual([a]);
    expect(w.canSideBySide).toBe(false);
    w.toggleSelect(a);
    expect(w.selection).toEqual([]);
  });

  it('a plain click drops the selection', () => {
    const { ws } = make();
    const { w, a, b } = withFiles(ws);
    w.toggleSelect(a);
    w.activate(b);
    expect(w.selection).toEqual([]);
    expect(w.active).toBe(b);
  });

  it("a tab's menu: Side by side with what is on screen, or the selection it is in", () => {
    const { ws } = make();
    const { w, a, b, c } = withFiles(ws);
    w.activate(a);
    expect(w.sideBySideWith(b)).toEqual([a, b]);
    expect(w.sideBySideWith(a)).toEqual([a]);
    w.sideBySide([a, b]);
    expect(w.sideBySideWith(c)).toEqual([a, b, c]);
    w.toggleSelect(c);
    expect(w.selection).toEqual([a, b, c]);
    expect(w.sideBySideWith(c)).toEqual([a, b, c]);
  });

  it('Side by side ignores fewer than two, more than three, or tabs that are not open', () => {
    const { ws } = make();
    const { w, a, b, c } = withFiles(ws);
    w.sideBySide([a]);
    w.sideBySide([a, b, c, 'chat']);
    w.sideBySide([a, 'file:nope.ts']);
    expect(w.split).toBeNull();
  });

  it('Unsplit shows the focused pane alone', () => {
    const { ws } = make();
    const { w, a, b } = withFiles(ws);
    w.sideBySide([a, b]);
    w.activate(b);
    w.unsplit();
    expect(w.split).toBeNull();
    expect(w.active).toBe(b);
  });
});

describe('the focused pane', () => {
  it('clicking a tab in the split focuses its pane; one outside replaces the focused pane', () => {
    const { ws } = make();
    const { w, a, b, c } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.activate('chat');
    expect(w.split?.focused).toBe('chat');
    w.setSplitSizes([0.7, 0.3]);
    w.activate(a);
    expect(w.split).toEqual({ tabs: ['chat', a], sizes: [0.7, 0.3], focused: a });
    w.activate(c);
    // The pane keeps its width; the replaced tab stays open, out of the split.
    expect(w.split).toEqual({ tabs: ['chat', c], sizes: [0.7, 0.3], focused: c });
    expect(w.active).toBe(c);
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', a, b, c]);
  });

  it('panes follow the tab order, each keeping its width', () => {
    const { ws } = make();
    const { w, a, b, c } = withFiles(ws);
    w.sideBySide([a, c]);
    w.setSplitSizes([0.6, 0.4]);
    w.activate(a);
    w.activate(b);
    // b took a's pane, then moves after c.
    w.move(b, null);
    expect(w.split).toEqual({ tabs: [c, b], sizes: [0.4, 0.6], focused: b });
  });

  it('a file opened (from the Files panel) goes to the focused pane, as a new tab', () => {
    const { ws } = make();
    const { w, a, b } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.activate(a);
    const d = w.open({ kind: 'file', path: 'd.ts' });
    expect(w.split?.tabs).toEqual(['chat', d]);
    expect(w.active).toBe(d);
    expect(w.tabs.map((t) => t.id)).toContain(a);
    // A tab already in another pane is focused there, never shown twice.
    w.activate('chat');
    w.open({ kind: 'file', path: 'd.ts' });
    expect(w.split?.tabs).toEqual(['chat', d]);
    expect(w.active).toBe(d);
    // One already open outside the split takes the focused pane.
    w.open({ kind: 'file', path: 'b.ts' });
    expect(w.split?.tabs).toEqual(['chat', b]);
  });

  it('a diff and its file can be side by side (two different tabs)', () => {
    const { ws } = make();
    const { w, a } = withFiles(ws);
    const d = w.open({ kind: 'diff', path: 'a.ts', source: 'edited' });
    w.sideBySide([a, d]);
    expect(w.split?.tabs).toEqual([a, d]);
  });
});

describe('closing tabs side by side', () => {
  it("a closed tab's pane goes: its width to its neighbour, the focus too", async () => {
    const { ws } = make();
    const { w, a, b, c } = withFiles(ws);
    w.sideBySide([a, b, c]);
    w.setSplitSizes([0.2, 0.3, 0.5]);
    w.activate(b);
    expect(await w.close(b)).toBe(true);
    expect(w.split).toEqual({ tabs: [a, c], sizes: [0.5, 0.5], focused: a });
    expect(w.active).toBe(a);
  });

  it('the first pane gives its width to the right; one pane left is no split', async () => {
    const { ws } = make();
    const { w, a, b, c } = withFiles(ws);
    w.sideBySide([a, b, c]);
    w.setSplitSizes([0.2, 0.3, 0.5]);
    w.activate(c);
    await w.close(a);
    expect(w.split).toEqual({ tabs: [b, c], sizes: [0.5, 0.5], focused: c });
    expect(w.active).toBe(c);
    await w.close(c);
    expect(w.split).toBeNull();
    expect(w.active).toBe(b);
  });

  it('closing a tab outside the split leaves the split as it is', async () => {
    const { ws } = make();
    const { w, a, c } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.activate(a);
    await w.close(c);
    await w.closeToRight(a);
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', a]);
    expect(w.split).toEqual({ tabs: ['chat', a], sizes: [0.5, 0.5], focused: a });
    expect(w.active).toBe(a);
  });

  it('a pane with unsaved edits stays when the user keeps them', async () => {
    const { ws, files } = make({ answer: false });
    files.set('a.ts', 'one\n');
    const { w, a } = withFiles(ws);
    w.sideBySide(['chat', a]);
    await w.doc(a)!.load();
    w.doc(a)!.edit('two\n');
    expect(await w.close(a)).toBe(false);
    expect(w.split?.tabs).toEqual(['chat', a]);
  });

  it('closing picked tabs drops them from the selection', async () => {
    const { ws } = make();
    const { w, a, b } = withFiles(ws);
    w.activate(a);
    w.toggleSelect(b);
    await w.close(b);
    expect(w.selection).toEqual([a]);
  });
});

describe('paused while chats are side by side', () => {
  it('shows the active tab alone; clicks switch tabs without touching the split', () => {
    const { ws, pause } = make();
    const { w, a, b, c } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.activate(a);
    pause(true);
    expect(w.paused).toBe(true);
    expect(w.shownSplit).toBeNull();
    w.activate(b);
    w.activate('chat');
    w.activate(c);
    expect(w.active).toBe(c);
    expect(w.split).toEqual({ tabs: ['chat', a], sizes: [0.5, 0.5], focused: a });
    // Ctrl+click is a plain click; Side by side waits.
    w.toggleSelect(b);
    expect(w.selection).toEqual([]);
    expect(w.active).toBe(b);
    w.sideBySide([a, b]);
    expect(w.split?.tabs).toEqual(['chat', a]);
  });

  it('comes back as it was, the tab last shown in the focused pane', () => {
    const { ws, pause } = make();
    const { w, a, b } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.setSplitSizes([0.6, 0.4]);
    w.activate(a);
    pause(true);
    w.activate(b);
    pause(false);
    ws.resume();
    expect(w.shownSplit).toEqual({ tabs: ['chat', b], sizes: [0.6, 0.4], focused: b });
    expect(w.active).toBe(b);
  });

  it('a tab of the split shown last is the focused pane when it comes back', () => {
    const { ws, pause } = make();
    const { w, a } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.activate(a);
    pause(true);
    w.activate('chat');
    pause(false);
    ws.resume();
    expect(w.split).toEqual({ tabs: ['chat', a], sizes: [0.5, 0.5], focused: 'chat' });
    expect(w.active).toBe('chat');
  });

  it('a pane closed while paused is gone when the split comes back', async () => {
    const { ws, pause } = make();
    const { w, a, b } = withFiles(ws);
    w.sideBySide(['chat', a, b]);
    w.activate(a);
    pause(true);
    w.activate(b);
    await w.close(a);
    expect(w.split).toEqual({ tabs: ['chat', b], sizes: [2 / 3, 1 / 3], focused: 'chat' });
    expect(w.active).toBe(b);
    pause(false);
    ws.resume();
    expect(w.split?.focused).toBe(b);
  });

  it('is wired to the top row: chats side by side pause it, Unsplit brings it back', async () => {
    const local = fakeApi();
    const ws = new WorkspacesState();
    const tabs = new TabsState();
    tabs.init(local.api, { localMachineId: () => 'pc' });
    await tabs.restore();
    wireWorkspaces(ws, {
      local: local.api,
      tabs,
      scopes: { get: () => undefined },
      machines: { get: () => undefined, onAdded: () => () => {} },
    });
    tabs.openTab('s1');
    tabs.openTab('s2');
    const { w, a, b } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.activate(a);
    tabs.sideBySide(['pc/s1', 'pc/s2']);
    expect(w.paused).toBe(true);
    expect(w.shownSplit).toBeNull();
    w.activate(b);
    tabs.unsplit();
    expect(w.paused).toBe(false);
    expect(w.shownSplit?.tabs).toEqual(['chat', b]);
    expect(w.active).toBe(b);
  });

  it('not paused while the chats side by side are too narrow and only one is shown', async () => {
    const local = fakeApi();
    const ws = new WorkspacesState();
    const tabs = new TabsState();
    tabs.init(local.api, { localMachineId: () => 'pc' });
    await tabs.restore();
    wireWorkspaces(ws, {
      local: local.api,
      tabs,
      scopes: { get: () => undefined },
      machines: { get: () => undefined, onAdded: () => () => {} },
    });
    tabs.openTab('s1');
    tabs.openTab('s2');
    const { w, a } = withFiles(ws);
    w.sideBySide(['chat', a]);
    tabs.sideBySide(['pc/s1', 'pc/s2']);
    expect(w.paused).toBe(true);
    // Back and forth at the threshold: the split is kept as it is, no flapping.
    for (let i = 0; i < 3; i++) {
      tabs.setSplitFits(false);
      expect(w.paused).toBe(false);
      expect(w.shownSplit).toEqual({ tabs: ['chat', a], sizes: [0.5, 0.5], focused: 'chat' });
      tabs.setSplitFits(true);
      expect(w.paused).toBe(true);
      expect(w.split).toEqual({ tabs: ['chat', a], sizes: [0.5, 0.5], focused: 'chat' });
    }
  });

  it('a pick is dropped when the split pauses (no rings left without a button)', async () => {
    const local = fakeApi();
    const ws = new WorkspacesState();
    const tabs = new TabsState();
    tabs.init(local.api, { localMachineId: () => 'pc' });
    await tabs.restore();
    wireWorkspaces(ws, {
      local: local.api,
      tabs,
      scopes: { get: () => undefined },
      machines: { get: () => undefined, onAdded: () => () => {} },
    });
    tabs.openTab('s1');
    tabs.openTab('s2');
    const { w, c } = withFiles(ws);
    w.toggleSelect('chat');
    expect(w.selection).toEqual([c, 'chat']);
    tabs.sideBySide(['pc/s1', 'pc/s2']);
    expect(w.selection).toEqual([]);
  });
});

describe('remembered per chat', () => {
  it('saves the split with its widths and focused pane', async () => {
    const { ws, calls } = make();
    const { w, a } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.setSplitSizes([3, 1]);
    await flush();
    const saved = calls('uiState.set').at(-1) as { key: string; value: Record<string, unknown> };
    expect(saved.key).toBe(WORKSPACES_KEY);
    expect(saved.value[CHAT]).toMatchObject({
      active: 'chat',
      split: { tabs: ['chat', a], sizes: [0.75, 0.25], focused: 'chat' },
    });
  });

  it('ignores sizes that are not one positive number per pane', () => {
    const { ws } = make();
    const { w, a } = withFiles(ws);
    w.sideBySide(['chat', a]);
    w.setSplitSizes([1]);
    w.setSplitSizes([1, -1]);
    w.setSplitSizes([1, Number.NaN]);
    expect(w.split?.sizes).toEqual([0.5, 0.5]);
  });

  it('restores it, kept to the tabs still there', async () => {
    const { ws } = make({
      stored: {
        [CHAT]: {
          tabs: [
            { kind: 'file', path: 'a.ts' },
            { kind: 'file', path: 'b.ts' },
          ],
          active: 'file:b.ts',
          split: {
            tabs: ['chat', 'file:gone.ts', 'file:b.ts', 'file:b.ts'],
            sizes: [1, 1, 2, 1],
            focused: 'file:b.ts',
          },
        },
        'pc/s2': {
          tabs: [{ kind: 'file', path: 'a.ts' }],
          active: 'chat',
          split: { tabs: ['chat', 'file:gone.ts'], sizes: [1, 1] },
        },
        'pc/s3': {
          tabs: [{ kind: 'file', path: 'a.ts' }],
          active: 'file:a.ts',
          split: { tabs: ['file:a.ts', 'chat'], sizes: [1, 3] },
        },
      },
    });
    await ws.restore();
    expect(ws.of(CHAT).split).toEqual({
      tabs: ['chat', 'file:b.ts'],
      sizes: [1 / 3, 2 / 3],
      focused: 'file:b.ts',
    });
    expect(ws.of('pc/s2').split).toBeNull();
    // In tab order; no focused pane stored: the active tab's.
    expect(ws.of('pc/s3').split).toEqual({
      tabs: ['chat', 'file:a.ts'],
      sizes: [0.75, 0.25],
      focused: 'file:a.ts',
    });
  });
});
