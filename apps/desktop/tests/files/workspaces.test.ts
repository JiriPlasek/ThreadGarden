import { describe, expect, it, vi } from 'vitest';
import { tabLabels } from '../../src/lib/files/paths';
import { answerQuit } from '../../src/lib/native';
import { UNREACHABLE } from '../../src/lib/files/file-doc.svelte';
import { WORKSPACES_KEY, WorkspacesState } from '../../src/lib/state/workspaces.svelte';
import { fakeApi } from './fake-api';

const CHAT = 'pc/s1';
const OTHER = 'pc/s2';

/** A wired state: every machine's client is `api`; `answer` is what an unsaved-edits question gets. */
const make = (answer = true, stored: unknown = null) => {
  const f = fakeApi({ 'uiState.get': () => ({ value: stored }) });
  const ws = new WorkspacesState();
  const ask = vi.fn(async () => answer);
  ws.init(f.api, { apiFor: () => f.api, supports: () => true, ask, saveDelayMs: 0 });
  return { ws, ask, ...f };
};

const flush = () => new Promise((r) => setTimeout(r, 5));

describe('a chat workspace', () => {
  it('starts with the chat tab alone, active', () => {
    const { ws } = make();
    const w = ws.of(CHAT);
    expect(w.tabs).toEqual([{ id: 'chat', kind: 'chat' }]);
    expect(w.active).toBe('chat');
    expect(w.layout.groups).toHaveLength(1);
    expect(w.machineId).toBe('pc');
    expect(w.sessionId).toBe('s1');
  });

  it('opening a file already open focuses its tab instead of opening another', () => {
    const { ws } = make();
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'src/a.ts' });
    const b = w.open({ kind: 'file', path: 'src/b.ts' });
    expect(w.active).toBe(b);
    expect(w.open({ kind: 'file', path: 'src/a.ts' })).toBe(a);
    expect(w.active).toBe(a);
    expect(w.tabs.map((t) => t.kind)).toEqual(['chat', 'file', 'file']);
    // A diff of the same file is a tab of its own.
    const d = w.open({ kind: 'diff', path: 'src/a.ts', source: 'edited' });
    expect(d).not.toBe(a);
    expect(w.tabs).toHaveLength(4);
  });

  it('the chat tab moves like any tab, but never closes', async () => {
    const { ws } = make();
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'a.ts' });
    const b = w.open({ kind: 'file', path: 'b.ts' });
    w.reorder(b, 0);
    expect(w.tabs.map((t) => t.id)).toEqual([b, 'chat', a]);
    w.reorder('chat', 2);
    expect(w.tabs.map((t) => t.id)).toEqual([b, a, 'chat']);
    expect(await w.close('chat')).toBe(false);
    await w.closeOthers('chat');
    expect(w.tabs.map((t) => t.id)).toEqual(['chat']);
  });

  it('closing the active tab shows its neighbour; Close others and Close to the right keep the chat', async () => {
    const { ws } = make();
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'a.ts' });
    const b = w.open({ kind: 'file', path: 'b.ts' });
    const c = w.open({ kind: 'file', path: 'c.ts' });
    w.activate(b);
    expect(await w.close(b)).toBe(true);
    expect(w.active).toBe(c);
    await w.closeToRight(a);
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', a]);
    const d = w.open({ kind: 'file', path: 'd.ts' });
    await w.closeOthers(d);
    expect(w.tabs.map((t) => t.id)).toEqual(['chat', d]);
    await w.close(d);
    expect(w.active).toBe('chat');
  });

  it('asks before closing a tab with unsaved edits; kept edits keep the tab', async () => {
    const { ws, ask, files } = make(false);
    files.set('a.ts', 'one\n');
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'a.ts' });
    const doc = w.doc(a)!;
    await doc.load();
    doc.edit('two\n');
    expect(w.dirty(a)).toBe(true);
    expect(await w.close(a)).toBe(false);
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0]).toEqual([
      expect.objectContaining({ title: 'Close a.ts without saving?' }),
    ]);
    expect(w.tabs.map((t) => t.id)).toContain(a);
    ask.mockResolvedValueOnce(true);
    expect(await w.close(a)).toBe(true);
    expect(w.tabs.map((t) => t.id)).not.toContain(a);
    expect(w.doc(a)).toBeUndefined();
  });

  it('no question for a clean tab', async () => {
    const { ws, ask, files } = make(false);
    files.set('a.ts', 'one\n');
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'a.ts' });
    await w.doc(a)!.load();
    expect(await w.close(a)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('knows which chats have unsaved edits, for closing a chat tab', async () => {
    const { ws, files } = make();
    files.set('a.ts', 'one\n');
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'a.ts' });
    await w.doc(a)!.load();
    expect(ws.unsaved([CHAT, OTHER])).toEqual([]);
    w.doc(a)!.edit('changed\n');
    expect(ws.unsaved([CHAT, OTHER]).map((d) => d.path)).toEqual(['a.ts']);
    expect(ws.unsaved([OTHER])).toEqual([]);
  });
});

