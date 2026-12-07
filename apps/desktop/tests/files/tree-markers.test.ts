import { FILES_CAPABILITY, GIT_CAPABILITY } from '@threadgarden/protocol';
import { screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GitStub } from '../git/stub';
import { entry, PROJECT, renderChat, row, tree, type Project } from './chat-harness';
import { resetFakes } from './fake-editor';

vi.mock('../../src/lib/editor/load', () => import('./fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

beforeEach(() => resetFakes());

const PROJECT_WITH_NOTES: Project = {
  ...PROJECT,
  folders: {
    ...PROJECT.folders,
    '': [...PROJECT.folders['']!, entry('notes.md')],
    src: [...PROJECT.folders.src!, entry('lib', 'folder')],
    'src/lib': [entry('deep.ts')],
  },
};

/**
 * The chat's folder is `app` in a repository: `app/src/a.ts` modified,
 * `app/README.md` untracked, `app/src/b.ts` in conflict, `app/src/lib/deep.ts`
 * staged, `app/src/new.ts` deleted on disk, and `other/x.ts` changed outside
 * the chat's folder.
 */
const repo = (): GitStub => {
  const stub = new GitStub({
    chatPrefix: 'app',
    files: {
      'app/src/a.ts': 'export const a = 0;\n',
      'app/src/b.ts': 'b\n',
      'app/src/lib/deep.ts': 'deep\n',
      'app/src/new.ts': 'new\n',
      'app/notes.md': 'notes\n',
      'other/x.ts': 'x\n',
    },
  });
  stub.write('app/src/a.ts', 'export const a = 1;\n');
  stub.write('app/README.md', '# Hello\n');
  stub.stageText('app/src/lib/deep.ts', 'deeper\n');
  stub.write('app/src/new.ts', null);
  stub.write('other/x.ts', 'y\n');
  stub.startMerge({ ref: 'feature/x', conflicts: ['app/src/b.ts'] });
  return stub;
};

const withGit = async (stub = repo()) => {
  const env = await renderChat({
    project: PROJECT_WITH_NOTES,
    capabilities: ['remote', FILES_CAPABILITY, GIT_CAPABILITY],
  });
  stub.serve(env.server);
  return { ...env, stub };
};

/** Opens the Files panel (its rows' names may carry a git status). */
const openPanel = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('button', { name: 'Files panel' }));
  await waitFor(() =>
    expect(within(tree()).getByRole('treeitem', { name: /^README\.md/ })).toBeTruthy(),
  );
};

/** A row's git letter (or mark), as shown at its right. */
const markOf = (el: HTMLElement): HTMLElement | null => el.querySelector('[data-git-mark]');

describe('git status in the Files tree', () => {
  it('shows each file its letter at the right, in its tone; a folder with changes gets a dot', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { stub } = await withGit();
    await openPanel(user);
    await waitFor(() => expect(stub.calls('git.status').length).toBeGreaterThan(0));

    await waitFor(() => expect(markOf(row('README.md, untracked'))?.textContent).toBe('U'));
    const readme = markOf(row('README.md, untracked'))!;
    expect(readme.className).toContain('ml-auto');
    expect(readme.className).toContain('text-success-700');
    expect(readme.title).toBe('Untracked');
    // Unchanged: no letter.
    expect(markOf(row('notes.md'))).toBeNull();
    // A folder holding changes: a dot, not a letter.
    expect(row('src, has changes').querySelector('[data-git-dot]')).toBeTruthy();

    await user.click(row('src, has changes'));
    await waitFor(() => expect(row('a.ts, modified')).toBeTruthy());
    expect(markOf(row('a.ts, modified'))?.textContent).toBe('M');
    expect(markOf(row('a.ts, modified'))?.className).toContain('text-amber-700');
    // A conflict: the warning mark, in the destructive tone.
    const conflict = markOf(row('b.ts, conflict'))!;
    expect(conflict.querySelector('svg')).toBeTruthy();
    expect(conflict.className).toContain('text-destructive');
    // Every folder above a change has the dot.
    expect(row('lib, has changes').querySelector('[data-git-dot]')).toBeTruthy();
    await user.click(row('lib, has changes'));
    await waitFor(() => expect(markOf(row('deep.ts, modified'))?.textContent).toBe('M'));
  });

  it("leaves out what is outside the chat's folder", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { stub } = await withGit();
    await openPanel(user);
    await waitFor(() => expect(stub.calls('git.status').length).toBeGreaterThan(0));
    await waitFor(() => expect(row('README.md, untracked')).toBeTruthy());
    const names = within(tree())
      .getAllByRole('treeitem')
      .map((r) => r.textContent ?? '');
    expect(names.some((n) => n.includes('x.ts') || n.includes('other'))).toBe(false);
  });

  it('dims ignored entries when hidden files show', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await withGit();
    await openPanel(user);
    await user.click(screen.getByRole('button', { name: 'Show hidden files' }));
    expect(row('node_modules').className).toContain('opacity-60');
    expect(markOf(row('node_modules'))).toBeNull();
  });

  it('marks the Changed rows too; a file deleted in git is struck through', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { stub } = await withGit();
    await openPanel(user);
    await waitFor(() => expect(stub.calls('git.status').length).toBeGreaterThan(0));
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: 'Changes to src/a.ts, edited, modified in git' }),
      ).not.toHaveLength(0),
    );
    const a = screen.getAllByRole('button', {
      name: 'Changes to src/a.ts, edited, modified in git',
    })[0]!;
    expect(markOf(a)?.textContent).toBe('M');
    expect(markOf(a)?.className).toContain('ml-auto');
    const gone = screen.getByRole('button', { name: 'Changes to src/new.ts, new, deleted in git' });
    expect(markOf(gone)?.textContent).toBe('D');
    expect(within(gone).getByText('new.ts').className).toContain('line-through');
  });

  it('follows the status live: a change in the repository shows at once', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { stub } = await withGit();
    await openPanel(user);
    await waitFor(() => expect(row('README.md, untracked')).toBeTruthy());
    expect(markOf(row('notes.md'))).toBeNull();
    // Claude stages README.md and edits notes.md from a terminal.
    stub.stageText('app/README.md', '# Hello\n');
    stub.write('app/notes.md', 'more notes\n');
    stub.changed();
    await waitFor(() => expect(markOf(row('README.md, added'))?.textContent).toBe('A'));
    expect(markOf(row('notes.md, modified'))?.textContent).toBe('M');
  });

  it("a git diff tab is named, and its file picked in the tree, by its path in the chat's folder", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { stub, workspace } = await withGit();
    await openPanel(user);
    await waitFor(() => expect(row('README.md, untracked')).toBeTruthy());
    await waitFor(() => expect(stub.calls('git.status').length).toBeGreaterThan(0));
    workspace.open({ kind: 'file', path: 'notes.md' });
    workspace.openGitDiff({ path: 'app/README.md', source: 'git:unstaged' });
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Changes to README.md, unstaged' })).toBeTruthy(),
    );
    await waitFor(() =>
      expect(row('README.md, untracked').getAttribute('aria-selected')).toBe('true'),
    );
    expect(row('notes.md').getAttribute('aria-selected')).toBe('false');
  });

  it('a machine without git shows no marks and asks for none', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const env = await renderChat({ project: PROJECT_WITH_NOTES });
    const stub = repo();
    stub.serve(env.server);
    await openPanel(user);
    expect(markOf(row('README.md'))).toBeNull();
    expect(stub.calls('git.status')).toHaveLength(0);
  });
});
