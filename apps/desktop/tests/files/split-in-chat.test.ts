import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TabsBar from '../../src/lib/components/layout/TabsBar.svelte';
import { WORKSPACES_KEY } from '../../src/lib/state/workspaces.svelte';
import { here } from '../layout/harness';
import { KEY, SID, openFile, openPanel, renderChat, row, typeInto } from './chat-harness';
import { editors, resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

/** A chat's own tabs side by side (files-in-chat spec, "Side by side"). */

const README = 'file:README.md';
const A = 'file:src/a.ts';

const tabRow = () => screen.getByRole('tablist', { name: 'Chat and files' });
const tab = (id: string): HTMLElement =>
  tabRow().querySelector<HTMLElement>(`[data-workspace-tab="${CSS.escape(id)}"]`)!;
/** The panes side by side (hidden ones too: a pane is kept, hidden, when too narrow). */
const panes = () =>
  screen
    .queryAllByRole('tabpanel', { hidden: true })
    .filter((p) => p.closest('[data-split]') !== null);
const paneLabels = () => panes().map((p) => p.getAttribute('aria-label'));
const composerIn = (el: HTMLElement) => within(el).getByRole('textbox', { name: /^Message/ });
const ctrlClick = (el: HTMLElement) => fireEvent.click(el, { ctrlKey: true });
/** The editor of `path` in a pane side by side (a pane makes its own). */
const editorOf = (path: string) =>
  waitFor(() => {
    const ed = editors
      .filter((e) => !e.destroyed && e.options.path === path && e.textarea.closest('[data-split]'))
      .at(-1);
    expect(ed).toBeTruthy();
    return ed!;
  });

/** The chat with README.md (and maybe more) open. */
const withReadme = async (more: string[] = []) => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const env = await renderChat();
  await openPanel(user);
  for (const path of more) await openFile(user, path);
  await openFile(user, 'README.md');
  return { ...env, user };
};

beforeEach(() => resetFakes());

describe('picking tabs in the chat', () => {
  it('Ctrl+click picks tabs; Side by side shows the chat and the file; Unsplit goes back', async () => {
    const { user, workspace } = await withReadme();
    expect(screen.queryByRole('button', { name: 'Side by side' })).toBeNull();

    await ctrlClick(tab('chat'));
    // The click picked a tab: it did not switch to it.
    expect(workspace.active).toBe(README);
    expect(tab('chat').dataset.picked).toBe('true');
    expect(tab(README).dataset.picked).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Side by side' }));
    await waitFor(() => expect(paneLabels()).toEqual(['Chat', 'README.md']));
    const [chatPane, filePane] = panes();
    // The chat pane is the whole chat, with its composer; the file pane its editor.
    expect(composerIn(chatPane!)).toBeTruthy();
    expect(
      await within(filePane!).findByRole('textbox', { name: 'Contents of README.md' }),
    ).toBeTruthy();
    expect(screen.getAllByRole('separator', { name: 'Resize tabs' })).toHaveLength(1);
    // The focused pane is marked; both tabs read as on screen, the focused one selected.
    expect(panes().map((p) => p.dataset.focused)).toEqual([undefined, 'true']);
    expect(tab('chat').dataset.shown).toBe('true');
    expect(tab('chat').getAttribute('aria-selected')).toBe('false');
    expect(tab(README).getAttribute('aria-selected')).toBe('true');
    expect(tab('chat').dataset.picked).toBeUndefined();

    await user.click(screen.getByRole('button', { name: 'Unsplit' }));
    await waitFor(() => expect(panes()).toHaveLength(0));
    expect(workspace.split).toBeNull();
    expect(workspace.active).toBe(README);
    expect(screen.queryByRole('separator', { name: 'Resize tabs' })).toBeNull();
  });

  it("a tab's right-click menu offers Side by side, and Unsplit once in a split (the chat tab's too)", async () => {
    document.body.removeAttribute('style');
    const { user, workspace } = await withReadme();
    await fireEvent.contextMenu(tab(README));
    let menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: 'Side by side' })).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    await fireEvent.contextMenu(tab('chat'));
    menu = await screen.findByRole('menu');
    // The chat tab can't close: its menu has no Close.
    expect(within(menu).queryByRole('menuitem', { name: /^Close/ })).toBeNull();
    await user.click(within(menu).getByRole('menuitem', { name: 'Side by side' }));
    expect(workspace.split?.tabs).toEqual(['chat', README]);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    await fireEvent.contextMenu(tab('chat'));
    menu = await screen.findByRole('menu');
    await user.click(within(menu).getByRole('menuitem', { name: 'Unsplit' }));
    expect(workspace.split).toBeNull();
  });

  it('Side by side is offered for two or three tabs only; Esc drops the selection', async () => {
    const { workspace } = await withReadme(['src/a.ts']);
    workspace.open({ kind: 'file', path: 'src/b.ts' });
    workspace.activate(README);
    await waitFor(() => expect(tab('file:src/b.ts')).toBeTruthy());
    for (const id of ['chat', A, 'file:src/b.ts']) await ctrlClick(tab(id));
    const button = screen.getByRole('button', { name: 'Side by side' });
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.title).toMatch(/up to 3/i);
    await ctrlClick(tab('file:src/b.ts'));
    expect(screen.getByRole('button', { name: 'Side by side' }).hasAttribute('disabled')).toBe(
      false,
    );
    await fireEvent.keyDown(window, { key: 'Escape' });
    expect(workspace.selection).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Side by side' })).toBeNull();
  });

  it('is not offered on a chat with only its chat tab (no tab row)', async () => {
    await renderChat();
    expect(screen.queryByRole('tablist', { name: 'Chat and files' })).toBeNull();
  });
});