describe('remembered per chat', () => {
  it('saves the tabs, their order, the active tab and the groups in uiState', async () => {
    const { ws, calls } = make();
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'src/a.ts' });
    w.open({ kind: 'diff', path: 'src/b.ts', source: 'sinceStart' });
    w.activate(a);
    await flush();
    const saved = calls('uiState.set').at(-1)!;
    expect(saved).toEqual({
      key: WORKSPACES_KEY,
      value: {
        [CHAT]: {
          tabs: [
            { kind: 'file', path: 'src/a.ts' },
            { kind: 'diff', path: 'src/b.ts', source: 'sinceStart' },
          ],
          active: a,
          split: null,
          layout: {
            kind: 'group',
            id: 'g1',
            tabs: ['chat', a, 'diff:sinceStart:src/b.ts'],
            active: a,
          },
          focused: 'g1',
        },
      },
    });
  });

  it('saves at once what waits when the page goes (a reload right after opening a tab)', () => {
    const f = fakeApi();
    const ws = new WorkspacesState();
    ws.init(f.api, { apiFor: () => f.api, saveDelayMs: 10_000 });
    ws.of(CHAT).open({ kind: 'file', path: 'a.ts' });
    expect(f.calls('uiState.set')).toEqual([]);
    ws.flush();
    expect(f.calls('uiState.set')).toHaveLength(1);
    // Nothing waits any more.
    ws.flush();
    expect(f.calls('uiState.set')).toHaveLength(1);
  });

  it('a chat with only its chat tab is not stored', async () => {
    const { ws, calls } = make();
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'a.ts' });
    await flush();
    await w.close(a);
    await flush();
    expect(calls('uiState.set').at(-1)).toEqual({ key: WORKSPACES_KEY, value: {} });
  });

  it('restores them, skipping what is not a tab', async () => {
    const { ws } = make(true, {
      [CHAT]: {
        tabs: [
          { kind: 'file', path: 'src/a.ts' },
          { kind: 'diff', path: 'src/a.ts', source: 'edited' },
          { kind: 'file' },
          { kind: 'weird', path: 'x' },
          { kind: 'diff', path: 'y', source: 'nope' },
        ],
        active: 'file:src/a.ts',
        split: { tabs: ['chat', 'file:src/a.ts'], sizes: [0.5, 0.5] },
      },
      broken: 3,
    });
    await ws.restore();
    const w = ws.of(CHAT);
    expect(w.tabs).toEqual([
      { id: 'chat', kind: 'chat' },
      { id: 'file:src/a.ts', kind: 'file', path: 'src/a.ts' },
      { id: 'diff:edited:src/a.ts', kind: 'diff', path: 'src/a.ts', source: 'edited' },
    ]);
    expect(w.active).toBe('file:src/a.ts');
    // #119's split: a row of groups, the focused tab's group taking the rest.
    expect(w.layout.groups.map((g) => g.tabs.map((t) => t.id))).toEqual([
      ['chat'],
      ['file:src/a.ts', 'diff:edited:src/a.ts'],
    ]);
    expect(ws.restored).toBe(true);
  });

  it('restores a process tab; one missing its key, name or a good entry is dropped', async () => {
    const entry = { kind: 'script', file: 'package.json', name: 'dev' };
    const { ws } = make(true, {
      [CHAT]: {
        tabs: [
          { kind: 'process', key: 'k1', name: 'dev', folder: 'app', entry },
          { kind: 'process', name: 'dev', folder: '', entry },
          { kind: 'process', key: 'k3', folder: '', entry },
          { kind: 'process', key: 'k4', name: 'x', folder: '', entry: { kind: 'script' } },
          { kind: 'process', key: 'k5', name: 'y', folder: 3, entry },
        ],
        active: 'process:k1',
        split: null,
      },
    });
    await ws.restore();
    const w = ws.of(CHAT);
    expect(w.tabs).toEqual([
      { id: 'chat', kind: 'chat' },
      { id: 'process:k1', kind: 'process', key: 'k1', name: 'dev', folder: 'app', entry },
    ]);
    expect(w.active).toBe('process:k1');
    expect(w.stored()?.tabs).toEqual([
      { kind: 'process', key: 'k1', name: 'dev', folder: 'app', entry },
    ]);
  });

  it('a process tab has no path: renames, watches and deletes pass it by', () => {
    const { ws } = make();
    const w = ws.of(CHAT);
    const entry = { kind: 'saved', id: 'c1' } as const;
    const id = w.open({ kind: 'process', key: 'k1', name: 'dev', folder: '', entry });
    expect(id).toBe('process:k1');
    w.open({ kind: 'file', path: 'a.ts' });
    expect(w.paths()).toEqual(['a.ts']);
    expect(w.movePaths('', 'moved')).not.toHaveProperty('blocked');
    w.closePaths('');
    expect(w.tabs.map((t) => t.id)).toContain('process:k1');
  });

  it('an active tab that is gone falls back to the chat', async () => {
    const { ws } = make(true, {
      [CHAT]: { tabs: [{ kind: 'file', path: 'a.ts' }], active: 'file:gone.ts', split: null },
    });
    await ws.restore();
    expect(ws.of(CHAT).active).toBe('chat');
  });

  it('drops the chats that are gone (their tab closed) and saves that', async () => {
    const { ws, calls } = make();
    ws.of(CHAT).open({ kind: 'file', path: 'a.ts' });
    ws.of(OTHER).open({ kind: 'file', path: 'b.ts' });
    await flush();
    ws.keep([OTHER]);
    await flush();
    expect(Object.keys(calls('uiState.set').at(-1)!.value as object)).toEqual([OTHER]);
    expect(ws.of(CHAT).tabs).toHaveLength(1);
  });
});

