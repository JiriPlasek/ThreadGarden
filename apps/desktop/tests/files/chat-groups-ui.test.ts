import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TabsBar from '../../src/lib/components/layout/TabsBar.svelte';
import { CHAT_TAB } from '../../src/lib/state/workspaces.svelte';
import { KEY, SID, openFile, openPanel, renderChat, row, typeInto } from './chat-harness';
import { editors, resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

/** A chat's own tabs in editor groups (editor groups spec §1, inside a chat). */

const README = 'file:README.md';
const A = 'file:src/a.ts';

/** Each group's tab row, in order. */
const rows = () => screen.getAllByRole('tablist', { name: /^Chat and files/ });
const idsIn = (r: HTMLElement) =>
  [...r.querySelectorAll<HTMLElement>('[data-workspace-tab]')].map((t) => t.dataset.workspaceTab);
/** The groups' panels (hidden ones too: a group is kept, hidden, when there is no room). */
const panels = () =>
  screen
    .queryAllByRole('tabpanel', { hidden: true })
    .filter((p) => p.closest('[data-layout-group]') !== null);
const labels = () => panels().map((p) => p.getAttribute('aria-label'));
const composerIn = (el: HTMLElement) => within(el).getByRole('textbox', { name: /^Message/ });
/** The live editor of `path`. */
const editorOf = (path: string) =>
  waitFor(() => {
    const ed = editors.filter((e) => !e.destroyed && e.options.path === path).at(-1);
    expect(ed).toBeTruthy();
    return ed!;
  });
const key = (k: Partial<KeyboardEventInit>) => fireEvent.keyDown(window, k);

/** The chat with README.md (and maybe more) open, and the window's tab keys heard. */
const withReadme = async (more: string[] = []) => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const env = await renderChat();
  render(TabsBar, { context: env.context });
  await openPanel(user);
  for (const path of more) await openFile(user, path);
  await openFile(user, 'README.md');
  return { ...env, user };
};

beforeEach(() => resetFakes());

describe('keys for the chat’s groups', () => {
  it('Ctrl+\\ splits the tab in front to the right; Ctrl+Alt+Left takes it back', async () => {
    const { workspace } = await withReadme(['src/a.ts']);
    expect(rows()).toHaveLength(1);
    await key({ key: '\\', code: 'Backslash', ctrlKey: true });
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(idsIn(rows()[0]!)).toEqual([CHAT_TAB, A]);
    expect(idsIn(rows()[1]!)).toEqual([README]);
    expect(labels()).toEqual(['src/a.ts', 'README.md']);
    expect(workspace.active).toBe(README);
    expect(screen.getAllByRole('separator', { name: 'Resize groups' })).toHaveLength(1);

    await key({ key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true, altKey: true });
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(idsIn(rows()[0]!)).toEqual([CHAT_TAB, A, README]);
    expect(workspace.active).toBe(README);
  });

  it('Ctrl+Alt+Right makes a group on the right; Ctrl+1 and Ctrl+2 focus each', async () => {
    const { workspace } = await withReadme();
    await key({ key: 'ArrowRight', code: 'ArrowRight', ctrlKey: true, altKey: true });
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(idsIn(rows()[1]!)).toEqual([README]);

    await key({ key: '1', code: 'Digit1', ctrlKey: true });
    expect(workspace.active).toBe(CHAT_TAB);
    await waitFor(() => expect(panels()[0]!.dataset.focused).toBe('true'));
    await key({ key: '2', code: 'Digit2', ctrlKey: true });
    expect(workspace.active).toBe(README);
    await waitFor(() => expect(panels()[1]!.dataset.focused).toBe('true'));
    // No third group: nothing happens.
    await key({ key: '3', code: 'Digit3', ctrlKey: true });
    expect(workspace.active).toBe(README);
    // Czech QWERTZ: the 1 key gives '+'; the key's place counts.
    await key({ key: '+', code: 'Digit1', ctrlKey: true });
    expect(workspace.active).toBe(CHAT_TAB);
  });

  it('the Split right button in a group’s row splits its tab in front', async () => {
    const { user } = await withReadme();
    await user.click(
      within(rows()[0]!.parentElement!).getByRole('button', { name: 'Split right' }),
    );
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(idsIn(rows()[1]!)).toEqual([README]);
  });
});