describe('the focused pane', () => {
  it('a tab outside the split replaces the focused pane; a file from the Files panel opens there', async () => {
    const { user, workspace } = await withReadme(['src/a.ts']);
    workspace.sideBySide(['chat', README]);
    await waitFor(() => expect(paneLabels()).toEqual(['Chat', 'README.md']));

    await user.click(tab(A));
    await waitFor(() => expect(paneLabels()).toEqual(['Chat', 'src/a.ts']));
    expect(workspace.active).toBe(A);
    // README stays open, outside the split.
    expect(tab(README)).toBeTruthy();

    await user.click(row('b.ts'));
    await waitFor(() => expect(paneLabels()).toEqual(['Chat', 'src/b.ts']));
    expect(editors.at(-1)?.options.path).toBe('src/b.ts');
  });

  it('working in the chat pane focuses it; the file pane keeps its edits', async () => {
    const { user, workspace } = await withReadme();
    workspace.sideBySide(['chat', README]);
    const ed = await editorOf('README.md');
    typeInto(ed.textarea, '# Mine\n');
    await waitFor(() => expect(workspace.dirty(README)).toBe(true));

    await user.click(composerIn(panes()[0]!));
    await user.keyboard('hello');
    expect(workspace.active).toBe('chat');
    await waitFor(() => expect(panes()[0]!.dataset.focused).toBe('true'));
    expect(composerIn(panes()[0]!).textContent).toContain('hello');
    // The file pane was not made again.
    expect(ed.destroyed).toBe(false);
    expect(workspace.dirty(README)).toBe(true);

    await user.click(ed.textarea);
    expect(workspace.active).toBe(README);
  });

  it("Esc in a file pane does not stop the chat's turn; in the chat pane it does", async () => {
    const { workspace, server } = await withReadme();
    server.handlers['chat.interrupt'] = () => ({});
    workspace.sideBySide(['chat', README]);
    await waitFor(() => expect(panes()).toHaveLength(2));
    server.push('chat.status', { sessionId: SID, seq: 2, status: 'working' });
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Stop/ }).length).toBe(1));

    await fireEvent.keyDown((await editorOf('README.md')).textarea, { key: 'Escape' });
    await new Promise((r) => setTimeout(r, 20));
    expect(server.calls('chat.interrupt')).toHaveLength(0);

    await fireEvent.keyDown(composerIn(panes()[0]!), { key: 'Escape' });
    await waitFor(() => expect(server.calls('chat.interrupt')).toHaveLength(1));
  });
});

