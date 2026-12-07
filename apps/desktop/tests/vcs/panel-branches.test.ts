import { GIT_ERRORS } from '@threadgarden/protocol';
import { screen, waitFor, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { GitStub } from '../git/stub';
import { dialog, openMenu, panel, renderPanel } from './harness';

vi.setConfig({ testTimeout: 15_000 });

const button = (name: string | RegExp) => within(panel()).getByRole('button', { name });
const alert = () => within(panel()).findByRole('alert');

/** `main` pushed to origin, a local `feature/old` merged, and `feature/y` only on origin (fetched). */
const repo = () => {
  const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
  stub.branches.set('feature/old', { sha: stub.head, upstream: null });
  stub.remoteCommit('feature/y', { 'y.ts': 'y\n' }, 'Their feature');
  stub.tracking.set('origin/feature/y', stub.remote.get('origin/feature/y')!);
  return stub;
};

describe('the Git panel: the branch bar', () => {
  it('shows the branch and how far it is from its upstream', async () => {
    const stub = repo();
    stub.commitFiles({ 'a.ts': 'b\n' }, 'Mine');
    stub.remoteCommit('main', { 'c.ts': 'c\n' });
    stub.tracking.set('origin/main', stub.remote.get('origin/main')!);
    await renderPanel({ stub });
    expect(button('Branch main').textContent).toContain('main');
    expect(within(panel()).getByTitle('1 commit to push')).toBeTruthy();
    expect(within(panel()).getByTitle('1 commit to pull')).toBeTruthy();
  });

  it('the branch menu lists local branches, then remote-only ones under their remote', async () => {
    const { user } = await renderPanel({ stub: repo() });
    await openMenu(user, button('Branch main'));
    const items = (await screen.findAllByRole('menuitem')).map((m) => m.textContent?.trim());
    expect(items).toEqual([
      'feature/old',
      'main',
      'origin/feature/y',
      'New branch…',
      'Delete feature/old…',
    ]);
    expect(screen.getByText('origin', { selector: '[data-menu-label]' })).toBeTruthy();
  });

  it('switches to a local branch, and checks out a remote one as tracking', async () => {
    const stub = repo();
    const { user } = await renderPanel({ stub });
    await openMenu(user, button('Branch main'));
    await user.click(await screen.findByRole('menuitem', { name: 'feature/old' }));
    await waitFor(() => expect(button('Branch feature/old')).toBeTruthy());
    expect(stub.calls('git.checkout')).toEqual([{ sessionId: 's1', branch: 'feature/old' }]);

    await openMenu(user, button('Branch feature/old'));
    await user.click(await screen.findByRole('menuitem', { name: 'origin/feature/y' }));
    await waitFor(() => expect(button('Branch feature/y')).toBeTruthy());
    expect(stub.calls('git.checkout')[1]).toEqual({
      sessionId: 's1',
      branch: 'feature/y',
      remote: 'origin',
    });
  });

  it('creates a branch from here and switches to it', async () => {
    const stub = repo();
    const { user } = await renderPanel({ stub });
    await openMenu(user, button('Branch main'));
    await user.click(await screen.findByRole('menuitem', { name: 'New branch…' }));
    const name = within(panel()).getByRole('textbox', { name: 'New branch name' });
    await user.type(name, 'feature/z{Enter}');
    await waitFor(() => expect(button('Branch feature/z')).toBeTruthy());
    expect(stub.calls('git.createBranch')).toEqual([
      { sessionId: 's1', name: 'feature/z', checkout: true },
    ]);
  });

  it('deletes a merged branch after a confirm, and shows git refusing an unmerged one', async () => {
    const stub = repo();
    const { user } = await renderPanel({ stub });
    await openMenu(user, button('Branch main'));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete feature/old…' }));
    const d = await dialog();
    expect(within(d).getByText('Delete branch feature/old?')).toBeTruthy();
    await user.click(within(d).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(stub.branches.has('feature/old')).toBe(false));

    stub.fail(
      'git.deleteBranch',
      GIT_ERRORS.failed,
      "error: The branch 'feature/wip' is not fully merged.",
    );
    stub.branches.set('feature/wip', { sha: stub.head, upstream: null });
    stub.changed();
    await openMenu(user, button('Branch main'));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete feature/wip…' }));
    await user.click(within(await dialog()).getByRole('button', { name: 'Delete' }));
    expect((await alert()).textContent).toContain(
      "error: The branch 'feature/wip' is not fully merged.",
    );
  });

  it('a switch refused for local changes offers Stash and switch, then Apply (DIRTY)', async () => {
    const stub = repo();
    stub.write('a.ts', 'mine\n');
    stub.write('new.ts', 'new\n');
    // git refuses the switch (feature/old changes a.ts in git's eyes).
    stub.fail(
      'git.checkout',
      GIT_ERRORS.dirty,
      'error: Your local changes to the following files would be overwritten by checkout:\n\ta.ts\nPlease commit your changes or stash them before you switch branches.\nAborting',
    );
    const { user } = await renderPanel({ stub });
    await openMenu(user, button('Branch main'));
    await user.click(await screen.findByRole('menuitem', { name: 'feature/old' }));
    const a = await alert();
    expect(a.textContent).toContain(
      'Your local changes to the following files would be overwritten',
    );
    await user.click(within(a).getByRole('button', { name: 'Stash and switch' }));
    await waitFor(() => expect(button('Branch feature/old')).toBeTruthy());
    expect(stub.calls('git.stash')).toEqual([
      { sessionId: 's1', message: 'Before switching to feature/old', includeUntracked: true },
    ]);
    // Nothing popped: the stash stays, and the panel says where the changes went.
    expect(stub.stashes).toHaveLength(1);
    expect(stub.stashes[0]!.message).toBe('On main: Before switching to feature/old');
    const line = within(panel()).getByText(
      'Your changes are in the stash "Before switching to feature/old".',
    );
    expect(line).toBeTruthy();
    expect(stub.worktree.has('new.ts')).toBe(false);

    await user.click(button('Apply'));
    await waitFor(() => expect(stub.worktree.get('new.ts')).toBe('new\n'));
    expect(stub.worktree.get('a.ts')).toBe('mine\n');
    const apply = stub.calls('git.stashApply')[0]!;
    expect(apply).toEqual({ sessionId: 's1', index: 0, expect: stub.stashes[0]!.sha, pop: false });
    await waitFor(() =>
      expect(within(panel()).queryByText(/Your changes are in the stash/)).toBeNull(),
    );
  });

  it('the stash line goes once its stash is popped from the Stashes list', async () => {
    const stub = repo();
    stub.write('a.ts', 'mine\n');
    stub.fail('git.checkout', GIT_ERRORS.dirty, 'error: Your local changes would be overwritten');
    const { user } = await renderPanel({ stub });
    await openMenu(user, button('Branch main'));
    await user.click(await screen.findByRole('menuitem', { name: 'feature/old' }));
    await user.click(within(await alert()).getByRole('button', { name: 'Stash and switch' }));
    await within(panel()).findByText(/Your changes are in the stash/);
    await user.click(button(/^Stashes/));
    await user.click(await within(panel()).findByRole('button', { name: 'Pop stash@{0}' }));
    await waitFor(() => expect(stub.stashes).toHaveLength(0));
    // Its Apply would find nothing (or another stash): the line is gone.
    await waitFor(() =>
      expect(within(panel()).queryByText(/Your changes are in the stash/)).toBeNull(),
    );
    expect(stub.worktree.get('a.ts')).toBe('mine\n');
  });

  it('Fetch, Pull and Push run git', async () => {
    const stub = repo();
    stub.commitFiles({ 'a.ts': 'b\n' }, 'Mine');
    const { user } = await renderPanel({ stub });
    await user.click(button('Fetch'));
    await waitFor(() => expect(stub.calls('git.fetch')).toHaveLength(1));
    await user.click(button('Pull'));
    await waitFor(() => expect(stub.calls('git.pull')).toHaveLength(1));
    await user.click(button('Push'));
    await waitFor(() => expect(stub.calls('git.push')).toEqual([{ sessionId: 's1' }]));
    expect(stub.remote.get('origin/main')).toBe(stub.head);
  });

  it('shows Publish for a branch with no upstream', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    stub.remotes.add('origin');
    const { user } = await renderPanel({ stub });
    expect(within(panel()).queryByRole('button', { name: 'Push' })).toBeNull();
    await user.click(button('Publish'));
    await waitFor(() =>
      expect(stub.calls('git.push')).toEqual([{ sessionId: 's1', publish: true }]),
    );
    await waitFor(() => expect(button('Push')).toBeTruthy());
  });

  it('says there is no remote instead of Publish when there is none', async () => {
    await renderPanel({ stub: new GitStub({ files: { 'a.ts': 'a\n' } }) });
    expect(within(panel()).queryByRole('button', { name: 'Publish' })).toBeNull();
    expect(within(panel()).getByText('This repository has no remote.')).toBeTruthy();
  });

  it('says the upstream is gone', async () => {
    const stub = repo();
    stub.remoteDelete('main');
    stub.tracking.delete('origin/main');
    await renderPanel({ stub });
    expect(within(panel()).getByText('Upstream gone')).toBeTruthy();
  });

  it('a push needing a login says how to set one up (AUTH)', async () => {
    const stub = repo();
    stub.needsLogin = true;
    const { user } = await renderPanel({ stub });
    await user.click(button('Push'));
    const a = await alert();
    expect(a.textContent).toContain(
      'Push needs a login on wobble. Set up an SSH key or run `gh auth setup-git` there.',
    );
    // A sentence of ours, not git's output: no fixed-width block.
    expect(a.querySelector('pre')).toBeNull();
  });

  it('a refused push says to pull first (REJECTED), a diverged pull says so (DIVERGED)', async () => {
    const stub = repo();
    stub.commitFiles({ 'a.ts': 'mine\n' }, 'Mine');
    stub.remoteCommit('main', { 'c.ts': 'c\n' });
    const { user } = await renderPanel({ stub });
    await user.click(button('Push'));
    expect((await alert()).textContent).toContain('The remote has new commits. Pull first.');
    await user.click(button('Pull'));
    await waitFor(async () =>
      expect((await alert()).textContent).toContain(
        'The branches have diverged. Pull with merge or rebase in a terminal for now.',
      ),
    );
  });

  it('a pull that stops on conflicts shows the rebase (CONFLICT)', async () => {
    const stub = repo();
    stub.pullStrategy = 'rebase';
    stub.commitFiles({ 'a.ts': 'mine\n' }, 'Mine');
    stub.remoteCommit('main', { 'a.ts': 'theirs\n' });
    const { user } = await renderPanel({ stub });
    await user.click(button('Pull'));
    await waitFor(() =>
      expect(within(panel()).getByRole('region', { name: /^Rebasing/ })).toBeTruthy(),
    );
    expect(
      (within(panel()).getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('a detached HEAD says so; Push is off, Commit works (Review Focus 5)', async () => {
    const stub = repo();
    stub.detach();
    stub.stageText('a.ts', 'b\n');
    const { user } = await renderPanel({ stub });
    const short = stub.head!.slice(0, 7);
    expect(button(`Detached at ${short}`)).toBeTruthy();
    expect(button(/^Push/).getAttribute('aria-label')).toBe('Push. Not on a branch.');
    expect(button(/^Push/).getAttribute('aria-disabled')).toBe('true');
    await user.type(within(panel()).getByRole('textbox', { name: 'Commit summary' }), 'Detached');
    await user.click(button('Commit'));
    await waitFor(() => expect(stub.calls('git.commit')).toHaveLength(1));
  });
});
