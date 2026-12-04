import {
  FILES_CAPABILITY,
  FILES_ERRORS,
  PROTOCOL_VERSION,
  type ChangedFile,
  type FileBaseline,
  type FileContent,
  type FileEntry,
} from '@threadgarden/protocol';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatView from '../../src/lib/components/chat/ChatView.svelte';
import ServiceDialogs from '../../src/lib/components/ServiceDialogs.svelte';
import WorkspaceAsk from '../../src/lib/components/files/WorkspaceAsk.svelte';
import TabsBar from '../../src/lib/components/layout/TabsBar.svelte';
import { ACTIVITY_KEY, FILES_KEY } from '../../src/lib/state/settings.svelte';
import { LOCAL, here, machineInfo, setup, summary } from '../layout/harness';
import { RpcFail, type FakeServer } from '../service/fake-ws';
import { diffs, editorGate, editors, resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

const SID = 's1';
const KEY = here(SID);

const entry = (name: string, kind: FileEntry['kind'] = 'file', ignored = false): FileEntry => ({
  name,
  kind,
  size: kind === 'file' ? 10 : undefined,
  mtimeMs: 1,
  ignored,
});

/** A project on the fake service: folders' entries, files' contents, what the chat changed. */
type Project = {
  folders: Record<string, FileEntry[]>;
  files: Record<string, string>;
  reads?: Record<string, FileContent>;
  edited?: ChangedFile[];
  sinceStart?: { commit: string; since: number; files: ChangedFile[] } | null;
  baselines?: Record<string, FileBaseline>;
};

const PROJECT: Project = {
  folders: {
    '': [entry('src', 'folder'), entry('node_modules', 'folder', true), entry('README.md')],
    src: [entry('a.ts'), entry('b.ts')],
  },
  files: { 'README.md': '# Hello\n', 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'b\n' },
  edited: [{ path: 'src/a.ts', change: 'modified', at: 2 }],
  sinceStart: {
    commit: 'abc1234def',
    since: Date.UTC(2026, 10, 3),
    files: [
      { path: 'src/a.ts', change: 'modified', at: 2 },
      { path: 'src/new.ts', change: 'added', at: 3 },
    ],
  },
  baselines: { 'src/a.ts': { kind: 'text', content: 'export const a = 0;\n', lossy: false } },
};

/** The fake `files.*` methods over `p` (writes change it; versions count writes). */
const serveFiles = (server: FakeServer, p: Project): void => {
  const versions = new Map<string, number>();
  const versionOf = (path: string): string => `v${versions.get(path) ?? 0}`;
  Object.assign(server.handlers, {
    'files.list': (params: unknown) => {
      const { path } = params as { path: string };
      const entries = p.folders[path];
      if (!entries) throw new RpcFail(FILES_ERRORS.notFound);
      return { path, entries, truncated: false };
    },
    'files.read': (params: unknown) => {
      const { path } = params as { path: string };
      if (p.reads?.[path]) return p.reads[path];
      const content = p.files[path];
      if (content === undefined) throw new RpcFail(FILES_ERRORS.notFound);
      return {
        kind: 'text',
        content,
        version: versionOf(path),
        size: content.length,
        eol: content.includes('\r\n') ? 'crlf' : 'lf',
        lossy: false,
      } satisfies FileContent;
    },
    'files.write': (params: unknown) => {
      const { path, content, version } = params as {
        path: string;
        content: string;
        version: string | null;
      };
      if (version !== versionOf(path)) throw new RpcFail(FILES_ERRORS.changedOnDisk);
      p.files[path] = content;
      versions.set(path, (versions.get(path) ?? 0) + 1);
      return { version: versionOf(path) };
    },
    'files.changes': () => ({ edited: p.edited ?? [], sinceStart: p.sinceStart ?? null }),
    'files.baseline': (params: unknown) => {
      const { path } = params as { path: string };
      return p.baselines?.[path] ?? { kind: 'unknown' };
    },
    'files.watch': () => ({}),
    'files.suggest': (params: unknown) => {
      const { query } = params as { query: string };
      return Object.keys(p.files)
        .filter((f) => f.includes(query))
        .map((path) => ({ path, kind: 'file' as const }));
    },
  });
  // Someone else saves a file: its version moves on.
  (server as FakeServer & { touch: (path: string, content: string) => void }).touch = (
    path,
    content,
  ) => {
    p.files[path] = content;
    versions.set(path, (versions.get(path) ?? 0) + 1);
    server.push('files.changed', { sessionId: SID, path, version: versionOf(path) });
  };
};

type Options = { project?: Project; capabilities?: string[]; stored?: Record<string, unknown> };

const renderChat = async (o: Options = {}) => {
  const project: Project = structuredClone(o.project ?? PROJECT);
  const env = await setup((server) => {
    server.handlers.hello = () => ({
      serviceVersion: '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
      machine: machineInfo(LOCAL, 'my-host', o.capabilities ?? ['remote', FILES_CAPABILITY]),
    });
    server.handlers['uiState.get'] = (params: unknown) => ({
      value: o.stored?.[(params as { key: string }).key] ?? null,
    });
    server.handlers['chat.open'] = () => ({
      summary: summary(SID, { status: 'idle', live: true }),
      header: {},
      items: [],
      hasMore: false,
      seq: 1,
      tasks: [],
    });
    server.handlers['chat.commands'] = () => [];
    serveFiles(server, project);
  });
  await env.app.settings.restoreActivity();
  env.app.tabs.openTab(SID);
  const view = render(ChatView, {
    props: { ref: { machineId: LOCAL, sessionId: SID } },
    context: env.context,
  });
  render(WorkspaceAsk, { context: env.context });
  await waitFor(() => expect(env.app.chats.get(SID)?.loaded).toBe(true));
  const touch = (path: string, content: string): void =>
    (env.server as FakeServer & { touch: (p: string, c: string) => void }).touch(path, content);
  return { ...env, view, project, touch, workspace: env.app.workspaces.of(KEY) };
};

const panel = () => screen.queryByRole('region', { name: 'Files' });
const tree = () => screen.getByRole('tree');
const row = (name: string) => within(tree()).getByRole('treeitem', { name });

/** Opens the Files panel with its button. */
const openPanel = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('button', { name: 'Files panel' }));
  await waitFor(() => expect(row('README.md')).toBeTruthy());
};

