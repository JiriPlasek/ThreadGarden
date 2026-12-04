import { describe, expect, it, vi } from 'vitest';
import { TabsState } from '../../src/lib/state/tabs.svelte';
import { WorkspacesState } from '../../src/lib/state/workspaces.svelte';
import { fakeApi } from './fake-api';

/**
 * Closing chat tabs whose files have unsaved edits (`TabsState`'s guard, as
 * `wireWorkspaces` sets it): asked once, for every way chat tabs close.
 */
const make = (answer: boolean) => {
  const f = fakeApi();
  const ws = new WorkspacesState();
  const ask = vi.fn(async () => answer);
  ws.init(f.api, { apiFor: () => f.api, supports: () => true, ask, saveDelayMs: 0 });
  const tabs = new TabsState();
  tabs.setGuard(ws.guardChats, ws.retarget);
  for (const id of ['s1', 's2', 's3']) tabs.openTab(id);
  /** `s2` has a.ts open with an edit. */
  const w = ws.of('local/s2');
  w.doc(w.open({ kind: 'file', path: 'a.ts' }))!.edit('mine\n');
  return { tabs, ask };
};

const settle = () => new Promise((r) => setTimeout(r, 0));
const ALL = ['local/s1', 'local/s2', 'local/s3'];

describe('closing chat tabs with unsaved files', () => {
  it('a chat without unsaved files closes at once', () => {
    const { tabs, ask } = make(false);
    tabs.close('s1');
    expect(tabs.open).toEqual(['local/s2', 'local/s3']);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([
    ['Close', (t: TabsState) => t.close('s2'), ['local/s1', 'local/s3']],
    ['Close others', (t: TabsState) => t.closeOthers('s1'), ['local/s1']],
    ['Close to the right', (t: TabsState) => t.closeToRight('s1'), ['local/s1']],
    ['Close all', (t: TabsState) => t.closeAll(), []],
    ['Close every chat', (t: TabsState) => t.closeChats(), []],
  ])('%s asks once; No keeps every tab, Yes closes them', async (_, close, after) => {
    const no = make(false);
    close(no.tabs);
    await settle();
    expect(no.ask).toHaveBeenCalledOnce();
    expect(no.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringMatching(/^Close (this chat|these chats) with unsaved files\?$/),
        description: 'Your changes to a.ts will be lost.',
        confirmLabel: 'Close without saving',
      }),
    );
    expect(no.tabs.open).toEqual(ALL);

    const yes = make(true);
    close(yes.tabs);
    await settle();
    expect(yes.tabs.open).toEqual(after);
  });

  it('closing others that are all saved asks nothing', () => {
    const { tabs, ask } = make(false);
    tabs.closeToRight('s2');
    expect(tabs.open).toEqual(['local/s1', 'local/s2']);
    expect(ask).not.toHaveBeenCalled();
  });
});
