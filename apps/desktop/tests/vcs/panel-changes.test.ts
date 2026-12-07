import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { GitStub, everyState } from '../git/stub';
import { dialog, list, panel, queryList, renderPanel, rowButton, rows } from './harness';

vi.setConfig({ testTimeout: 15_000 });

describe('the Git panel: Changes', () => {
  it('lists Unstaged, Staged and Elsewhere with their letters and counts', async () => {
    await renderPanel();
    // Paths are shown relative to the chat's folder (packages/a).
    expect(rows('Unstaged')).toEqual([
      'U back.ts',
      'M both.ts',
      'D deleted.ts',
      'M modified.ts',
      'M run.sh',
      'U untracked.ts',
    ]);
    expect(rows('Staged')).toEqual([
      'A added.ts',
      'D back.ts',
      'M both.ts',
      'R new-name.ts',
      'M staged.ts',
    ]);
    expect(rows('Elsewhere in the repository')).toEqual([
      'M packages/b/one.ts',
      'M packages/b/two.ts',
    ]);
    const heading = (name: RegExp) => within(panel()).getByRole('button', { name });
    expect(heading(/^Unstaged/).textContent).toContain('6');
    expect(heading(/^Staged/).textContent).toContain('5');
    expect(heading(/^Elsewhere in the repository/).textContent).toContain('2');
  });

  it('says so when there is nothing to commit', async () => {
    await renderPanel({ stub: new GitStub({ files: { 'a.ts': 'a\n' } }) });
    expect(within(panel()).getByText('No changes.')).toBeTruthy();
    expect(queryList('Unstaged')).toBeNull();
  });

  it('opens a diff with a click or Enter, unstaged or staged', async () => {
    const { user, opened } = await renderPanel();
    await user.click(rowButton('Unstaged', 'modified.ts'));
    rowButton('Staged', 'staged.ts').focus();
    await user.keyboard('{Enter}');
    await user.click(rowButton('Elsewhere in the repository', 'packages/b/one.ts'));
    expect(opened).toEqual([
      { path: 'packages/a/modified.ts', source: 'git:unstaged' },
      { path: 'packages/a/staged.ts', source: 'git:staged' },
      { path: 'packages/b/one.ts', source: 'git:staged' },
    ]);
  });

  it('Space stages the focused unstaged row and unstages a staged one', async () => {
    const { user, stub, opened } = await renderPanel();
    rowButton('Unstaged', 'modified.ts').focus();
    await user.keyboard(' ');
    await waitFor(() => expect(rows('Staged')).toContain('M modified.ts'));
    expect(stub.calls('git.stage')).toEqual([
      { sessionId: 's1', paths: ['packages/a/modified.ts'] },
    ]);
    expect(rows('Unstaged')).not.toContain('M modified.ts');

    rowButton('Staged', 'staged.ts').focus();
    await user.keyboard(' ');
    await waitFor(() => expect(rows('Unstaged')).toContain('M staged.ts'));
    expect(stub.calls('git.unstage')).toEqual([
      { sessionId: 's1', paths: ['packages/a/staged.ts'] },
    ]);
    // Space didn't open anything.
    expect(opened).toEqual([]);
  });

  it("Stage all and Unstage all cover only the chat's folder", async () => {
    const { user, stub } = await renderPanel();
    stub.write('packages/b/three.ts', 'three\n');
    await user.click(within(panel()).getByRole('button', { name: 'Refresh Git' }));
    await waitFor(() =>
      expect(rows('Elsewhere in the repository')).toContain('U packages/b/three.ts'),
    );

    await user.click(within(panel()).getByRole('button', { name: 'Stage all' }));
    await waitFor(() => expect(queryList('Unstaged')).toBeNull());
    expect(stub.calls('git.stage').at(-1)!.paths).toEqual([
      'packages/a/back.ts',
      'packages/a/both.ts',
      'packages/a/deleted.ts',
      'packages/a/modified.ts',
      'packages/a/run.sh',
      'packages/a/untracked.ts',
    ]);
    // Elsewhere keeps its unstaged file.
    expect(rows('Elsewhere in the repository')).toContain('U packages/b/three.ts');

    await user.click(within(panel()).getByRole('button', { name: 'Unstage all' }));
    await waitFor(() => expect(queryList('Staged')).toBeNull());
    expect(stub.calls('git.unstage').at(-1)!.paths).not.toContain('packages/b/one.ts');
    expect(rows('Elsewhere in the repository')).toEqual([
      'M packages/b/one.ts',
      'U packages/b/three.ts',
      'M packages/b/two.ts',
    ]);
  });

  it('Elsewhere rows stage and unstage but never discard (Review Focus 4)', async () => {
    const stub = everyState({ merging: false });
    stub.write('packages/b/three.ts', 'three\n');
    stub.write('packages/b/one.ts', '1\nmore\nand more\n');
    const { user } = await renderPanel({ stub });
    const elsewhere = list('Elsewhere in the repository');
    expect(within(elsewhere).queryAllByRole('button', { name: /^Discard/ })).toEqual([]);
    expect(
      within(elsewhere).getByRole('button', { name: 'Stage packages/b/three.ts' }),
    ).toBeTruthy();
    expect(
      within(elsewhere).getByRole('button', { name: 'Unstage packages/b/two.ts' }),
    ).toBeTruthy();
    // Inside the chat's folder, unstaged rows have Discard.
    expect(
      within(list('Unstaged')).getByRole('button', { name: 'Discard changes to modified.ts' }),
    ).toBeTruthy();
    // Staged rows don't.
    expect(within(list('Staged')).queryAllByRole('button', { name: /^Discard/ })).toEqual([]);

    await user.click(within(elsewhere).getByRole('button', { name: 'Stage packages/b/three.ts' }));
    await waitFor(() =>
      expect(rows('Elsewhere in the repository')).toContain('A packages/b/three.ts'),
    );
  });

  it('Discard confirms with the file name, then restores it', async () => {
    const stub = new GitStub({ files: { 'src/a.ts': 'a\n' } });
    stub.write('src/a.ts', 'a\nb\n');
    const { user } = await renderPanel({ stub });
    await user.click(
      within(list('Unstaged')).getByRole('button', { name: 'Discard changes to src/a.ts' }),
    );
    const d = await dialog();
    expect(within(d).getByText('Discard changes to src/a.ts?')).toBeTruthy();
    // Nothing untracked: no bin line, and nothing asked of the bin.
    expect(d.textContent).not.toMatch(/Trash|bin/);
    await user.click(within(d).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(stub.calls('git.discard')).toEqual([{ sessionId: 's1', paths: ['src/a.ts'] }]);
    await waitFor(() => expect(within(panel()).getByText('No changes.')).toBeTruthy());
  });

  it('Cancel discards nothing', async () => {
    const stub = new GitStub({ files: { 'src/a.ts': 'a\n' } });
    stub.write('src/a.ts', 'a\nb\n');
    const { user } = await renderPanel({ stub });
    await user.click(
      within(list('Unstaged')).getByRole('button', { name: 'Discard changes to src/a.ts' }),
    );
    await user.click(within(await dialog()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(stub.calls('git.discard')).toEqual([]);
    expect(stub.worktree.get('src/a.ts')).toBe('a\nb\n');
  });

  it('an untracked file gets the bin line, and goes to the bin', async () => {
    const stub = new GitStub({ files: { 'src/a.ts': 'a\n' } });
    stub.write('src/new.ts', 'new\n');
    const { user } = await renderPanel({ stub });
    await user.click(
      within(list('Unstaged')).getByRole('button', { name: 'Discard changes to src/new.ts' }),
    );
    const d = await dialog();
    expect(within(d).getByText('Discard changes to src/new.ts?')).toBeTruthy();
    expect(within(d).getByText('src/new.ts is new, so it goes to the Trash.')).toBeTruthy();
    await user.click(within(d).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(stub.worktree.has('src/new.ts')).toBe(false));
    expect(stub.calls('git.discard')).toEqual([
      { sessionId: 's1', paths: ['src/new.ts'], dryRun: true },
      { sessionId: 's1', paths: ['src/new.ts'], trash: true },
    ]);
  });

  it('with no bin, the confirm says "for good"', async () => {
    const stub = new GitStub({ files: { 'src/a.ts': 'a\n' } });
    stub.write('src/new.ts', 'new\n');
    const { user } = await renderPanel({ stub, noBin: true });
    await user.click(
      within(list('Unstaged')).getByRole('button', { name: 'Discard changes to src/new.ts' }),
    );
    const d = await dialog();
    expect(
      within(d).getByText('This machine has no bin. src/new.ts is new, so it is deleted for good.'),
    ).toBeTruthy();
    await user.click(within(d).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(stub.calls('git.discard')).toHaveLength(2));
    expect(stub.calls('git.discard')[1]).toEqual({
      sessionId: 's1',
      paths: ['src/new.ts'],
      trash: false,
    });
  });

  it('discards several files at once from the Unstaged heading', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n', 'b.ts': 'b\n' } });
    stub.write('a.ts', 'A\n');
    stub.write('b.ts', 'B\n');
    stub.write('c.ts', 'c\n');
    const { user } = await renderPanel({ stub });
    await user.click(within(panel()).getByRole('button', { name: 'Discard all' }));
    const d = await dialog();
    expect(within(d).getByText('Discard changes to 3 files?')).toBeTruthy();
    expect(within(d).getByText('1 new file goes to the Trash.')).toBeTruthy();
    await user.click(within(d).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(within(panel()).getByText('No changes.')).toBeTruthy());
  });

  it('a conflicted file is marked and staging it marks it resolved', async () => {
    const stub = everyState();
    const { user } = await renderPanel({ stub });
    const conflict = rowButton('Unstaged', 'conflict.ts');
    expect(conflict.getAttribute('aria-label')).toBe('conflict.ts, conflicted');
    expect(rows('Unstaged')).toContain('! conflict.ts');
    // No Discard on a conflicted file: it is fixed in the editor, then staged.
    expect(
      within(list('Unstaged')).queryByRole('button', { name: 'Discard changes to conflict.ts' }),
    ).toBeNull();
    await user.click(within(list('Unstaged')).getByRole('button', { name: 'Stage conflict.ts' }));
    await waitFor(() => expect(rows('Unstaged')).not.toContain('! conflict.ts'));
  });

  it('says the list is cut past 5,000 changes', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    stub.statusMax = 2;
    stub.write('b.ts', 'b\n');
    stub.write('c.ts', 'c\n');
    stub.write('d.ts', 'd\n');
    await renderPanel({ stub });
    expect(
      within(panel()).getByText('Too many changes to list; showing the first 5,000.'),
    ).toBeTruthy();
  });

  it('refreshes its status while it is shown, and stops once it closes', async () => {
    const { stub, view } = await renderPanel();
    const before = stub.calls('git.status').length;
    stub.changed();
    await waitFor(() => expect(stub.calls('git.status').length).toBe(before + 1));
    view.unmount();
    stub.changed();
    await new Promise((r) => setTimeout(r, 20));
    expect(stub.calls('git.status').length).toBe(before + 1);
  });

  it('shows the error bar with Dismiss', async () => {
    const { user, stub } = await renderPanel();
    stub.locked = true;
    rowButton('Unstaged', 'modified.ts').focus();
    await fireEvent.keyDown(rowButton('Unstaged', 'modified.ts'), { key: ' ', code: 'Space' });
    const alert = await within(panel()).findByRole('alert');
    expect(alert.textContent).toContain(
      'Another git is working in this repository. If none is, delete .git/index.lock there.',
    );
    await user.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(within(panel()).queryByRole('alert')).toBeNull();
  });
});
