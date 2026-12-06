import { FILES_CAPABILITY, FILES_MANAGE_CAPABILITY } from '@threadgarden/protocol';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT,
  SID,
  openFile,
  openPanel,
  renderChat,
  row,
  tree,
  typeInto,
  type Options,
} from './chat-harness';
import { resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());
afterEach(() => vi.useRealTimers());

const MANAGE = ['remote', FILES_CAPABILITY, FILES_MANAGE_CAPABILITY];

/** A chat on a machine with file actions, its Files panel open. */
const start = async (o: Options = {}) => {
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  const env = await renderChat({ capabilities: MANAGE, ...o });
  await openPanel(user);
  return { user, ...env };
};

const menuItems = async (): Promise<string[]> =>
  (await screen.findAllByRole('menuitem')).map(
    (m) => m.textContent?.replace(/\s+/g, ' ').trim() ?? '',
  );

const item = (name: string) => screen.getByRole('menuitem', { name: new RegExp(`^${name}`) });

const params = (server: Awaited<ReturnType<typeof renderChat>>['server'], method: string) =>
  server.calls(method).map((c) => c.params as Record<string, unknown>);

const field = () => within(tree()).getByRole('textbox');

const expandSrc = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(row('src'));
  await waitFor(() => expect(row('a.ts')).toBeTruthy());
};

describe('the Files tree menu', () => {
  it("a file's items, in order", async () => {
    await start();
    await fireEvent.contextMenu(row('README.md'));
    expect(await menuItems()).toEqual([
      'Open',
      'Open to the side',
      'New file…',
      'New folder…',
      'Rename… F2',
      'Delete Del',
      'Copy path',
      'Copy relative path',
      'Reveal in file manager',
    ]);
  });

  it('the row keeps a ring while its menu is open', async () => {
    await start();
    expect(row('README.md').className).not.toContain('ring-1');
    await fireEvent.contextMenu(row('README.md'));
    await menuItems();
    expect(row('README.md').className).toContain('ring-1');
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(row('README.md').className).not.toContain('ring-1'));
  });

  it("a folder's items, and the empty space's", async () => {
    await start();
    await fireEvent.contextMenu(row('src'));
    expect(await menuItems()).toEqual([
      'New file…',
      'New folder…',
      'Rename… F2',
      'Delete Del',
      'Copy path',
      'Copy relative path',
      'Reveal in file manager',
    ]);
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryAllByRole('menuitem')).toHaveLength(0));

    await fireEvent.contextMenu(tree().parentElement!);
    expect(await menuItems()).toEqual(['New file…', 'New folder…']);
  });

  it('opens from the keyboard: Shift+F10 and the context-menu key', async () => {
    await start();
    row('README.md').focus();
    await fireEvent.keyDown(row('README.md'), { key: 'F10', shiftKey: true });
    expect((await menuItems())[0]).toBe('Open');
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryAllByRole('menuitem')).toHaveLength(0));

    row('src').focus();
    await fireEvent.keyDown(row('src'), { key: 'ContextMenu' });
    expect((await menuItems())[0]).toBe('New file…');
  });

  it('copies the path and the relative path', async () => {
    const { user, app } = await start();
    const copied: string[] = [];
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(async (t) => {
      copied.push(t);
    });
    await expandSrc(user);
    await fireEvent.contextMenu(row('a.ts'));
    await user.click(item('Copy path'));
    await fireEvent.contextMenu(row('a.ts'));
    await user.click(item('Copy relative path'));
    await waitFor(() => expect(copied).toEqual(['/work/alpha/src/a.ts', 'src/a.ts']));
    expect(app).toBeTruthy();
  });

  it('Open to the side opens the file in a group beside', async () => {
    const { user, workspace } = await start();
    await fireEvent.contextMenu(row('README.md'));
    await user.click(item('Open to the side'));
    await waitFor(() => expect(workspace.layout.groups).toHaveLength(2));
    expect(workspace.layout.groups[1]!.tabs.map((t) => t.id)).toEqual(['file:README.md']);
  });
});