/** Opens `path` (a file of the project's root or src) from the panel. */
const openFile = async (user: ReturnType<typeof userEvent.setup>, path: string) => {
  if (path.startsWith('src/')) {
    await user.click(row('src'));
    await waitFor(() => expect(row(path.slice(4))).toBeTruthy());
    await user.click(row(path.slice(4)));
  } else {
    await user.click(row(path));
  }
  await waitFor(() => expect(editors.at(-1)?.options.path).toBe(path));
  return editors.at(-1)!;
};

const typeInto = (textarea: HTMLTextAreaElement, text: string): void => {
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
};

beforeEach(() => resetFakes());
afterEach(() => vi.useRealTimers());

describe('Files panel', () => {
  it('opens from the header in the place of Activity, and Ctrl+Shift+E toggles it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { app, server } = await renderChat();
    // Activity shows by default.
    expect(screen.getByRole('region', { name: 'Activity' })).toBeTruthy();
    expect(panel()).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Files panel' }));
    expect(panel()).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Activity' })).toBeNull();
    expect(app.settings.filesOpen).toBe(true);
    expect(app.settings.activityOpen).toBe(false);
    await waitFor(() =>
      expect(server.calls('uiState.set').map((c) => (c.params as { key: string }).key)).toEqual(
        expect.arrayContaining([FILES_KEY, ACTIVITY_KEY]),
      ),
    );

    await fireEvent.keyDown(window, { key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true });
    expect(panel()).toBeNull();
    await fireEvent.keyDown(window, { key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true });
    expect(panel()).toBeTruthy();
  });

  it('lists the folder lazily, hides ignored entries until Show hidden', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat();
    await openPanel(user);

    expect(
      within(tree())
        .getAllByRole('treeitem')
        .map((r) => r.textContent?.trim()),
    ).toEqual(['src', 'README.md']);
    expect(server.calls('files.list').map((c) => (c.params as { path: string }).path)).toEqual([
      '',
    ]);

    await user.click(screen.getByRole('button', { name: 'Show hidden files' }));
    expect(row('node_modules')).toBeTruthy();

    await user.click(row('src'));
    await waitFor(() => expect(row('a.ts')).toBeTruthy());
    expect(row('src').getAttribute('aria-expanded')).toBe('true');
    expect(row('a.ts').getAttribute('aria-level')).toBe('2');
  });

  it('moves with the arrow keys, opens folders with Right and files with Enter', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace } = await renderChat();
    await openPanel(user);

    row('src').focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(row('a.ts')).toBeTruthy());
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(row('a.ts'));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(row('b.ts'));
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(row('src'));
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(row('README.md'));
    await user.keyboard('{Enter}');

    await waitFor(() => expect(workspace.active).toBe('file:README.md'));
    // One tab stop: the cursor's row.
    expect(
      within(tree())
        .getAllByRole('treeitem')
        .filter((r) => r.tabIndex === 0),
    ).toHaveLength(1);
  });

  it('shows what the chat edited and what changed since it started, and opens their diffs', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace } = await renderChat();
    await openPanel(user);

    const edited = await screen.findByRole('button', { name: /Edited in this chat/ });
    expect(edited.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: /Since this chat started/ })).toBeTruthy();
    expect(screen.getByText(/abc1234/)).toBeTruthy();
    expect(
      screen.getAllByRole('button', { name: 'Changes to src/a.ts, edited' }).length,
    ).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Changes to src/new.ts, new' })).toBeTruthy();

    await user.click(screen.getAllByRole('button', { name: 'Changes to src/a.ts, edited' })[0]!);
    await waitFor(() => expect(workspace.active).toBe('diff:edited:src/a.ts'));
    await waitFor(() => expect(diffs.at(-1)?.options.before).toBe('export const a = 0;\n'));
    expect(diffs.at(-1)?.options.after).toBe('export const a = 1;\n');
    expect(diffs.at(-1)?.options.layout).toBe('unified');

    await user.click(screen.getByRole('button', { name: 'Side by side' }));
    await waitFor(() => expect(diffs.at(-1)?.options.layout).toBe('split'));

    await user.click(screen.getByRole('button', { name: 'Open file' }));
    await waitFor(() => expect(workspace.active).toBe('file:src/a.ts'));

    // A section folds away.
    await user.click(edited);
    expect(edited.getAttribute('aria-expanded')).toBe('false');
  });

  it('filters by name across the folder', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat();
    await openPanel(user);

    await user.type(screen.getByRole('searchbox', { name: 'Filter files by name' }), 'b.ts');
    await waitFor(() => expect(screen.getByRole('tree', { name: 'Matching files' })).toBeTruthy());
    expect(
      within(screen.getByRole('tree', { name: 'Matching files' }))
        .getAllByRole('treeitem')
        .map((r) => r.textContent?.trim()),
    ).toEqual(['src', 'b.ts']);
    expect(server.calls('files.suggest').at(-1)?.params).toMatchObject({
      cwd: '/work/alpha',
      query: 'b.ts',
    });
  });

  it('says so when the machine has no files methods', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await renderChat({ capabilities: ['remote'] });
    await user.click(screen.getByRole('button', { name: 'Files panel' }));
    expect(panel()?.textContent).toContain('Not supported on This PC. Update Threadgarden there.');
  });
});

