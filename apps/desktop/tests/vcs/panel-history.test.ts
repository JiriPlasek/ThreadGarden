import { GIT_ERRORS } from '@threadgarden/protocol';
import { fireEvent, waitFor, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { GIT_HISTORY_KEY } from '../../src/lib/state/settings.svelte';
import { GitStub } from '../git/stub';
import { dialog, panel, renderPanel } from './harness';

const copied: string[] = [];
vi.mock('../../src/lib/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/native')>()),
  copyText: async (t: string) => void copied.push(t),
}));

vi.setConfig({ testTimeout: 15_000 });

const button = (name: string | RegExp) => within(panel()).getByRole('button', { name });
const history = () => within(panel()).getByRole('list', { name: 'History' });
const commits = () =>
  within(history())
    .getAllByRole('button', { name: /^Commit / })
    .map((b) => b.getAttribute('data-summary'));

/** `n` commits after the first, `Change 1` … `Change n` (newest first in History). */
const many = (n: number) => {
  const stub = new GitStub({ files: { 'a.ts': '0\n' } });
  for (let i = 1; i <= n; i++) stub.commitFiles({ 'a.ts': `${i}\n` }, `Change ${i}`);
  return stub;
};

describe('the Git panel: History', () => {
  it('is collapsed at first, and remembered once opened', async () => {
    const { user, env, stub } = await renderPanel({ stub: many(2) });
    expect(button('History').getAttribute('aria-expanded')).toBe('false');
    expect(stub.calls('git.log')).toEqual([]);
    await user.click(button('History'));
    await waitFor(() => expect(commits()).toEqual(['Change 2', 'Change 1', 'First commit']));
    expect(env.app.settings.gitHistoryOpen).toBe(true);
    const saved = env.server
      .calls('uiState.set')
      .filter((c) => (c.params as { key: string }).key === GIT_HISTORY_KEY);
    expect(saved.at(-1)!.params).toEqual({ key: GIT_HISTORY_KEY, value: true });
  });

  it('loads more on scroll, each commit once', async () => {
    const stub = many(70);
    const { user } = await renderPanel({ stub });
    await user.click(button('History'));
    await waitFor(() => expect(commits()).toHaveLength(50));
    expect(stub.calls('git.log')).toEqual([{ sessionId: 's1', skip: 0, limit: 50 }]);
    // Two commits arrive meanwhile: the next page overlaps by two.
    stub.commitFiles({ 'a.ts': 'x\n' }, 'Late 1');
    stub.commitFiles({ 'a.ts': 'y\n' }, 'Late 2');
    await fireEvent.scroll(within(panel()).getByTestId('git-scroll'));
    await waitFor(() => expect(stub.calls('git.log')).toHaveLength(2));
    expect(stub.calls('git.log')[1]).toEqual({ sessionId: 's1', skip: 50, limit: 50 });
    await waitFor(() => expect(commits()).toHaveLength(71));
    expect(new Set(commits()).size).toBe(71);
    // No more: scrolling asks nothing.
    await fireEvent.scroll(within(panel()).getByTestId('git-scroll'));
    expect(stub.calls('git.log')).toHaveLength(2);
  });

  it('reloads when the repository changes (git.changed)', async () => {
    const stub = many(1);
    const { user } = await renderPanel({ stub });
    await user.click(button('History'));
    await waitFor(() => expect(commits()).toEqual(['Change 1', 'First commit']));
    stub.commitFiles({ 'a.ts': 'z\n' }, 'From a terminal');
    stub.changed();
    await waitFor(() => expect(commits()[0]).toBe('From a terminal'));
  });

  it('a commit opens to its message and files; a file opens its diff; the hash copies', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n', 'old.ts': 'same\n' } });
    const sha = stub.commitFiles(
      { 'a.ts': 'b\n', 'old.ts': null, 'new.ts': 'same\n' },
      'Rename and change\n\nThe long story.',
    );
    const { user, opened } = await renderPanel({ stub });
    await user.click(button('History'));
    await user.click(
      await within(history()).findByRole('button', { name: /^Commit .*Rename and change/ }),
    );
    const files = await within(panel()).findByRole('list', { name: `Files in ${sha.slice(0, 7)}` });
    expect(within(panel()).getByText('The long story.')).toBeTruthy();
    expect(
      within(files)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['a.ts, modified', 'new.ts, renamed from old.ts']);
    await user.click(within(files).getByRole('button', { name: 'new.ts, renamed from old.ts' }));
    expect(opened).toEqual([{ path: 'new.ts', orig: 'old.ts', source: `git:commit:${sha}` }]);
    await user.click(button('Copy hash'));
    expect(copied.at(-1)).toBe(sha);
  });

  it('draws the graph from the parents', async () => {
    const stub = many(2);
    const { user } = await renderPanel({ stub });
    await user.click(button('History'));
    await waitFor(() => expect(commits()).toHaveLength(3));
    expect(history().querySelectorAll('svg[data-graph]')).toHaveLength(3);
    expect(history().querySelectorAll('circle')).toHaveLength(3);
  });

  it('says so with no commits yet; Commit and status still work (Review Focus 5)', async () => {
    const stub = new GitStub();
    stub.write('a.ts', 'a\n');
    const { user } = await renderPanel({ stub });
    expect(button('Branch main')).toBeTruthy();
    expect(
      (within(panel()).getByRole('checkbox', { name: /^Amend/ }) as HTMLInputElement).disabled,
    ).toBe(true);
    await user.click(button('History'));
    expect(await within(panel()).findByText('No commits yet.')).toBeTruthy();
    await user.click(within(panel()).getByRole('button', { name: 'Stage a.ts' }));
    await user.type(within(panel()).getByRole('textbox', { name: 'Commit summary' }), 'Start');
    await waitFor(() => expect((button('Commit') as HTMLButtonElement).disabled).toBe(false));
    await user.click(button('Commit'));
    await waitFor(() => expect(commits()).toEqual(['Start']));
  });
});