describe('one chat view', () => {
  it('the chat is made once: its composer survives Side by side, its pane replaced, Unsplit', async () => {
    const { workspace, user } = await withReadme(['src/a.ts']);
    workspace.activate('chat');
    const box = await screen.findByRole('textbox', { name: /^Message/ });
    await user.click(box);
    await user.keyboard('half typed');

    workspace.sideBySide(['chat', README]);
    await waitFor(() => expect(panes()).toHaveLength(2));
    expect(composerIn(panes()[0]!)).toBe(box);
    // Still focused where the user left it.
    expect(document.activeElement).toBe(box);

    // A tab outside the split takes the chat's pane; the chat comes back to it.
    await user.click(tab(A));
    await waitFor(() => expect(paneLabels()).toEqual(['src/a.ts', 'README.md']));
    expect(box.isConnected).toBe(true);
    workspace.activate('chat');
    await waitFor(() => expect(paneLabels()).toEqual(['Chat', 'README.md']));
    expect(composerIn(panes()[0]!)).toBe(box);

    workspace.unsplit();
    await waitFor(() => expect(panes()).toHaveLength(0));
    expect(screen.getByRole('textbox', { name: /^Message/ })).toBe(box);
    expect(box.textContent).toContain('half typed');
  });

  it("a new chat's composer takes the focus once, not from a file pane later", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace } = await renderChat({ focusComposer: true });
    const box = await screen.findByRole('textbox', { name: /^Message/ });
    await waitFor(() => expect(document.activeElement).toBe(box));
    await openPanel(user);
    await openFile(user, 'README.md');

    const composerFocused = () =>
      document.activeElement === screen.getByRole('textbox', { name: /^Message/, hidden: true });
    for (let i = 0; i < 2; i++) {
      // The file in front, focused; then the chat beside it, then back to the file alone.
      const alone = editors.filter((e) => !e.destroyed && e.options.path === 'README.md').at(-1)!;
      alone.textarea.focus();
      workspace.sideBySide(['chat', README]);
      await waitFor(() => expect(panes()).toHaveLength(2));
      await new Promise((r) => setTimeout(r, 30));
      expect(composerFocused()).toBe(false);
      expect(workspace.active).toBe(README);
      (await editorOf('README.md')).textarea.focus();
      workspace.unsplit();
      await waitFor(() => expect(panes()).toHaveLength(0));
      await new Promise((r) => setTimeout(r, 30));
      expect(composerFocused()).toBe(false);
      expect(box.isConnected).toBe(true);
    }
  });
});

describe('closing and keys', () => {
  it("Esc drops a pick and never stops the chat's turn, from the chat or the tab row", async () => {
    const { workspace, server } = await withReadme();
    server.handlers['chat.interrupt'] = () => ({});
    server.push('chat.status', { sessionId: SID, seq: 2, status: 'working' });
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Stop/ }).length).toBe(1));

    await ctrlClick(tab('chat'));
    expect(workspace.selection).toHaveLength(2);
    await fireEvent.keyDown(tab('chat'), { key: 'Escape' });
    expect(workspace.selection).toEqual([]);

    workspace.activate('chat');
    await ctrlClick(tab(README));
    expect(workspace.selection).toHaveLength(2);
    await fireEvent.keyDown(screen.getByRole('textbox', { name: /^Message/ }), { key: 'Escape' });
    expect(workspace.selection).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    expect(server.calls('chat.interrupt')).toHaveLength(0);

    // With no pick, Esc in the chat stops the turn as before.
    await fireEvent.keyDown(screen.getByRole('textbox', { name: /^Message/ }), { key: 'Escape' });
    await waitFor(() => expect(server.calls('chat.interrupt')).toHaveLength(1));
  });

  it("Ctrl+W closes the focused pane's file; with the chat pane focused, the chat's tab", async () => {
    const { workspace, context, app } = await withReadme();
    render(TabsBar, { context });
    workspace.sideBySide(['chat', README]);
    await waitFor(() => expect(panes()).toHaveLength(2));

    await fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toEqual(['chat']));
    // One pane left: no split.
    expect(workspace.split).toBeNull();
    expect(panes()).toHaveLength(0);
    expect(app.tabs.open).toEqual([KEY]);

    workspace.open({ kind: 'file', path: 'README.md' });
    workspace.sideBySide(['chat', README]);
    workspace.activate('chat');
    await fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    await waitFor(() => expect(app.tabs.open).toEqual([]));
  });

  it("Ctrl+Tab with a file pane focused goes through the chat's tabs, into the panes", async () => {
    const { workspace, context } = await withReadme(['src/a.ts']);
    render(TabsBar, { context });
    // Tabs: Chat, a.ts, README.md; a.ts and the chat side by side.
    workspace.sideBySide(['chat', A]);
    workspace.activate(A);
    await waitFor(() => expect(paneLabels()).toEqual(['Chat', 'src/a.ts']));

    await fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true });
    // README.md is next: it takes the focused pane.
    expect(workspace.split?.tabs).toEqual(['chat', README]);
    expect(workspace.active).toBe(README);
    await fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true });
    // Then the chat, which is in the split: its pane is focused.
    expect(workspace.split?.tabs).toEqual(['chat', README]);
    expect(workspace.active).toBe('chat');
  });

  it("Ctrl+S saves the focused pane's file only", async () => {
    const { server, workspace } = await withReadme(['src/a.ts']);
    workspace.sideBySide([A, README]);
    const a = await editorOf('src/a.ts');
    const readme = await editorOf('README.md');
    typeInto(readme.textarea, '# Mine\n');
    typeInto(a.textarea, 'export const a = 2;\n');
    workspace.activate(A);
    await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(server.calls('files.write')).toHaveLength(1);
    expect(server.calls('files.write')[0]!.params).toMatchObject({ path: 'src/a.ts' });
    expect(workspace.dirty(README)).toBe(true);
  });

  it('closing a chat tab with unsaved files in its split asks first', async () => {
    const { workspace, context, app } = await withReadme();
    render(TabsBar, { context });
    workspace.sideBySide(['chat', README]);
    typeInto((await editorOf('README.md')).textarea, '# Mine\n');
    await waitFor(() => expect(workspace.dirty(README)).toBe(true));
    workspace.activate('chat');
    await fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    const ask = await screen.findByRole('alertdialog');
    expect(ask.textContent).toContain('Close this chat with unsaved files?');
    await userEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(app.tabs.open).toEqual([KEY]);
  });
});