describe('the side panel, per chat', () => {
  it('a chat with no choice follows the last one; a choice is its own', () => {
    const { ws } = make();
    expect(ws.panelOf(CHAT, 'files')).toBe('files');
    expect(ws.panelOf(CHAT, 'activity')).toBe('activity');
    ws.setPanel(CHAT, null);
    expect(ws.panelOf(CHAT, 'activity')).toBeNull();
    expect(ws.panelOf(OTHER, 'activity')).toBe('activity');
  });

  it('a choice gives the other chats on screen with none a copy of the old one, and only them', async () => {
    const { ws, calls } = make();
    ws.setPanel('pc/s9', 'activity');
    // s1 chooses Files while s2 and s9 are on screen beside it and s3 is behind a tab.
    ws.setPanel(CHAT, 'files', { last: 'activity', shown: [CHAT, OTHER, 'pc/s9'] });
    expect(ws.panelOf(CHAT, 'files')).toBe('files');
    expect(ws.panelOf(OTHER, 'files')).toBe('activity');
    // A chat with a choice keeps it.
    ws.setPanel('pc/s9', null);
    ws.setPanel(CHAT, 'activity', { last: 'files', shown: [CHAT, 'pc/s9'] });
    expect(ws.panelOf('pc/s9', 'activity')).toBeNull();
    // Not on screen: it follows the last choice.
    expect(ws.panelOf('pc/s3', 'files')).toBe('files');
    expect(ws.panelOf('pc/s3', null)).toBeNull();
    await flush();
    const value = calls('uiState.set').at(-1)!.value as Record<string, { panel?: unknown }>;
    expect(value[OTHER]).toMatchObject({ tabs: [], panel: 'activity' });
    expect(value['pc/s3']).toBeUndefined();
  });

  it('is stored with the tabs, also for a chat with only its chat tab, and restored', async () => {
    const { ws, calls } = make();
    ws.setPanel(CHAT, 'files');
    ws.of(OTHER).open({ kind: 'file', path: 'a.ts' });
    ws.setPanel(OTHER, null);
    await flush();
    const value = calls('uiState.set').at(-1)!.value as Record<string, { panel?: unknown }>;
    expect(value[CHAT]).toMatchObject({ tabs: [], panel: 'files' });
    expect(value[OTHER]).toMatchObject({ tabs: [{ kind: 'file', path: 'a.ts' }], panel: null });

    const again = make(true, { ...value, 'pc/s3': { tabs: [], panel: 'weird' } });
    await again.ws.restore();
    expect(again.ws.panelOf(CHAT, 'activity')).toBe('files');
    expect(again.ws.panelOf(OTHER, 'activity')).toBeNull();
    expect(again.ws.of(OTHER).tabs.map((t) => t.kind)).toEqual(['chat', 'file']);
    // A damaged entry is no choice.
    expect(again.ws.panelOf('pc/s3', 'activity')).toBe('activity');
  });

  it('a chat moved to another machine keeps its panel', async () => {
    const { ws } = make();
    ws.setPanel(CHAT, 'files');
    ws.retarget(CHAT, 'mac/s1');
    expect(ws.panelOf('mac/s1', 'activity')).toBe('files');
    // Also where it already had tabs.
    ws.of('pc/s2').open({ kind: 'file', path: 'a.ts' });
    ws.setPanel('pc/s2', null);
    ws.of('mac/s2').open({ kind: 'file', path: 'b.ts' });
    ws.setPanel('mac/s2', 'activity');
    ws.retarget('pc/s2', 'mac/s2');
    expect(ws.panelOf('mac/s2', 'activity')).toBeNull();
  });
});