describe('the Git panel: Stashes', () => {
  const stashed = () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    stub.write('a.ts', 'one\n');
    stub.handlers['git.stash']!({ message: 'first', includeUntracked: true });
    stub.write('a.ts', 'two\n');
    stub.handlers['git.stash']!({ message: 'second', includeUntracked: true });
    return stub;
  };

  it('is collapsed, with its count', async () => {
    await renderPanel({ stub: stashed() });
    const heading = button(/^Stashes/);
    expect(heading.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => expect(heading.textContent).toContain('2'));
  });

  it('stashes with a message, untracked files too', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    stub.write('a.ts', 'b\n');
    stub.write('new.ts', 'n\n');
    const { user } = await renderPanel({ stub });
    await user.click(button(/^Stashes/));
    await user.type(within(panel()).getByRole('textbox', { name: 'Stash message' }), 'wip');
    await user.click(button('Stash'));
    await waitFor(() => expect(stub.stashes).toHaveLength(1));
    expect(stub.calls('git.stash')).toEqual([
      { sessionId: 's1', message: 'wip', includeUntracked: true },
    ]);
    await waitFor(() => expect(within(panel()).getByText('On main: wip')).toBeTruthy());
    // Nothing left to stash.
    await user.click(button('Stash'));
    expect(await within(panel()).findByText('Nothing to stash.')).toBeTruthy();
  });

  it('applies, pops and drops by index, checked by sha', async () => {
    const stub = stashed();
    const { user } = await renderPanel({ stub });
    await user.click(button(/^Stashes/));
    const [second, first] = stub.stashes.map((s) => s.sha);
    await user.click(await within(panel()).findByRole('button', { name: 'Drop stash@{1}' }));
    const d = await dialog();
    expect(within(d).getByText('Drop stash@{1}?')).toBeTruthy();
    await user.click(within(d).getByRole('button', { name: 'Drop' }));
    await waitFor(() => expect(stub.stashes).toHaveLength(1));
    expect(stub.calls('git.stashDrop')).toEqual([{ sessionId: 's1', index: 1, expect: first }]);

    await user.click(await within(panel()).findByRole('button', { name: 'Pop stash@{0}' }));
    await waitFor(() => expect(stub.stashes).toHaveLength(0));
    expect(stub.calls('git.stashApply')).toEqual([
      { sessionId: 's1', index: 0, expect: second, pop: true },
    ]);
    expect(stub.worktree.get('a.ts')).toBe('two\n');
  });

  it('a stash that moved meanwhile is not touched (STALE), and the list reloads', async () => {
    const stub = stashed();
    const { user } = await renderPanel({ stub });
    await user.click(button(/^Stashes/));
    await within(panel()).findByRole('button', { name: 'Apply stash@{0}' });
    const lists = stub.calls('git.stashList').length;
    stub.fail('git.stashApply', GIT_ERRORS.stale, 'stash@{0} is another stash now.');
    await user.click(within(panel()).getByRole('button', { name: 'Apply stash@{0}' }));
    expect((await within(panel()).findByRole('alert')).textContent).toContain(
      'The stashes changed. Look again before you try once more.',
    );
    await waitFor(() => expect(stub.calls('git.stashList').length).toBeGreaterThan(lists));
    expect(stub.worktree.get('a.ts')).toBe('a\n');
  });
});
