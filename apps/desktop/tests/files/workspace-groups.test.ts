import { describe, expect, it, vi } from 'vitest';
import type { Layout } from '../../src/lib/state/layout.svelte';
import {
  CHAT_TAB,
  WORKSPACES_KEY,
  WorkspacesState,
  type WorkspaceTab,
} from '../../src/lib/state/workspaces.svelte';
import { fakeApi } from './fake-api';

/** A chat's own tabs in editor groups (editor groups spec §1, inside a chat). */

const CHAT = 'pc/s1';

const make = (o: { stored?: unknown; answer?: boolean } = {}) => {
  const f = fakeApi({ 'uiState.get': () => ({ value: o.stored ?? null }) });
  const ws = new WorkspacesState();
  const ask = vi.fn(async () => o.answer ?? true);
  ws.init(f.api, { apiFor: () => f.api, supports: () => true, ask, saveDelayMs: 0 });
  return { ws, ask, ...f };
};

const flush = () => new Promise((r) => setTimeout(r, 5));

/** The groups as their tabs (`*` marks each group's active tab; files by name). */
const shape = (l: Layout<WorkspaceTab>): unknown =>
  l.kind === 'group'
    ? l.tabs
        .map((t) => {
          const name =
            t.kind === 'chat'
              ? 'chat'
              : t.kind === 'file'
                ? t.path
                : t.kind === 'diff'
                  ? `diff:${t.path}`
                  : `process:${t.key}`;
          return t.id === l.active ? `*${name}` : name;
        })
        .join(' ')
    : { [l.dir]: l.children.map(shape) };

/** The chat with a.ts and b.ts open (b active), then b split off to the right. */
const twoGroups = (ws: WorkspacesState) => {
  const w = ws.of(CHAT);
  const a = w.open({ kind: 'file', path: 'a.ts' });
  const b = w.open({ kind: 'file', path: 'b.ts' });
  w.splitTab(b, 'right');
  return { w, a, b };
};

describe('files opened from the chat', () => {
  it('go to the group last focused that is not the chat’s', () => {
    const { ws } = make();
    const { w } = twoGroups(ws);
    expect(shape(w.layout.root)).toEqual({ row: ['chat *a.ts', '*b.ts'] });
    // The chat's group has the focus (typing in the chat); the file goes right.
    w.activate(CHAT_TAB);
    const c = w.openFromChat({ kind: 'file', path: 'c.ts' });
    expect(shape(w.layout.root)).toEqual({ row: ['*chat a.ts', 'b.ts *c.ts'] });
    expect(w.active).toBe(c);
  });

  it('with no other group, a new tab in the chat’s group', () => {
    const { ws } = make();
    const w = ws.of(CHAT);
    w.openFromChat({ kind: 'diff', path: 'a.ts', source: 'edited' });
    expect(shape(w.layout.root)).toBe('chat *diff:a.ts');
  });

  it('a tab already open comes forward where it is; lines ask its editor to show them', () => {
    const { ws } = make();
    const { w, a } = twoGroups(ws);
    w.activate(CHAT_TAB);
    w.openFromChat({ kind: 'file', path: 'a.ts' }, { line: 12, endLine: 14 });
    expect(shape(w.layout.root)).toEqual({ row: ['chat *a.ts', '*b.ts'] });
    expect(w.doc(a)!.reveal).toEqual({ from: 12, to: 14 });
  });

  it('a file opened in the focused group goes there (Ctrl+P in a file group)', () => {
    const { ws } = make();
    const { w } = twoGroups(ws);
    w.open({ kind: 'file', path: 'c.ts' });
    expect(shape(w.layout.root)).toEqual({ row: ['chat *a.ts', 'b.ts *c.ts'] });
  });
});

