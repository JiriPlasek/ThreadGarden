import { FILES_CAPABILITY } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { MachineEntry } from '../../src/lib/state/machines.svelte';
import { storedLayout } from '../../src/lib/state/layout.svelte';
import type { Scopes } from '../../src/lib/state/scope';
import { TabsState } from '../../src/lib/state/tabs.svelte';
import { WorkspacesState, wireWorkspaces } from '../../src/lib/state/workspaces.svelte';
import { fakeApi } from './fake-api';

const PC = { machineId: 'pc', sessionId: 's1' };
const MAC = { machineId: 'mac', sessionId: 's1' };

/**
 * Tabs and workspaces wired as `app.ts` wires them (`wireWorkspaces`, both
 * restored), with the chat `pc/s1` open: a move goes through `tabs.retarget`.
 */
const wired = async () => {
  const pc = fakeApi();
  const mac = fakeApi();
  const entry = (id: string) =>
    ({
      id,
      local: id === 'pc',
      status: 'on',
      info: { capabilities: [FILES_CAPABILITY] },
    }) as unknown as MachineEntry;
  const tabs = new TabsState();
  tabs.init(pc.api, { localMachineId: () => 'pc' });
  const ws = new WorkspacesState();
  wireWorkspaces(ws, {
    local: pc.api,
    tabs,
    scopes: { get: (id: string) => ({ api: id === 'mac' ? mac.api : pc.api }) } as unknown as Pick<
      Scopes,
      'get'
    >,
    machines: { get: entry, onAdded: () => () => {} },
  });
  await tabs.restore();
  await ws.restore();
  tabs.openTab(PC);
  return { pc, mac, tabs, ws };
};

describe('a chat moved to another machine (wired as the app runs it)', () => {
  it('keeps its file and diff tabs, its active tab and its groups', async () => {
    const { pc, tabs, ws } = await wired();
    pc.files.set('src/a.ts', 'one\n');
    const w = ws.of('pc/s1');
    const a = w.open({ kind: 'file', path: 'src/a.ts' });
    const d = w.open({ kind: 'diff', path: 'src/b.ts', source: 'edited' });
    w.splitTab(d, 'right');
    w.activate(a);
    const before = {
      tabs: w.tabs,
      active: w.active,
      layout: storedLayout(w.layout.root),
      focused: w.layout.focused,
    };

    tabs.retarget(PC, MAC);

    expect(tabs.open).toEqual(['mac/s1']);
    const moved = ws.find('mac/s1');
    expect(moved).toBeDefined();
    expect(moved!.tabs).toEqual(before.tabs);
    expect(moved!.active).toBe(before.active);
    expect(storedLayout(moved!.layout.root)).toEqual(before.layout);
    expect(moved!.layout.focused).toBe(before.focused);
    expect(ws.find('pc/s1')).toBeUndefined();
  });

  it('an old copy of the chat open there gives way, and the tabs still follow', async () => {
    const { tabs, ws } = await wired();
    tabs.openTab(MAC);
    const a = ws.of('pc/s1').open({ kind: 'file', path: 'src/a.ts' });
    tabs.retarget(PC, MAC);
    expect(tabs.open).toEqual(['mac/s1']);
    expect(ws.find('mac/s1')?.tabs.map((t) => t.id)).toEqual(['chat', a]);
  });

  /** `src/a.ts` open on pc with `mine\n` typed over `one\n`; `there`: the file on mac (null: none). */
  const edited = async (there: string | null) => {
    const env = await wired();
    env.pc.files.set('src/a.ts', 'one\n');
    // Another machine's copy has another version, even of the same text.
    if (there !== null) env.mac.change('src/a.ts', there);
    const w = env.ws.of('pc/s1');
    const id = w.open({ kind: 'file', path: 'src/a.ts' });
    const doc = w.doc(id)!;
    await doc.load();
    doc.edit('mine\n');
    env.tabs.retarget(PC, MAC);
    const moved = env.ws.find('mac/s1')!.doc(id)!;
    return { ...env, doc, moved };
  };

  it('its open files come along with their unsaved edits, and save on the new machine', async () => {
    const { pc, mac, doc, moved } = await edited('one\n');
    expect(moved).toBe(doc);
    expect(String(moved.text)).toBe('mine\n');
    expect(moved.dirty).toBe(true);
    // The same text there: no bar, and Save writes there.
    await vi.waitFor(() => expect(moved.version).toBe(mac.versionOf('src/a.ts')));
    expect(moved.disk).toBe('same');
    expect(await moved.save()).toBe(true);
    expect(mac.files.get('src/a.ts')).toBe('mine\n');
    expect(pc.calls('files.write')).toEqual([]);
    expect(moved.moved).toBe(false);
  });

  it('another text there: the bar says so, and Keep mine saves over it there', async () => {
    const { mac, moved, ws } = await edited('theirs\n');
    await vi.waitFor(() => expect(moved.disk).toBe('changed'));
    expect(moved.moved).toBe(true);
    expect(String(moved.text)).toBe('mine\n');
    // Save is checked: refused until the owner chose.
    expect(await moved.save()).toBe(false);
    expect(mac.files.get('src/a.ts')).toBe('theirs\n');
    await moved.keepMine();
    const saving = moved.save();
    await vi.waitFor(() => expect(ws.question?.title).toBe('Overwrite the file on disk?'));
    ws.answer(true);
    expect(await saving).toBe(true);
    expect(mac.files.get('src/a.ts')).toBe('mine\n');
  });

  it('no such file there: the tab says so, and Save creates it there', async () => {
    const { mac, moved, ws } = await edited(null);
    await vi.waitFor(() => expect(moved.disk).toBe('deleted'));
    expect(moved.moved).toBe(true);
    const saving = moved.save();
    await vi.waitFor(() => expect(ws.question?.title).toBe('Save a.ts again?'));
    ws.answer(true);
    expect(await saving).toBe(true);
    expect(mac.files.get('src/a.ts')).toBe('mine\n');
  });

  it('a file without edits shows the copy on the new machine', async () => {
    const { pc, mac, tabs, ws } = await wired();
    pc.files.set('src/a.ts', 'one\n');
    mac.change('src/a.ts', 'theirs\n');
    const w = ws.of('pc/s1');
    const id = w.open({ kind: 'file', path: 'src/a.ts' });
    await w.doc(id)!.load();
    tabs.retarget(PC, MAC);
    const moved = ws.find('mac/s1')!.doc(id)!;
    await vi.waitFor(() => expect(String(moved.text)).toBe('theirs\n'));
    expect(moved.dirty).toBe(false);
    expect(moved.disk).toBe('same');
  });
});