describe('file tabs', () => {
  it('opens a file in a tab after the chat tab, and edits are saved with its version', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, workspace, project } = await renderChat();
    await openPanel(user);
    const ed = await openFile(user, 'src/a.ts');

    const tabs = within(screen.getByRole('tablist', { name: 'Chat and files' })).getAllByRole(
      'tab',
    );
    expect(tabs.map((t) => t.getAttribute('aria-label'))).toEqual(['Chat', 'a.ts']);
    expect(ed.options.text).toBe('export const a = 1;\n');

    typeInto(ed.textarea, 'export const a = 2;\n');
    await waitFor(() => expect(screen.getByRole('tab', { name: 'a.ts, unsaved' })).toBeTruthy());
    expect(workspace.dirty('file:src/a.ts')).toBe(true);

    await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect(server.calls('files.write')[0]!.params).toMatchObject({
      sessionId: SID,
      path: 'src/a.ts',
      content: 'export const a = 2;\n',
      version: 'v0',
    });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'a.ts' })).toBeTruthy());
    expect(project.files['src/a.ts']).toBe('export const a = 2;\n');
  });

  it('leaves Ctrl+S to the focused pane when chats are side by side', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, app } = await renderChat();
    await openPanel(user);
    const ed = await openFile(user, 'README.md');
    typeInto(ed.textarea, '# Mine\n');

    // Another chat side by side, focused: this one is in the other pane.
    app.tabs.openTab('s2');
    app.tabs.sideBySide([KEY, here('s2')]);
    expect(app.tabs.inUnfocusedPane(KEY)).toBe(true);
    await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(server.calls('files.write')).toHaveLength(0);

    app.tabs.activate(KEY);
    await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
  });

  it('keeps CRLF line endings when saving', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const project = structuredClone(PROJECT);
    project.files['README.md'] = '# Hello\r\nworld\r\n';
    const { server } = await renderChat({ project });
    await openPanel(user);
    const ed = await openFile(user, 'README.md');

    expect(ed.options.text).toBe('# Hello\nworld\n');
    expect(screen.getByText('CRLF')).toBeTruthy();
    typeInto(ed.textarea, '# Hi\nworld\n');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect((server.calls('files.write')[0]!.params as { content: string }).content).toBe(
      '# Hi\r\nworld\r\n',
    );
  });

  it('a question with a third answer: each button answers it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { app } = await renderChat();
    const q = {
      title: 'Save a.ts before moving?',
      description: 'x',
      confirmLabel: 'Save and move',
      alternative: 'Move without saving',
    };
    for (const [button, answer] of [
      ['Move without saving', 'alternative'],
      ['Save and move', 'confirm'],
      ['Cancel', 'cancel'],
    ] as const) {
      const asked = app.workspaces.choose(q);
      const dialog = await screen.findByRole('alertdialog', { name: q.title });
      await user.click(within(dialog).getByRole('button', { name: button }));
      expect(await asked).toBe(answer);
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    }
  });

  it('Quit completely names the files whose changes would be lost', async () => {
    const { app, workspace, context } = await renderChat();
    render(ServiceDialogs, { context });
    const id = workspace.open({ kind: 'file', path: 'README.md' });
    await workspace.doc(id)!.load();
    workspace.doc(id)!.edit('# Mine\n');
    app.lifecycle.dialog = 'quitAll';
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Quit Threadgarden completely?',
    });
    expect(within(dialog).getByText('Unsaved changes to README.md will be lost.')).toBeTruthy();
  });

  it('reads a file once when its tab opens', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat();
    await openPanel(user);
    await openFile(user, 'README.md');
    await new Promise((r) => setTimeout(r, 30));
    const reads = server
      .calls('files.read')
      .filter((c) => (c.params as { path: string }).path === 'README.md');
    expect(reads).toHaveLength(1);
  });

  it('a file that fails to read is read once, until Try again', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, workspace } = await renderChat();
    workspace.open({ kind: 'file', path: 'gone.ts' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy());
    await new Promise((r) => setTimeout(r, 50));
    const reads = () =>
      server.calls('files.read').filter((c) => (c.params as { path: string }).path === 'gone.ts');
    expect(reads()).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(reads()).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(reads()).toHaveLength(2);
  });

  it('a reload while the editor is still being made shows the new text, and saves over it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server, touch, project } = await renderChat();
    let release: () => void = () => {};
    editorGate.hold = new Promise<void>((r) => (release = r));
    await openPanel(user);
    await user.click(row('README.md'));
    await waitFor(() =>
      expect(
        server.calls('files.read').some((c) => (c.params as { path: string }).path === 'README.md'),
      ).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 10));
    touch('README.md', '# Changed\n');
    await waitFor(() =>
      expect(
        server
          .calls('files.read')
          .filter((c) => (c.params as { path: string }).path === 'README.md'),
      ).toHaveLength(2),
    );
    await new Promise((r) => setTimeout(r, 10));
    release();
    await waitFor(() => expect(editors.at(-1)?.options.path).toBe('README.md'));
    const ed = editors.at(-1)!;
    await waitFor(() => expect(ed.textarea.value).toBe('# Changed\n'));

    typeInto(ed.textarea, '# Changed, mine\n');
    await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect(project.files['README.md']).toBe('# Changed, mine\n');
  });

  it('reloads a file without edits when it changes on disk', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { touch } = await renderChat();
    await openPanel(user);
    const ed = await openFile(user, 'README.md');

    touch('README.md', '# Changed\n');
    await waitFor(() => expect(ed.textarea.value).toBe('# Changed\n'));
    expect(screen.queryByRole('alert', { name: 'Changed on disk' })).toBeNull();
  });

  it('shows "Changed on disk" over edits, with Reload and Keep mine', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { touch, server } = await renderChat();
    await openPanel(user);
    const ed = await openFile(user, 'README.md');

    typeInto(ed.textarea, '# Mine\n');
    touch('README.md', '# Theirs\n');
    const bar = await screen.findByRole('alert', { name: 'Changed on disk' });
    expect(ed.textarea.value).toBe('# Mine\n');

    // Keep mine: Save asks before it overwrites.
    await user.click(within(bar).getByRole('button', { name: 'Keep mine' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const ask = await screen.findByRole('alertdialog');
    expect(ask.textContent).toContain('Overwrite');
    await user.click(within(ask).getByRole('button', { name: 'Overwrite' }));
    await waitFor(() => expect(server.calls('files.write')).toHaveLength(1));
    expect(server.calls('files.write')[0]!.params).toMatchObject({ content: '# Mine\n' });
  });

  it('shows the bar instead of writing when the save is refused', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { project, server } = await renderChat();
    await openPanel(user);
    const ed = await openFile(user, 'README.md');

    // Changed behind the app's back (no notice): the save is refused.
    project.files['README.md'] = '# Theirs\n';
    server.handlers['files.write'] = () => {
      throw new RpcFail(FILES_ERRORS.changedOnDisk);
    };
    typeInto(ed.textarea, '# Mine\n');
    await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() =>
      expect(screen.getByRole('alert', { name: 'Changed on disk' })).toBeTruthy(),
    );
    expect(project.files['README.md']).toBe('# Theirs\n');

    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(editors.at(-1)?.textarea.value).toBe('# Theirs\n'));
    expect(screen.queryByRole('alert', { name: 'Changed on disk' })).toBeNull();
  });

  it('asks before closing a tab with unsaved edits; middle click and Ctrl+W close too', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace, context, app } = await renderChat();
    await openPanel(user);
    const ed = await openFile(user, 'README.md');
    typeInto(ed.textarea, '# Mine\n');
    await waitFor(() => expect(workspace.dirty('file:README.md')).toBe(true));

    await user.click(screen.getByRole('button', { name: 'Close README.md' }));
    let ask = await screen.findByRole('alertdialog');
    expect(ask.textContent).toContain('Close README.md without saving?');
    await user.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(workspace.tabs.map((t) => t.id)).toEqual(['chat', 'file:README.md']);

    // Ctrl+W acts on the file tab while it is shown, not on the chat's tab.
    render(TabsBar, { context });
    await fireEvent.keyDown(window, { key: 'w', ctrlKey: true });
    ask = await screen.findByRole('alertdialog');
    await user.click(within(ask).getByRole('button', { name: 'Close without saving' }));
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toEqual(['chat']));
    expect(screen.queryByRole('tablist', { name: 'Chat and files' })).toBeNull();
    expect(app.tabs.open).toEqual([KEY]);

    // A clean tab closes at once, with a middle click.
    await openFile(user, 'src/b.ts');
    await fireEvent(
      screen.getByRole('tab', { name: 'b.ts' }),
      new MouseEvent('auxclick', { button: 1, bubbles: true }),
    );
    await waitFor(() => expect(workspace.tabs.map((t) => t.id)).toEqual(['chat']));
  });

  it('shows images, and notes for binary, lossy and too large files', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const project = structuredClone(PROJECT);
    project.folders[''] = [
      entry('logo.png'),
      entry('data.bin'),
      entry('old.txt'),
      entry('big.log'),
    ];
    project.reads = {
      'logo.png': { kind: 'image', mime: 'image/png', base64: 'iVBOR', version: 'v0', size: 2048 },
      'data.bin': { kind: 'binary', version: 'v0', size: 4096 },
      'old.txt': { kind: 'text', content: 'caf�', version: 'v0', size: 4, eol: 'lf', lossy: true },
    };
    const { server } = await renderChat({ project });
    server.handlers['files.read'] = ((orig) => (params: unknown) => {
      if ((params as { path: string }).path === 'big.log') throw new RpcFail(FILES_ERRORS.tooLarge);
      return orig(params);
    })(server.handlers['files.read']!);
    await user.click(screen.getByRole('button', { name: 'Files panel' }));
    await waitFor(() => expect(row('logo.png')).toBeTruthy());

    await user.click(row('logo.png'));
    const img = await screen.findByRole('img', { name: 'logo.png' });
    expect(img.getAttribute('src')).toBe('data:image/png;base64,iVBOR');

    await user.click(row('data.bin'));
    expect((await screen.findByRole('note')).textContent).toContain("This file isn't text");

    await user.click(row('old.txt'));
    expect((await screen.findByRole('note')).textContent).toContain("isn't valid UTF-8");
    await waitFor(() => expect(editors.at(-1)?.readOnly).toBe(true));

    await user.click(row('big.log'));
    expect((await screen.findByRole('alert')).textContent).toContain('too large to open here');
  });

  it('remembers the tabs per chat', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await renderChat();
    await openPanel(user);
    await openFile(user, 'README.md');
    await waitFor(
      () =>
        expect(
          server
            .calls('uiState.set')
            .some((c) => (c.params as { key: string }).key === 'workspaces'),
        ).toBe(true),
      { timeout: 2000 },
    );
    const saved = server
      .calls('uiState.set')
      .filter((c) => (c.params as { key: string }).key === 'workspaces')
      .at(-1)!.params as { value: Record<string, unknown> };
    expect(saved.value[KEY]).toMatchObject({
      tabs: [{ kind: 'file', path: 'README.md' }],
      active: 'file:README.md',
      split: null,
    });
  });
});