describe('rename in place', () => {
  it('F2 opens the field with the name selected without its extension; Enter renames', async () => {
    const { user, server } = await start();
    row('README.md').focus();
    await user.keyboard('{F2}');
    const input = field() as HTMLInputElement;
    expect(input.value).toBe('README.md');
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 6]);
    await user.keyboard('NOTES{Enter}');
    await waitFor(() =>
      expect(params(server, 'files.rename')).toEqual([
        { sessionId: SID, from: 'README.md', to: 'NOTES.md' },
      ]),
    );
    await waitFor(() => expect(row('NOTES.md')).toBeTruthy());
    expect(within(tree()).queryByRole('textbox')).toBeNull();
  });

  it('a folder has all of its name selected', async () => {
    const { user } = await start();
    row('src').focus();
    await user.keyboard('{F2}');
    const input = field() as HTMLInputElement;
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 3]);
  });

  it('Esc cancels, and clicking away commits', async () => {
    const { user, server } = await start();
    row('README.md').focus();
    await user.keyboard('{F2}');
    await user.keyboard('X{Escape}');
    expect(within(tree()).queryByRole('textbox')).toBeNull();
    expect(params(server, 'files.rename')).toEqual([]);
    expect(document.activeElement).toBe(row('README.md'));

    await user.keyboard('{F2}');
    await user.keyboard('GUIDE');
    await user.click(screen.getByRole('searchbox'));
    await waitFor(() =>
      expect(params(server, 'files.rename')).toEqual([
        { sessionId: SID, from: 'README.md', to: 'GUIDE.md' },
      ]),
    );
  });

  it('refuses an empty name, . and ..', async () => {
    const { user, server } = await start();
    row('README.md').focus();
    await user.keyboard('{F2}');
    for (const name of ['', '.', '..']) {
      await user.clear(field());
      if (name) await user.keyboard(name);
      await user.keyboard('{Enter}');
      expect(within(tree()).getByRole('alert').textContent).toBeTruthy();
      expect(field()).toBeTruthy();
    }
    expect(params(server, 'files.rename')).toEqual([]);
  });

  it('a name that is taken says so, and the field stays open', async () => {
    const { user } = await start();
    row('README.md').focus();
    await user.keyboard('{F2}');
    await user.clear(field());
    await user.keyboard('src{Enter}');
    await waitFor(() =>
      expect(within(tree()).getByRole('alert').textContent).toBe(
        'A file or folder named src already exists.',
      ),
    );
    expect((field() as HTMLInputElement).value).toBe('src');
  });

  it('a folder going inside itself is refused before any tab moves', async () => {
    const { user, server, workspace } = await start();
    await openFile(user, 'src/a.ts');
    row('src').focus();
    await user.keyboard('{F2}');
    await user.clear(field());
    await user.keyboard('src/inner{Enter}');
    await waitFor(() =>
      expect(within(tree()).getByRole('alert').textContent).toBe("src can't go inside itself."),
    );
    expect(server.calls('files.rename')).toEqual([]);
    expect(workspace.tabs.map((t) => t.id)).toEqual(['chat', 'file:src/a.ts']);
  });

  it('the open tab follows the rename', async () => {
    const { user, workspace } = await start();
    await openFile(user, 'README.md');
    row('README.md').focus();
    await user.keyboard('{F2}');
    await user.keyboard('NOTES{Enter}');
    await waitFor(() => expect(workspace.active).toBe('file:NOTES.md'));
    expect(workspace.tabs.map((t) => t.id)).toEqual(['chat', 'file:NOTES.md']);
  });

  it('the field survives a refresh of the tree and an active filter', async () => {
    const { user, workspace } = await start();
    row('README.md').focus();
    await user.keyboard('{F2}');
    await user.keyboard('NEW');
    await workspace.files.refresh();
    expect((field() as HTMLInputElement).value).toBe('NEW.md');
    expect(document.activeElement).toBe(field());
    await user.keyboard('{Escape}');

    typeInto(screen.getByRole('searchbox') as unknown as HTMLTextAreaElement, 'READ');
    await waitFor(() => expect(within(tree()).getAllByRole('treeitem')).toHaveLength(1));
    row('README.md').focus();
    await user.keyboard('{F2}');
    await user.keyboard('X');
    await workspace.files.refresh();
    expect((field() as HTMLInputElement).value).toBe('X.md');
  });
});

describe('new files and folders', () => {
  it('New file… in a folder: a row in it; Enter writes the empty file and opens it', async () => {
    const { user, server, workspace } = await start();
    await fireEvent.contextMenu(row('src'));
    await user.click(item('New file…'));
    await waitFor(() => expect(row('a.ts')).toBeTruthy());
    expect(document.activeElement).toBe(field());
    await user.keyboard('c.ts{Enter}');
    await waitFor(() =>
      expect(params(server, 'files.write')).toEqual([
        { sessionId: SID, path: 'src/c.ts', content: '', version: null },
      ]),
    );
    await waitFor(() => expect(workspace.active).toBe('file:src/c.ts'));
    await waitFor(() => expect(row('c.ts')).toBeTruthy());
  });

  it('a / in the name makes the folders on the way', async () => {
    const { user, server, workspace } = await start();
    await fireEvent.contextMenu(tree().parentElement!);
    await user.click(item('New file…'));
    await user.keyboard('notes/todo.md{Enter}');
    await waitFor(() => expect(workspace.active).toBe('file:notes/todo.md'));
    expect(params(server, 'files.mkdir')).toEqual([{ sessionId: SID, path: 'notes' }]);
    expect(params(server, 'files.write').map((p) => p.path)).toEqual(['notes/todo.md']);
  });

  it('New folder… from the header button, in the selected folder', async () => {
    const { user, server } = await start();
    await expandSrc(user);
    row('a.ts').focus();
    await user.click(screen.getByRole('button', { name: 'New folder' }));
    await user.keyboard('util{Enter}');
    await waitFor(() =>
      expect(params(server, 'files.mkdir')).toEqual([{ sessionId: SID, path: 'src/util' }]),
    );
  });

  it('a name that is taken says so', async () => {
    const { user } = await start();
    await user.click(screen.getByRole('button', { name: 'New file' }));
    await user.keyboard('README.md{Enter}');
    await waitFor(() =>
      expect(within(tree()).getByRole('alert').textContent).toBe(
        'A file or folder named README.md already exists.',
      ),
    );
  });
});