describe('unsaved edits through group moves (Review Focus 3)', () => {
  it('moving a dirty file between groups keeps its file and edits; closing still asks', async () => {
    const { ws, ask } = make({ answer: false });
    const { w, a, b } = twoGroups(ws);
    const doc = w.doc(a)!;
    doc.edit('mine\n');
    w.moveToGroup(a, w.layout.groupOf(b)!);
    expect(w.doc(a)).toBe(doc);
    expect(doc.dirty).toBe(true);
    w.drop(a, { kind: 'zone', group: w.layout.groupOf(CHAT_TAB)!, zone: 'bottom' });
    expect(shape(w.layout.root)).toEqual({ row: [{ column: ['*chat', '*a.ts'] }, '*b.ts'] });
    expect(w.doc(a)).toBe(doc);
    expect(await w.close(a)).toBe(false);
    expect(ask).toHaveBeenCalledOnce();
    expect(w.layout.has(a)).toBe(true);
  });

  it('closing a group’s tabs asks; kept edits keep the group', async () => {
    const { ws, ask } = make({ answer: false });
    const { w, b } = twoGroups(ws);
    const c = w.open({ kind: 'file', path: 'c.ts' });
    w.doc(c)!.edit('mine\n');
    // Close others on b: c is unsaved, the answer is No.
    expect(await w.closeOthers(b)).toBe(false);
    expect(ask).toHaveBeenCalledOnce();
    expect(shape(w.layout.root)).toEqual({ row: ['chat *a.ts', 'b.ts *c.ts'] });
  });

  it('a split collapsing (its other group closed) keeps the edits of the group left', async () => {
    const { ws } = make();
    const { w, a, b } = twoGroups(ws);
    w.doc(b)!.edit('kept\n');
    await w.close(a);
    w.reorder(CHAT_TAB, 0);
    w.moveToGroup(CHAT_TAB, w.layout.groupOf(b)!);
    expect(w.layout.groups).toHaveLength(1);
    expect(w.doc(b)!.dirty).toBe(true);
    expect(w.unsaved()).toHaveLength(1);
  });

  it('a group hidden while they do not fit still counts its unsaved files', () => {
    const { ws } = make();
    const { w, a } = twoGroups(ws);
    w.doc(a)!.edit('mine\n');
    w.layout.setFits(false);
    expect(ws.unsaved([CHAT]).map((d) => d.path)).toEqual(['a.ts']);
  });
});

describe('remembered per chat (Review Focus 2)', () => {
  it('saves the groups, their sizes and the focus, and restores them', async () => {
    const first = make();
    const { w } = twoGroups(first.ws);
    w.layout.resize(w.layout.root.id, [0.3, 0.7]);
    await flush();
    const saved = first.calls('uiState.set').at(-1)!;
    expect(saved.key).toBe(WORKSPACES_KEY);
    const second = make({ stored: saved.value as Record<string, unknown> });
    await second.ws.restore();
    const back = second.ws.of(CHAT);
    expect(shape(back.layout.root)).toEqual({ row: ['chat *a.ts', '*b.ts'] });
    expect(back.layout.root.kind === 'split' && back.layout.root.sizes).toEqual([0.3, 0.7]);
    expect(back.active).toBe('file:b.ts');
  });

  it('a #119 split becomes a row of groups; the focused tab’s group takes the rest', async () => {
    const { ws } = make({
      stored: {
        [CHAT]: {
          tabs: [
            { kind: 'file', path: 'a.ts' },
            { kind: 'file', path: 'b.ts' },
            { kind: 'file', path: 'c.ts' },
          ],
          active: 'file:b.ts',
          split: { tabs: ['chat', 'file:b.ts'], sizes: [0.6, 0.4], focused: 'file:b.ts' },
        },
      },
    });
    await ws.restore();
    const w = ws.of(CHAT);
    expect(shape(w.layout.root)).toEqual({ row: ['*chat', 'a.ts *b.ts c.ts'] });
    expect(w.layout.root.kind === 'split' && w.layout.root.sizes).toEqual([0.6, 0.4]);
    expect(w.active).toBe('file:b.ts');
  });

  it('a stale layout keeps every listed tab and the chat once, in at most four groups', async () => {
    const g = (id: string, tabs: string[]) => ({ kind: 'group', id, tabs, active: tabs[0] });
    const { ws } = make({
      stored: {
        [CHAT]: {
          tabs: ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => ({ kind: 'file', path: `${n}.ts` })),
          active: 'file:a.ts',
          split: null,
          focused: 'g1',
          layout: {
            kind: 'split',
            id: 'r',
            dir: 'column',
            sizes: [1, 1, 1, 1, 1, 1],
            children: [
              g('g1', ['file:a.ts', 'file:gone.ts']),
              g('g2', []),
              g('g3', ['file:b.ts', 'file:a.ts']),
              g('g4', ['file:c.ts']),
              g('g5', ['file:d.ts']),
              g('g6', ['file:e.ts']),
            ],
          },
        },
      },
    });
    await ws.restore();
    const w = ws.of(CHAT);
    expect(w.layout.groups).toHaveLength(4);
    // The chat (lost by the layout) and f.ts (in no group) join the focused group.
    expect(shape(w.layout.root)).toEqual({
      column: ['chat *a.ts f.ts', '*b.ts', '*c.ts', '*d.ts e.ts'],
    });
    expect(w.tabs.filter((t) => t.kind === 'chat')).toHaveLength(1);
    expect(w.doc('file:f.ts')).toBeDefined();
  });
});