describe('the chat in a group', () => {
  it('is made once: its composer survives splits, moves and the groups going', async () => {
    const { workspace, user } = await withReadme(['src/a.ts']);
    workspace.activate(CHAT_TAB);
    const box = await screen.findByRole('textbox', { name: /^Message/ });
    await user.click(box);
    await user.keyboard('half typed');

    workspace.splitTab(README, 'right');
    await waitFor(() => expect(panels()).toHaveLength(2));
    workspace.activate(CHAT_TAB);
    await waitFor(() => expect(labels()).toEqual(['Chat', 'README.md']));
    expect(composerIn(panels()[0]!)).toBe(box);

    // The chat moves to the other group and down: the same element each time.
    workspace.moveToGroup(CHAT_TAB, workspace.layout.groupOf(README)!);
    await waitFor(() => expect(labels()).toEqual(['src/a.ts', 'Chat']));
    expect(composerIn(panels()[1]!)).toBe(box);
    workspace.splitTab(CHAT_TAB, 'bottom');
    await waitFor(() => expect(labels()).toEqual(['src/a.ts', 'README.md', 'Chat']));
    expect(composerIn(panels()[2]!)).toBe(box);

    // Back to one group.
    workspace.moveToGroup(A, workspace.layout.groupOf(CHAT_TAB)!);
    workspace.moveToGroup(README, workspace.layout.groupOf(CHAT_TAB)!);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(screen.getByRole('textbox', { name: /^Message/, hidden: true })).toBe(box);
    expect(box.textContent).toContain('half typed');
  });

  it('working in it focuses its group; the file group keeps its editor and edits', async () => {
    const { user, workspace } = await withReadme();
    workspace.splitTab(README, 'right');
    await waitFor(() => expect(panels()).toHaveLength(2));
    const ed = await editorOf('README.md');
    typeInto(ed.textarea, '# Mine\n');
    await waitFor(() => expect(workspace.dirty(README)).toBe(true));

    await user.click(composerIn(panels()[0]!));
    expect(workspace.active).toBe(CHAT_TAB);
    await waitFor(() => expect(panels()[0]!.dataset.focused).toBe('true'));
    expect(ed.destroyed).toBe(false);
    expect(workspace.dirty(README)).toBe(true);

    await user.click(ed.textarea);
    expect(workspace.active).toBe(README);
  });

  it('a file from the Files panel opens in the last file group, not over the chat', async () => {
    const { user, workspace } = await withReadme();
    workspace.splitTab(README, 'right');
    await waitFor(() => expect(rows()).toHaveLength(2));
    await user.click(composerIn(panels()[0]!));
    await user.click(row('src'));
    await waitFor(() => expect(row('a.ts')).toBeTruthy());
    await user.click(row('a.ts'));
    await waitFor(() => expect(idsIn(rows()[1]!)).toEqual([README, A]));
    expect(idsIn(rows()[0]!)).toEqual([CHAT_TAB]);
    expect(labels()).toEqual(['Chat', 'src/a.ts']);
  });

  it('lines asked for from the chat are shown once by the file’s editor', async () => {
    const { workspace } = await withReadme();
    workspace.splitTab(README, 'right');
    await waitFor(() => expect(panels()).toHaveLength(2));
    workspace.activate(CHAT_TAB);
    workspace.openFromChat({ kind: 'file', path: 'src/a.ts' }, { line: 3, endLine: 5 });
    await waitFor(() => expect(labels()).toEqual(['Chat', 'src/a.ts']));
    const ed = await editorOf('src/a.ts');
    await waitFor(() => expect(ed.revealed).toEqual([{ from: 3, to: 5 }]));
    // Moved to another group (its editor made again): not asked again.
    workspace.moveToGroup(A, workspace.layout.groupOf(CHAT_TAB)!);
    await waitFor(() => expect(labels()).toEqual(['src/a.ts', 'README.md']));
    const again = await editorOf('src/a.ts');
    expect(again).not.toBe(ed);
    expect(again.revealed).toEqual([]);
  });

  it("Esc in a file group does not stop the chat's turn; in the chat it does", async () => {
    const { workspace, server } = await withReadme();
    server.handlers['chat.interrupt'] = () => ({});
    workspace.splitTab(README, 'right');
    await waitFor(() => expect(panels()).toHaveLength(2));
    server.push('chat.status', { sessionId: SID, seq: 2, status: 'working' });
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Stop/ }).length).toBe(1));

    await fireEvent.keyDown((await editorOf('README.md')).textarea, { key: 'Escape' });
    await new Promise((r) => setTimeout(r, 20));
    expect(server.calls('chat.interrupt')).toHaveLength(0);

    await fireEvent.keyDown(composerIn(panels()[0]!), { key: 'Escape' });
    await waitFor(() => expect(server.calls('chat.interrupt')).toHaveLength(1));
  });
});