describe('delete', () => {
  it('Del asks first, with where it goes; Delete deletes and closes its tab', async () => {
    const { user, server, workspace } = await start();
    await openFile(user, 'README.md');
    row('README.md').focus();
    await user.keyboard('{Delete}');
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Move README.md to the Trash?')).toBeTruthy();
    expect(params(server, 'files.delete')).toEqual([
      { sessionId: SID, path: 'README.md', dryRun: true },
    ]);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      // What the confirm promised: the bin.
      expect(params(server, 'files.delete').at(-1)).toEqual({
        sessionId: SID,
        path: 'README.md',
        trash: true,
      }),
    );
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toEqual(['chat']));
    await waitFor(() =>
      expect(within(tree()).queryByRole('treeitem', { name: 'README.md' })).toBeNull(),
    );
  });

  it('a folder: "and everything in it", and its unsaved files are named first', async () => {
    const { user, workspace } = await start();
    const ed = await openFile(user, 'src/a.ts');
    typeInto(ed.textarea, 'changed\n');
    await waitFor(() => expect(workspace.dirty('file:src/a.ts')).toBe(true));
    await fireEvent.contextMenu(row('src'));
    await user.click(item('Delete'));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Move src and everything in it to the Trash?')).toBeTruthy();
    expect(within(dialog).getByText(/a\.ts has unsaved edits\. They will be lost\./)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toEqual(['chat']));
  });

  it('says when there is no bin, and then deletes for good', async () => {
    const { user, server } = await start({
      project: { ...structuredClone(PROJECT), trashed: false },
    });
    row('README.md').focus();
    await user.keyboard('{Delete}');
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Delete README.md for good?')).toBeTruthy();
    expect(within(dialog).getByText(/This machine has no bin\./)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(params(server, 'files.delete').at(-1)).toEqual({
        sessionId: SID,
        path: 'README.md',
        trash: false,
      }),
    );
  });

  it('a bin that refuses asks once more, plainly; Delete for good then deletes for good', async () => {
    const { user, server } = await start({
      project: { ...structuredClone(PROJECT), binRefuses: 'the file is open in another app.' },
    });
    row('README.md').focus();
    await user.keyboard('{Delete}');
    let dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(
        screen.getByText(
          'The bin refused: the file is open in another app. Delete README.md for good?',
        ),
      ).toBeTruthy(),
    );
    dialog = screen.getByRole('alertdialog');
    // Nothing is gone yet.
    expect(row('README.md')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Delete for good' }));
    await waitFor(() =>
      expect(params(server, 'files.delete').filter((p) => !p.dryRun)).toEqual([
        { sessionId: SID, path: 'README.md', trash: true },
        { sessionId: SID, path: 'README.md', trash: false },
      ]),
    );
    await waitFor(() =>
      expect(within(tree()).queryByRole('treeitem', { name: 'README.md' })).toBeNull(),
    );
  });

  it('Cancel on the second question keeps the file', async () => {
    const { user, server } = await start({
      project: { ...structuredClone(PROJECT), binRefuses: 'no room.' },
    });
    row('README.md').focus();
    await user.keyboard('{Delete}');
    let dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByText(/^The bin refused: no room\./)).toBeTruthy());
    dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(params(server, 'files.delete').filter((p) => !p.dryRun)).toEqual([
      { sessionId: SID, path: 'README.md', trash: true },
    ]);
    expect(row('README.md')).toBeTruthy();
  });

  it('Cancel changes nothing', async () => {
    const { user, server, workspace } = await start();
    await openFile(user, 'README.md');
    row('README.md').focus();
    await user.keyboard('{Delete}');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(params(server, 'files.delete').filter((p) => !p.dryRun)).toEqual([]);
    expect(workspace.tabs.map((t) => t.id)).toEqual(['chat', 'file:README.md']);
    expect(row('README.md')).toBeTruthy();
  });
});

describe('a machine without files-manage', () => {
  it('shows the edit items disabled, with why', async () => {
    await start({ capabilities: ['remote', FILES_CAPABILITY] });
    await fireEvent.contextMenu(row('README.md'));
    await menuItems();
    for (const name of ['New file…', 'New folder…', 'Rename…', 'Delete']) {
      expect(item(name).getAttribute('aria-disabled'), name).toBe('true');
    }
    expect(screen.getByRole('menuitem', { name: 'Open' }).getAttribute('aria-disabled')).not.toBe(
      'true',
    );
    expect(
      screen.getByText('Update Threadgarden on This PC to rename and delete files.'),
    ).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: /New file/ }) as HTMLButtonElement).getAttribute(
        'aria-disabled',
      ),
    ).toBe('true');
  });
});