describe('watching the open files', () => {
  it('watches the paths of the file and diff tabs, once each, and again after a reconnect', async () => {
    const { ws, calls, reopen } = make();
    const w = ws.of(CHAT);
    w.open({ kind: 'file', path: 'a.ts' });
    w.open({ kind: 'diff', path: 'a.ts', source: 'edited' });
    w.open({ kind: 'diff', path: 'b.ts', source: 'sinceStart' });
    await flush();
    expect(calls('files.watch').at(-1)).toEqual({ sessionId: 's1', paths: ['a.ts', 'b.ts'] });
    const sent = calls('files.watch').length;
    reopen();
    await flush();
    expect(calls('files.watch')).toHaveLength(sent + 1);
    await w.closeOthers('chat');
    await flush();
    expect(calls('files.watch').at(-1)).toEqual({ sessionId: 's1', paths: [] });
  });

  it('watches again when the service let go of the chat (ended, archived, back from the archive)', async () => {
    const { ws, calls, emit } = make();
    const w = ws.of(CHAT);
    w.open({ kind: 'file', path: 'a.ts' });
    ws.of(OTHER);
    await flush();
    const sent = calls('files.watch').length;
    emit('sessions.changed', { sessionIds: ['s1', 's2'] });
    await flush();
    // Once, for the chat with open files only.
    expect(calls('files.watch').slice(sent)).toEqual([{ sessionId: 's1', paths: ['a.ts'] }]);
    emit('sessions.changed', { sessionIds: ['s9'] });
    await flush();
    expect(calls('files.watch')).toHaveLength(sent + 1);
  });

  it('watches again when the chat is live again (a reply after it ended)', async () => {
    const { ws, calls, emit } = make();
    const w = ws.of(CHAT);
    w.open({ kind: 'file', path: 'a.ts' });
    await flush();
    const sent = calls('files.watch').length;
    const status = (s: string) => emit('chat.status', { sessionId: 's1', seq: 1, status: s });
    status('working');
    await flush();
    expect(calls('files.watch')).toHaveLength(sent + 1);
    // Still working: nothing new to say.
    status('working');
    await flush();
    expect(calls('files.watch')).toHaveLength(sent + 1);
    status('idle');
    status('working');
    await flush();
    expect(calls('files.watch')).toHaveLength(sent + 2);
    expect(calls('files.watch').at(-1)).toEqual({ sessionId: 's1', paths: ['a.ts'] });
  });

  it('a chat moved to another machine watches its open files there', async () => {
    const pc = fakeApi();
    const mac = fakeApi();
    const ws = new WorkspacesState();
    ws.init(pc.api, {
      apiFor: (id) => (id === 'mac' ? mac.api : pc.api),
      supports: () => true,
      saveDelayMs: 0,
    });
    ws.of('pc/s1').open({ kind: 'file', path: 'src/a.ts' });
    await flush();
    ws.retarget('pc/s1', 'mac/s1');
    await flush();
    expect(mac.calls('files.watch')).toEqual([{ sessionId: 's1', paths: ['src/a.ts'] }]);
    expect(ws.find('mac/s1')?.tabs.map((t) => t.kind)).toEqual(['chat', 'file']);
  });

  it('tabs of a machine that is away are watched once it connects', async () => {
    const local = fakeApi();
    const mac = fakeApi();
    let macOn = false;
    const ws = new WorkspacesState();
    ws.init(local.api, {
      apiFor: (id) => (id === 'mac' ? (macOn ? mac.api : null) : local.api),
      clientFor: (id) => (id === 'mac' ? mac.api : local.api),
      supports: (id) => id !== 'mac' || macOn,
      saveDelayMs: 0,
    });
    ws.of('mac/s1').open({ kind: 'file', path: 'src/a.ts' });
    await flush();
    expect(mac.calls('files.watch')).toEqual([]);
    macOn = true;
    mac.reopen();
    await flush();
    expect(mac.calls('files.watch')).toEqual([{ sessionId: 's1', paths: ['src/a.ts'] }]);
    // Nothing new to say on the next change of another tab's order.
    ws.of('mac/s1').open({ kind: 'file', path: 'src/a.ts' });
    await flush();
    expect(mac.calls('files.watch')).toHaveLength(1);
  });

  /** A workspace on `mac`, which is away until `connect()`; `mac.files` holds its project. */
  const away = () => {
    const local = fakeApi();
    const mac = fakeApi({
      'files.baseline': () => ({ kind: 'text', content: 'base\n', eol: 'lf', lossy: false }),
    });
    let macOn = false;
    const ws = new WorkspacesState();
    ws.init(local.api, {
      apiFor: (id) => (id === 'mac' ? (macOn ? mac.api : null) : local.api),
      clientFor: (id) => (id === 'mac' ? mac.api : local.api),
      supports: (id) => id !== 'mac' || macOn,
      saveDelayMs: 0,
    });
    const connect = () => {
      macOn = true;
      mac.reopen();
    };
    const disconnect = () => void (macOn = false);
    return { ws, mac, connect, disconnect, w: ws.of('mac/s1') };
  };

  it('restored tabs of a machine that was away read their files once it connects', async () => {
    const { w, mac, connect } = away();
    mac.files.set('src/a.ts', 'one\n');
    const doc = w.doc(w.open({ kind: 'file', path: 'src/a.ts' }))!;
    const diff = w.diff(w.open({ kind: 'diff', path: 'src/a.ts', source: 'edited' }))!;
    await doc.load();
    await diff.load();
    expect(doc.status).toBe('error');
    expect(doc.error?.code).toBe(UNREACHABLE);
    expect(diff.status).toBe('error');
    connect();
    await vi.waitFor(() => expect(doc.status).toBe('ready'));
    expect(String(doc.text)).toBe('one\n');
    await vi.waitFor(() => expect(diff.status).toBe('ready'));
    expect(diff.after).toBe('one\n');
  });

  it('after a reconnect, open files are checked: a clean one shows the newer file, edits stay with the bar', async () => {
    const { w, mac, connect, disconnect } = away();
    mac.files.set('a.ts', 'one\n');
    mac.files.set('b.ts', 'one\n');
    connect();
    const clean = w.doc(w.open({ kind: 'file', path: 'a.ts' }))!;
    const edited = w.doc(w.open({ kind: 'file', path: 'b.ts' }))!;
    await clean.load();
    await edited.load();
    edited.edit('mine\n');
    // Changed while the machine was away (no notice came).
    disconnect();
    mac.change('a.ts', 'two\n');
    mac.change('b.ts', 'two\n');
    connect();
    await vi.waitFor(() => expect(String(clean.text)).toBe('two\n'));
    await vi.waitFor(() => expect(edited.disk).toBe('changed'));
    expect(String(edited.text)).toBe('mine\n');
    expect(edited.dirty).toBe(true);
  });

  it('a chat moved where it already has tabs keeps those (and their edits), and adds its own', async () => {
    const { ws } = make();
    const there = ws.of('mac/s1');
    const kept = there.open({ kind: 'file', path: 'b.ts' });
    there.doc(kept)!.edit('mine\n');
    const here = ws.of('pc/s1');
    here.open({ kind: 'file', path: 'b.ts' });
    const a = here.open({ kind: 'file', path: 'a.ts' });
    ws.retarget('pc/s1', 'mac/s1');
    const moved = ws.find('mac/s1')!;
    expect(moved.tabs.map((t) => t.id)).toEqual(['chat', kept, a]);
    expect(moved.layout.groups).toHaveLength(1);
    expect(moved.active).toBe(a);
    expect(moved.doc(kept)?.dirty).toBe(true);
    expect(ws.find('pc/s1')).toBeUndefined();
  });

  it('a change on disk reaches the open file of that chat', async () => {
    const { ws, files, change, emit } = make();
    files.set('a.ts', 'one\n');
    const w = ws.of(CHAT);
    const a = w.open({ kind: 'file', path: 'a.ts' });
    const doc = w.doc(a)!;
    await doc.load();
    const version = change('a.ts', 'two\n');
    emit('files.changed', { sessionId: 's1', path: 'a.ts', version });
    await vi.waitFor(() => expect(String(doc.text)).toBe('two\n'));
    // Another chat's file of the same name is not this one.
    change('a.ts', 'three\n');
    emit('files.changed', { sessionId: 's9', path: 'a.ts', version: 'v9' });
    await flush();
    expect(String(doc.text)).toBe('two\n');
  });
});

