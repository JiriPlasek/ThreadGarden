import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { tick } from 'svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QuickSwitcher from '../../src/lib/components/QuickSwitcher.svelte';
import QuickOpen from '../../src/lib/components/files/QuickOpen.svelte';
import { editorFocus } from '../../src/lib/files/editor-focus.svelte';
import { PROJECT, renderChat } from './chat-harness';
import { editors, resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

beforeEach(() => resetFakes());

const dialog = () => screen.queryByRole('dialog', { name: 'Open a file' });
const input = () => screen.getByRole('combobox', { name: 'Find a file by name' });
const options = () =>
  within(screen.getByRole('listbox', { name: 'Files' }))
    .queryAllByRole('option')
    .map((o) => o.getAttribute('data-path'));
const ctrlP = (target: Element = document.body) =>
  fireEvent.keyDown(target, { key: 'p', code: 'KeyP', ctrlKey: true });

const withQuickOpen = async (o: Parameters<typeof renderChat>[0] = {}) => {
  const env = await renderChat(o);
  render(QuickOpen, { context: env.context });
  return env;
};

describe('quick open (Ctrl+P)', () => {
  it("opens a file of the chat's folder by name, and its editor takes the focus", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace, server } = await withQuickOpen();
    const key = await ctrlP();
    // Never the webview's own Ctrl+P (print).
    expect(key).toBe(false);
    await waitFor(() => expect(dialog()).toBeTruthy());
    expect(document.activeElement).toBe(input());
    // Nothing typed: the folder's files.
    await waitFor(() => expect(options()).toEqual(['README.md', 'src/a.ts', 'src/b.ts']));

    await user.type(input(), 'a.ts');
    await waitFor(() => expect(options()).toEqual(['src/a.ts']));
    const suggest = server.calls('files.suggest').at(-1)!.params as Record<string, unknown>;
    expect(suggest).toMatchObject({ query: 'a.ts' });
    // Its icon, its name and its folder.
    const row = screen.getByRole('option', { name: /a\.ts/ });
    expect(row.querySelector('img[data-file-icon="typescript"]')).toBeTruthy();
    expect(row.textContent).toContain('src');

    await user.keyboard('{Enter}');
    await waitFor(() => expect(dialog()).toBeNull());
    expect(workspace.active).toBe('file:src/a.ts');
    await waitFor(() => expect(editors.at(-1)?.options.path).toBe('src/a.ts'));
    await waitFor(() => expect(document.activeElement).toBe(editors.at(-1)!.textarea));
  });

  it('opens the file in the editor group last used, not beside the chat', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace } = await withQuickOpen();
    workspace.open({ kind: 'file', path: 'src/b.ts' });
    workspace.splitTab('file:src/b.ts', 'right');
    const editorGroup = workspace.layout.groupOf('file:src/b.ts');
    // Typing in the chat: its group has the focus.
    workspace.activate('chat');
    await ctrlP();
    await waitFor(() => expect(options()).toContain('src/a.ts'));
    await user.type(input(), 'a.ts');
    await waitFor(() => expect(options()).toEqual(['src/a.ts']));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(workspace.active).toBe('file:src/a.ts'));
    expect(workspace.layout.groupOf('file:src/a.ts')).toBe(editorGroup);
  });

  it('moves with the arrows and Ctrl+P, and a click opens too', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace } = await withQuickOpen();
    await ctrlP();
    await waitFor(() => expect(options()).toHaveLength(3));
    const selected = () =>
      screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.dataset
        .path;
    expect(selected()).toBe('README.md');
    await user.keyboard('{ArrowDown}');
    expect(selected()).toBe('src/a.ts');
    await ctrlP(input());
    expect(selected()).toBe('src/b.ts');
    await user.keyboard('{ArrowDown}');
    expect(selected()).toBe('README.md');
    await user.keyboard('{ArrowUp}');
    expect(selected()).toBe('src/b.ts');
    expect(input().getAttribute('aria-activedescendant')).toBe(
      screen.getByRole('option', { name: /b\.ts/ }).id,
    );

    await user.click(screen.getByRole('option', { name: /README/ }));
    await waitFor(() => expect(workspace.active).toBe('file:README.md'));
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it('lists the chat’s open files first, and only files', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace, server } = await withQuickOpen();
    workspace.open({ kind: 'file', path: 'src/b.ts' });
    server.handlers['files.suggest'] = () => [
      { path: 'src/', kind: 'dir' },
      { path: 'README.md', kind: 'file' },
      { path: 'src/b.ts', kind: 'file' },
    ];
    await ctrlP();
    await waitFor(() => expect(options()).toEqual(['src/b.ts', 'README.md']));
    await user.type(input(), 'b');
    await waitFor(() => expect(server.calls('files.suggest').length).toBeGreaterThan(1));
    await waitFor(() => expect(options()).toEqual(['README.md', 'src/b.ts']));
  });

  it('Enter while a query is out waits for its files, never opening a stale row', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { workspace, server } = await withQuickOpen();
    const answers = new Map<string, (files: { path: string; kind: 'file' }[]) => void>();
    server.handlers['files.suggest'] = (params: unknown) => {
      const { query } = params as { query: string };
      if (query === '') return [{ path: 'README.md', kind: 'file' }];
      return new Promise((resolve) => answers.set(query, resolve));
    };
    await ctrlP();
    await waitFor(() => expect(options()).toEqual(['README.md']));
    await user.type(input(), 'ab');
    await waitFor(() => expect(answers.has('ab')).toBe(true));
    // Enter before any answer: README.md (the empty query's) must not open.
    await user.keyboard('{Enter}');
    expect(dialog()).toBeTruthy();
    answers.get('ab')!([{ path: 'src/ab.ts', kind: 'file' }]);
    answers.get('a')!([{ path: 'src/a.ts', kind: 'file' }]);
    await waitFor(() => expect(workspace.active).toBe('file:src/ab.ts'));
    await waitFor(() => expect(dialog()).toBeNull());
    const ids = workspace.tabs.map((t) => t.id);
    expect(ids).not.toContain('file:README.md');
    expect(ids).not.toContain('file:src/a.ts');
  });

  it('answers out of order: the later query keeps its files listed', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { server } = await withQuickOpen();
    const answers = new Map<string, (files: { path: string; kind: 'file' }[]) => void>();
    server.handlers['files.suggest'] = (params: unknown) => {
      const { query } = params as { query: string };
      if (query === '') return [];
      return new Promise((resolve) => answers.set(query, resolve));
    };
    await ctrlP();
    await user.type(input(), 'ab');
    await waitFor(() => expect(answers.has('ab')).toBe(true));
    answers.get('ab')!([{ path: 'src/ab.ts', kind: 'file' }]);
    await waitFor(() => expect(options()).toEqual(['src/ab.ts']));
    answers.get('a')!([{ path: 'src/a.ts', kind: 'file' }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(options()).toEqual(['src/ab.ts']);
  });

  it('Ctrl+P goes by the letter, as the help names it (Dvorak types P on the R key)', async () => {
    await withQuickOpen();
    await fireEvent.keyDown(document.body, { key: 'r', code: 'KeyP', ctrlKey: true });
    expect(dialog()).toBeNull();
    await fireEvent.keyDown(document.body, { key: 'p', code: 'KeyR', ctrlKey: true });
    await waitFor(() => expect(dialog()).toBeTruthy());
  });

  it('Ctrl+K over quick open does not stack the quick switcher on it', async () => {
    const env = await withQuickOpen();
    render(QuickSwitcher, { context: env.context });
    await ctrlP();
    await waitFor(() => expect(dialog()).toBeTruthy());
    await fireEvent.keyDown(input(), { key: 'k', code: 'KeyK', ctrlKey: true });
    await tick();
    expect(screen.queryByRole('dialog', { name: 'Quick switcher' })).toBeNull();
    expect(dialog()).toBeTruthy();
  });

  it('an image opened from it leaves no focus request behind', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const project = structuredClone(PROJECT);
    project.files['logo.png'] = '';
    project.reads = {
      'logo.png': { kind: 'image', mime: 'image/png', base64: 'iVBOR', version: 'v0', size: 2048 },
    };
    const { workspace } = await withQuickOpen({ project });
    await ctrlP();
    await user.type(input(), 'logo');
    await waitFor(() => expect(options()).toEqual(['logo.png']));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(workspace.active).toBe('file:logo.png'));
    await screen.findByRole('img', { name: 'logo.png' });
    await waitFor(() => expect(editorFocus.doc).toBeNull());
  });

  it('says so when nothing matches, and Esc closes it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await withQuickOpen();
    await ctrlP();
    await waitFor(() => expect(dialog()).toBeTruthy());
    await user.type(input(), 'zzz');
    await screen.findByText('No files match.');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it('a machine without the files methods says so', async () => {
    await withQuickOpen({ capabilities: ['remote'] });
    await ctrlP();
    await waitFor(() => expect(dialog()).toBeTruthy());
    expect(within(dialog()!).getByText(/Not supported on/)).toBeTruthy();
  });

  it('does nothing without a chat in front, or over another dialog', async () => {
    const { app } = await withQuickOpen();
    app.tabs.showAnalytics();
    await ctrlP();
    expect(dialog()).toBeNull();
    app.tabs.closeAnalytics();
    const other = document.createElement('div');
    other.setAttribute('role', 'dialog');
    document.body.append(other);
    await ctrlP();
    expect(dialog()).toBeNull();
    other.remove();
  });
});
