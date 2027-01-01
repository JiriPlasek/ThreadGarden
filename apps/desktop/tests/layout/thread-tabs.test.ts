import { describe, expect, it, vi } from 'vitest';
import { TabsState } from '../../src/lib/state/tabs.svelte';
import { WorkspacesState } from '../../src/lib/state/workspaces.svelte';
import { fakeApi } from '../files/fake-api';

const child = (sessionId: string, machineId = 'pc') => ({ machineId, sessionId });
const top = (tabs: TabsState) => tabs.layout.tabs.map((t) => t.id);

describe('thread tabs inside a coordinator', () => {
  it('opens the coordinator once and shows the selected child to the chat stores', () => {
    const tabs = new TabsState();
    const machine = tabs.on(() => 'pc');
    const sync = vi.fn(() => machine.shown);
    tabs.subscribe(sync);
    tabs.openThread(child('a'), 'lead');
    tabs.openThread(child('b'), 'lead');
    tabs.openThread(child('a'), 'lead');
    expect(top(tabs)).toEqual(['pc/lead']);
    expect(tabs.layout.active).toBe('pc/lead');
    expect(tabs.open.sort()).toEqual(['pc/a', 'pc/b', 'pc/lead']);
    expect(tabs.active).toBe('pc/a');
    expect(tabs.shown).toEqual(['pc/a']);
    expect(machine.active).toBe('a');
    expect(machine.open.sort()).toEqual(['a', 'b', 'lead']);
    expect(sync).toHaveLastReturnedWith(['a']);
  });

  it('keeps the selection on top-level tab switches and returns to Chat on explicit open', () => {
    const tabs = new TabsState();
    tabs.openThread(child('a'), 'lead');
    tabs.openTab('pc/other');
    tabs.activate('pc/lead');
    expect(tabs.active).toBe('pc/a');
    tabs.openTab('pc/lead');
    expect(tabs.active).toBe('pc/lead');
    expect(tabs.shown).toEqual(['pc/lead']);
    expect(tabs.open).toContain('pc/a');
    expect(top(tabs)).toEqual(['pc/lead', 'pc/other']);
  });

  it('keeps identically named threads on two machines independent in split panes', () => {
    const tabs = new TabsState();
    tabs.openThread(child('a'), 'lead');
    tabs.openThread(child('a', 'remote'), 'lead');
    tabs.splitTab('remote/lead', 'right');
    expect(tabs.shown).toEqual(['pc/a', 'remote/a']);
    expect(tabs.inUnfocusedPane('pc/a')).toBe(true);
    expect(tabs.inUnfocusedPane('remote/a')).toBe(false);
    tabs.close('remote/a');
    expect(tabs.active).toBe('remote/lead');
    expect(tabs.shown).toEqual(['pc/a', 'remote/lead']);
    expect(tabs.open).toContain('pc/a');
    tabs.closeMachine('pc');
    expect(tabs.open).toEqual(['remote/lead']);
  });

  it('checks just the child being closed and keeps its siblings open', () => {
    const tabs = new TabsState();
    tabs.openThread(child('a'), 'lead');
    tabs.openThread(child('b'), 'lead');
    const guard = vi.fn(() => false);
    tabs.setGuard(guard);
    tabs.close('pc/a');
    expect(guard).toHaveBeenCalledWith(['pc/a']);
    expect(tabs.open).toContain('pc/a');
    guard.mockReturnValue(true);
    tabs.close('pc/a');
    expect(tabs.active).toBe('pc/b');
    expect(tabs.open.sort()).toEqual(['pc/b', 'pc/lead']);
    tabs.close('pc/b');
    expect(tabs.active).toBe('pc/lead');
    expect(tabs.open).toEqual(['pc/lead']);
  });

  it('checks every child workspace before closing the coordinator', () => {
    const tabs = new TabsState();
    tabs.openTab('pc/other');
    tabs.openThread(child('a'), 'lead');
    tabs.openThread(child('b'), 'lead');
    const checked: string[][] = [];
    tabs.setGuard((keys) => {
      checked.push([...keys].sort());
      return false;
    });
    tabs.close('pc/lead');
    expect(checked).toEqual([['pc/a', 'pc/b', 'pc/lead']]);
    expect(tabs.active).toBe('pc/b');
    tabs.setGuard(() => true);
    tabs.close('pc/lead');
    expect(tabs.open).toEqual(['pc/other']);
    tabs.openTab('pc/lead');
    expect(tabs.open).toEqual(['pc/other', 'pc/lead']);
  });

  it('restores children and the selection without promoting them to top-level tabs', async () => {
    const store = new Map<string, unknown>();
    const { api } = fakeApi({
      'uiState.get': ({ key }) => ({ value: store.get(String(key)) ?? null }),
      'uiState.set': ({ key, value }) => {
        store.set(String(key), JSON.parse(JSON.stringify(value)));
        return {};
      },
    });
    const tabs = new TabsState();
    tabs.init(api);
    await tabs.restore();
    tabs.openThread(child('a'), 'lead');
    tabs.openThread(child('b'), 'lead');
    tabs.openThread(child('a'), 'lead');
    const restored = new TabsState();
    restored.init(api);
    await restored.restore();
    expect(top(restored)).toEqual(['pc/lead']);
    expect(restored.open).toEqual(tabs.open);
    expect(restored.active).toBe('pc/a');
    expect(restored.shown).toEqual(['pc/a']);
  });

  it('moves a previously open child under its coordinator without losing an edited file', () => {
    const { api } = fakeApi();
    const ask = vi.fn(async () => false);
    const ws = new WorkspacesState();
    ws.init(api, { apiFor: () => api, supports: () => true, ask, saveDelayMs: 0 });
    const tabs = new TabsState();
    tabs.setGuard(ws.guardChats, ws.retarget);
    // Workspaces are pruned on every change, including intermediate ones.
    tabs.subscribe(() => ws.keep(tabs.open));
    tabs.openTab('pc/a');
    const w = ws.of('pc/a');
    const id = w.open({ kind: 'file', path: 'a.ts' });
    w.doc(id)!.edit('unsaved\n');
    tabs.openThread(child('a'), 'lead');
    expect(top(tabs)).toEqual(['pc/lead']);
    expect(tabs.active).toBe('pc/a');
    expect(ask).not.toHaveBeenCalled();
    expect(ws.find('pc/a')?.doc(id)?.text).toBe('unsaved\n');
    expect(ws.unsaved(['pc/lead'])).toHaveLength(0);
  });
});
