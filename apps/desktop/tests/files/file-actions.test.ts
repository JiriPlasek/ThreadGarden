import { describe, expect, it } from 'vitest';
import {
  closeTabsUnder,
  movedPath,
  nameProblem,
  retargetTabs,
  tabsUnder,
} from '../../src/lib/components/files/file-actions';
import { WorkspacesState } from '../../src/lib/state/workspaces.svelte';
import { fakeApi } from './fake-api';

/** A chat's workspace on a fake machine, saved at once, nothing asked. */
const setup = () => {
  const f = fakeApi();
  const ws = new WorkspacesState();
  ws.init(f.api, { apiFor: () => f.api, saveDelayMs: 0, ask: async () => true });
  const w = ws.of('m1/s1');
  return { f, ws, w };
};

/** Opens `path` and reads it. */
const openRead = async (w: ReturnType<typeof setup>['w'], path: string) => {
  const id = w.open({ kind: 'file', path });
  await w.doc(id)!.load();
  return id;
};

describe('movedPath', () => {
  it('moves the path itself and what is under it, nothing else', () => {
    expect(movedPath('a', 'a', 'b')).toBe('b');
    expect(movedPath('a/x.ts', 'a', 'b/c')).toBe('b/c/x.ts');
    expect(movedPath('ab/x.ts', 'a', 'b')).toBeNull();
    expect(movedPath('readme.md', 'readme.md', 'README.md')).toBe('README.md');
  });
});

describe('nameProblem', () => {
  it('refuses an empty name, . and .., and parts that are', () => {
    expect(nameProblem('')).not.toBeNull();
    expect(nameProblem('   ')).not.toBeNull();
    expect(nameProblem('.')).not.toBeNull();
    expect(nameProblem('..')).not.toBeNull();
    expect(nameProblem('a/../b')).not.toBeNull();
    expect(nameProblem('a//b')).not.toBeNull();
    expect(nameProblem('/a')).not.toBeNull();
    expect(nameProblem('a.ts')).toBeNull();
    expect(nameProblem('a/b.ts')).toBeNull();
    expect(nameProblem('.env')).toBeNull();
  });
});