describe('paused while chats are side by side', () => {
  it('shows one tab at a time, and the split comes back after', async () => {
    const { workspace, app } = await withReadme();
    workspace.sideBySide(['chat', README]);
    await waitFor(() => expect(panes()).toHaveLength(2));

    app.tabs.openTab('s2');
    app.tabs.sideBySide([KEY, here('s2')]);
    await waitFor(() => expect(panes()).toHaveLength(0));
    expect(screen.queryByRole('separator', { name: 'Resize tabs' })).toBeNull();
    // The tab row still switches between the tabs; Ctrl+click is a plain click.
    expect(screen.getByRole('textbox', { name: 'Contents of README.md' })).toBeTruthy();
    await ctrlClick(tab('chat'));
    expect(workspace.active).toBe('chat');
    expect(screen.queryByRole('button', { name: 'Side by side' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unsplit' })).toBeNull();

    app.tabs.unsplit();
    await waitFor(() => expect(paneLabels()).toEqual(['Chat', 'README.md']));
    // The tab shown meanwhile is the focused pane.
    expect(panes()[0]!.dataset.focused).toBe('true');
  });
});

describe('remembered per chat', () => {
  it('a divider moved is saved, and the split comes back as it was', async () => {
    const { workspace, server } = await withReadme();
    workspace.sideBySide(['chat', README]);
    const divider = await screen.findByRole('separator', { name: 'Resize tabs' });
    await fireEvent.keyDown(divider, { key: 'ArrowRight' });
    const saved = await waitFor(
      () => {
        const last = server
          .calls('uiState.set')
          .filter((c) => (c.params as { key: string }).key === WORKSPACES_KEY)
          .at(-1)!.params as { value: Record<string, { split: { sizes: number[] } }> };
        expect(last.value[KEY]!.split.sizes[0]).toBeGreaterThan(0.5);
        return last.value;
      },
      { timeout: 2000 },
    );
    expect(saved[KEY]).toMatchObject({
      tabs: [{ kind: 'file', path: 'README.md' }],
      active: README,
      split: { tabs: ['chat', README], focused: README },
    });
  });

  it('restores the split with its widths', async () => {
    const { app } = await renderChat({
      stored: {
        [WORKSPACES_KEY]: {
          [KEY]: {
            tabs: [{ kind: 'file', path: 'README.md' }],
            active: README,
            split: { tabs: ['chat', README], sizes: [0.7, 0.3], focused: README },
          },
        },
      },
    });
    await app.workspaces.restore();
    await waitFor(() => expect(paneLabels()).toEqual(['Chat', 'README.md']));
    expect(
      screen.getByRole('separator', { name: 'Resize tabs' }).getAttribute('aria-valuenow'),
    ).toBe('70');
    expect(panes()[1]!.dataset.focused).toBe('true');
  });
});