describe('tab labels', () => {
  it('names a tab by its file, with as much folder as tells two of a name apart', () => {
    const labels = tabLabels(['src/a.ts', 'lib/a.ts', 'src/x/b.ts', 'src/y/b.ts', 'c.ts', 'c.ts']);
    expect(Object.fromEntries(labels)).toEqual({
      'src/a.ts': 'src/a.ts',
      'lib/a.ts': 'lib/a.ts',
      'src/x/b.ts': 'x/b.ts',
      'src/y/b.ts': 'y/b.ts',
      'c.ts': 'c.ts',
    });
  });
});

describe('quitting with unsaved files', () => {
  it('nothing unsaved: quits without a question', () => {
    const { ws, ask } = make();
    ws.of(CHAT).open({ kind: 'file', path: 'a.ts' });
    expect(ws.confirmQuit()).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks first, naming the files; No keeps the app', async () => {
    const { ws, ask } = make(false);
    const w = ws.of(CHAT);
    w.doc(w.open({ kind: 'file', path: 'src/a.ts' }))!.edit('mine\n');
    expect(await ws.confirmQuit()).toBe(false);
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Quit with unsaved files?',
        description: 'Your changes to a.ts will be lost.',
        confirmLabel: 'Quit without saving',
      }),
    );
    expect(await ws.confirmQuit('update')).toBe(false);
    expect(ask).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Update with unsaved files?' }),
    );
    expect(ws.unsavedNames()).toEqual(['a.ts']);
  });

  it("the tray's Quit: heard at once, the window shown only to ask, quit only on yes", async () => {
    const log: string[] = [];
    const heard = async (ask: boolean) => void log.push(`heard ask=${ask}`);
    const quit = async () => void log.push('quit');
    await answerQuit(() => true, heard, quit);
    expect(log).toEqual(['heard ask=false', 'quit']);
    log.length = 0;
    await answerQuit(async () => false, heard, quit);
    expect(log).toEqual(['heard ask=true']);
    log.length = 0;
    await answerQuit(async () => true, heard, quit);
    expect(log).toEqual(['heard ask=true', 'quit']);
  });
});