describe('retargetTabs', () => {
  it('moves a tab with unsaved edits to the new path, its text, cursor and scroll kept', async () => {
    const { f, w } = setup();
    f.files.set('src/a.ts', 'one\n');
    const id = await openRead(w, 'src/a.ts');
    const doc = w.doc(id)!;
    doc.edit('two\n');
    doc.editorState = { cursor: 3 };
    doc.scrollTop = 120;

    retargetTabs(w, 'src/a.ts', 'src/b.ts');

    expect(w.tabs.map((t) => t.id)).toEqual(['chat', 'file:src/b.ts']);
    expect(w.active).toBe('file:src/b.ts');
    const moved = w.doc('file:src/b.ts')!;
    expect(moved).toBe(doc);
    expect(moved.path).toBe('src/b.ts');
    expect(moved.name).toBe('b.ts');
    expect(String(moved.text)).toBe('two\n');
    expect(moved.dirty).toBe(true);
    expect(moved.editorState).toEqual({ cursor: 3 });
    expect(moved.scrollTop).toBe(120);
    expect(w.doc(id)).toBeUndefined();
  });

  it('after a rename, Save writes to the new path, never the old one', async () => {
    const { f, w } = setup();
    f.files.set('a.ts', 'one\n');
    const id = await openRead(w, 'a.ts');
    w.doc(id)!.edit('two\n');
    // The service renamed it: the same file, now at b.ts.
    f.files.set('b.ts', f.files.get('a.ts')!);
    f.files.delete('a.ts');

    retargetTabs(w, 'a.ts', 'b.ts');
    expect(await w.doc('file:b.ts')!.save()).toBe(true);

    expect(f.calls('files.write').map((c) => c.path)).toEqual(['b.ts']);
    expect(f.files.get('b.ts')).toBe('two\n');
    expect(f.files.has('a.ts')).toBe(false);
  });

  it("a folder's rename moves every tab under it, a diff tab too, and leaves the rest", async () => {
    const { f, w } = setup();
    f.files.set('a/x.ts', 'x\n');
    f.files.set('a/b/y.ts', 'y\n');
    f.files.set('ab/z.ts', 'z\n');
    await openRead(w, 'a/x.ts');
    await openRead(w, 'a/b/y.ts');
    await openRead(w, 'ab/z.ts');
    w.open({ kind: 'diff', path: 'a/x.ts', source: 'edited' });

    retargetTabs(w, 'a', 'lib/a');

    expect(w.tabs.map((t) => t.id)).toEqual([
      'chat',
      'file:lib/a/x.ts',
      'file:lib/a/b/y.ts',
      'file:ab/z.ts',
      'diff:edited:lib/a/x.ts',
    ]);
    expect(w.doc('file:lib/a/b/y.ts')?.path).toBe('lib/a/b/y.ts');
    expect(w.diff('diff:edited:lib/a/x.ts')?.path).toBe('lib/a/x.ts');
  });

  it('stops, changing nothing, when a new place holds unsaved edits', async () => {
    const { f, w } = setup();
    f.files.set('a.ts', 'a\n');
    f.files.set('b.ts', 'b\n');
    await openRead(w, 'a.ts');
    const b = await openRead(w, 'b.ts');
    w.doc(b)!.edit('kept\n');
    const before = w.tabs.map((t) => t.id);

    expect(retargetTabs(w, 'a.ts', 'b.ts')).toEqual({ blocked: 'b.ts' });
    expect(w.tabs.map((t) => t.id)).toEqual(before);
    expect(w.doc('file:a.ts')?.path).toBe('a.ts');
    expect(String(w.doc(b)!.text)).toBe('kept\n');
  });

  it('a clean tab at the new place gives way only once the machine renamed', async () => {
    const { f, w } = setup();
    f.files.set('a.ts', 'a\n');
    f.files.set('b.ts', 'old b\n');
    const a = await openRead(w, 'a.ts');
    const b = await openRead(w, 'b.ts');
    const docB = w.doc(b)!;
    const move = retargetTabs(w, 'a.ts', 'b.ts');
    if ('blocked' in move) throw new Error('blocked');
    // Before the answer: both tabs still there, as they were.
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', a, b]);
    expect(w.doc(b)).toBe(docB);
    move.commit();
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', 'file:b.ts']);
    expect(w.doc('file:b.ts')).not.toBe(docB);
    expect(w.doc('file:b.ts')!.path).toBe('b.ts');
  });

  it('a tab at the new place edited while the machine renamed is kept, and the moving tab stays put', async () => {
    const { f, w } = setup();
    f.files.set('a.ts', 'a\n');
    f.files.set('b.ts', 'old b\n');
    const a = await openRead(w, 'a.ts');
    const b = await openRead(w, 'b.ts');
    const docA = w.doc(a)!;
    const docB = w.doc(b)!;
    const move = retargetTabs(w, 'a.ts', 'b.ts');
    if ('blocked' in move) throw new Error('blocked');
    docB.edit('typed meanwhile\n');
    move.commit();
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', a, b]);
    expect(w.doc(b)).toBe(docB);
    expect(String(docB.text)).toBe('typed meanwhile\n');
    expect(w.doc(a)).toBe(docA);
    expect(docA.path).toBe('a.ts');
    expect(String(docA.text)).toBe('a\n');
  });

  it('a failed rename puts back exactly what moved, and only that', async () => {
    const { f, w } = setup();
    f.files.set('a/x.ts', 'x\n');
    f.files.set('b/x.ts', 'b\n');
    f.files.set('b/y.ts', 'y\n');
    const x = await openRead(w, 'a/x.ts');
    const docX = w.doc(x)!;
    docX.edit('edited\n');
    // A tab already under the new place, and one at a moved file's new place.
    await openRead(w, 'b/y.ts');
    const bx = await openRead(w, 'b/x.ts');
    const docBx = w.doc(bx)!;
    const move = retargetTabs(w, 'a', 'b');
    if ('blocked' in move) throw new Error('blocked');
    move.undo();
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', 'file:a/x.ts', 'file:b/y.ts', 'file:b/x.ts']);
    expect(w.doc('file:a/x.ts')).toBe(docX);
    expect(docX.path).toBe('a/x.ts');
    expect(String(docX.text)).toBe('edited\n');
    expect(w.doc('file:b/x.ts')).toBe(docBx);
  });

  it('is remembered, and the machine watches the new paths', async () => {
    const { f, w } = setup();
    f.files.set('a.ts', 'a\n');
    await openRead(w, 'a.ts');
    retargetTabs(w, 'a.ts', 'b.ts');
    await new Promise((r) => setTimeout(r, 5));
    const saved = f.calls('uiState.set').at(-1)!.value as Record<string, { tabs: unknown[] }>;
    expect(saved['m1/s1']!.tabs).toEqual([{ kind: 'file', path: 'b.ts' }]);
    expect(f.calls('files.watch').at(-1)!.paths).toEqual(['b.ts']);
  });
});

describe('tabsUnder and closeTabsUnder', () => {
  it('lists the tabs of a folder with which have unsaved edits, and closes them without asking', async () => {
    const { f, w, ws } = setup();
    f.files.set('src/a.ts', 'a\n');
    f.files.set('src/b.ts', 'b\n');
    f.files.set('README.md', 'r\n');
    const a = await openRead(w, 'src/a.ts');
    await openRead(w, 'src/b.ts');
    await openRead(w, 'README.md');
    w.open({ kind: 'diff', path: 'src/b.ts', source: 'sinceStart' });
    w.doc(a)!.edit('changed\n');

    expect(tabsUnder(w, 'src')).toEqual([
      { path: 'src/a.ts', dirty: true },
      { path: 'src/b.ts', dirty: false },
    ]);
    expect(tabsUnder(w, 'README.md')).toEqual([{ path: 'README.md', dirty: false }]);

    let asked = false;
    ws.init(f.api, {
      apiFor: () => f.api,
      saveDelayMs: 0,
      ask: async () => ((asked = true), true),
    });
    closeTabsUnder(w, 'src');
    expect(asked).toBe(false);
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', 'file:README.md']);
    expect(w.doc(a)).toBeUndefined();
  });
});