describe('closing and saving in groups', () => {
  it("Ctrl+W closes the focused group's file; with the chat focused, the chat's tab", async () => {
    const { workspace, app } = await withReadme();
    workspace.splitTab(README, 'right');
    await waitFor(() => expect(panels()).toHaveLength(2));

    await key({ key: 'w', ctrlKey: true });
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toEqual([CHAT_TAB]));
    expect(workspace.layout.groups).toHaveLength(1);
    expect(app.tabs.open).toEqual([KEY]);

    workspace.open({ kind: 'file', path: 'README.md' });
    workspace.splitTab(README, 'right');
    workspace.activate(CHAT_TAB);
    await key({ key: 'w', ctrlKey: true });
    await waitFor(() => expect(app.tabs.open).toEqual([]));
  });

  it("Ctrl+Tab with a file in front goes through its group's tabs", async () => {
    const { workspace } = await withReadme(['src/a.ts']);
    // Chat and a.ts left; README.md right, then a.ts in front on the left.
    workspace.splitTab(README, 'right');
    workspace.activate(A);
    await key({ key: 'Tab', ctrlKey: true });
    expect(workspace.active).toBe(CHAT_TAB);
  });

  it('cycles between a file and a subthread and closes only the subthread', async () => {
    const { app, workspace } = await withReadme();
    const { machineId, sessionId } = workspace;
    const thread = { machineId, sessionId: 'thread-1' };
    app.tabs.openThread(thread, sessionId);
    await key({ key: 'Tab', ctrlKey: true, shiftKey: true });
    expect(app.tabs.active).toBe(KEY);
    expect(workspace.active).toBe(README);
    await key({ key: 'Tab', ctrlKey: true });
    expect(app.tabs.active).toBe(app.tabs.keyOf(thread));
    await key({ key: 'w', ctrlKey: true });
    expect(app.tabs.open).toEqual([KEY]);
    expect(workspace.active).toBe(README);
  });

  it("Ctrl+S saves the focused group's file only", async () => {
    const { server, workspace } = await withReadme(['src/a.ts']);
    workspace.splitTab(README, 'right');
    const readme = await editorOf('README.md');
    workspace.activate(A);
    const a = await editorOf('src/a.ts');
    typeInto(readme.textarea, '# Mine\n');
    typeInto(a.textarea, 'export const a = 2;\n');
    workspace.activate(A);
    await key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(server.calls('files.write')).toHaveLength(1);
    expect(server.calls('files.write')[0]!.params).toMatchObject({ path: 'src/a.ts' });
    expect(workspace.dirty(README)).toBe(true);
  });

  it('closing a chat tab with unsaved files in another group asks first', async () => {
    const { workspace, app } = await withReadme();
    workspace.splitTab(README, 'right');
    typeInto((await editorOf('README.md')).textarea, '# Mine\n');
    await waitFor(() => expect(workspace.dirty(README)).toBe(true));
    workspace.activate(CHAT_TAB);
    await key({ key: 'w', ctrlKey: true });
    const ask = await screen.findByRole('alertdialog');
    expect(ask.textContent).toContain('Close this chat with unsaved files?');
    await userEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(app.tabs.open).toEqual([KEY]);
  });
});
