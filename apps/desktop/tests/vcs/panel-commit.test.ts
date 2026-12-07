import { GIT_ERRORS } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { GitStub, everyState } from '../git/stub';
import { sequenceTitle } from '../../src/lib/components/vcs/changes';
import GitPanel from '../../src/lib/components/vcs/GitPanel.svelte';
import {
  KEY,
  dialog,
  list,
  openMenu,
  panel,
  queryList,
  renderPanel,
  rowButton,
  rows,
} from './harness';

vi.setConfig({ testTimeout: 15_000 });

const summary = () => within(panel()).getByRole('textbox', { name: 'Commit summary' });
const description = () => within(panel()).getByRole('textbox', { name: 'Commit description' });
const commitButton = () => within(panel()).getByRole('button', { name: 'Commit' });
const amend = () => within(panel()).getByRole('checkbox', { name: /^Amend/ });

/** A repository with `a.ts` committed and pushed, and a change to it staged. */
const staged = () => {
  const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
  stub.stageText('a.ts', 'a\nb\n');
  return stub;
};

describe('the Git panel: Commit', () => {
  it('is disabled with an empty stage, even with a summary', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    stub.write('a.ts', 'a\nb\n');
    const { user } = await renderPanel({ stub });
    await user.type(summary(), 'Change a');
    expect((commitButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('is disabled without a summary', async () => {
    await renderPanel({ stub: staged() });
    expect((commitButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('commits the summary and description, then clears the box', async () => {
    const { user, stub } = await renderPanel({ stub: staged() });
    await user.type(summary(), 'Change a');
    await user.type(description(), 'Why it changed.');
    await user.click(commitButton());
    await waitFor(() => expect(stub.calls('git.commit')).toHaveLength(1));
    expect(stub.calls('git.commit')[0]).toEqual({
      sessionId: 's1',
      summary: 'Change a',
      description: 'Why it changed.',
      amend: false,
    });
    await waitFor(() => expect((summary() as HTMLInputElement).value).toBe(''));
    expect((description() as HTMLTextAreaElement).value).toBe('');
    await waitFor(() => expect(queryList('Staged')).toBeNull());
  });

  it('Ctrl+Enter commits from the box', async () => {
    const { user, stub } = await renderPanel({ stub: staged() });
    await user.type(summary(), 'Change a');
    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(stub.calls('git.commit')).toHaveLength(1));
    await user.type(summary(), 'Nothing staged');
    await user.click(description());
    await user.keyboard('{Control>}{Enter}{/Control}');
    // Nothing staged now: Ctrl+Enter does nothing.
    expect(stub.calls('git.commit')).toHaveLength(1);
  });

  it('says how many staged files are from elsewhere, listed on hover (Review Focus 4)', async () => {
    const { user } = await renderPanel();
    const note = within(panel()).getByText('Includes 2 files from elsewhere');
    expect(note.getAttribute('title')).toBe('packages/b/one.ts\npackages/b/two.ts');
    // Unstaging one leaves 1.
    await user.click(
      within(list('Elsewhere in the repository')).getByRole('button', {
        name: 'Unstage packages/b/one.ts',
      }),
    );
    await waitFor(() =>
      expect(within(panel()).getByText('Includes 1 file from elsewhere')).toBeTruthy(),
    );
  });

  it('commits when only files from elsewhere are staged', async () => {
    const stub = new GitStub({ chatPrefix: 'packages/a', files: { 'packages/b/x.ts': 'x\n' } });
    stub.stageText('packages/b/x.ts', 'y\n');
    const { user } = await renderPanel({ stub });
    expect(queryList('Staged')).toBeNull();
    await user.type(summary(), 'Change x');
    expect((commitButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it('Amend is disabled with the reason once HEAD is pushed', async () => {
    const { user, stub } = await renderPanel({ stub: staged() });
    expect((amend() as HTMLInputElement).disabled).toBe(true);
    expect(
      within(panel()).getByText('Already pushed: amending it would need a force push.'),
    ).toBeTruthy();
    // A local commit isn't pushed: Amend is allowed, with an empty stage too.
    stub.commitFiles({ 'a.ts': 'a\nb\nc\n' }, 'Local one');
    stub.changed();
    await waitFor(() => expect((amend() as HTMLInputElement).disabled).toBe(false));
    await user.click(amend());
    // The box takes HEAD's message to edit.
    await waitFor(() => expect((summary() as HTMLInputElement).value).toBe('Local one'));
    expect((commitButton() as HTMLButtonElement).disabled).toBe(false);
    await user.clear(summary());
    await user.type(summary(), 'Local one, reworded');
    await user.click(commitButton());
    await waitFor(() => expect(stub.calls('git.commit')).toHaveLength(1));
    expect(stub.calls('git.commit')[0]).toMatchObject({
      amend: true,
      summary: 'Local one, reworded',
    });
    await waitFor(() => expect((amend() as HTMLInputElement).checked).toBe(false));
  });

  it('Commit & push commits, then pushes', async () => {
    const { user, stub } = await renderPanel({ stub: staged() });
    await user.type(summary(), 'Change a');
    await openMenu(user, within(panel()).getByRole('button', { name: 'More commit actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Commit & push' }));
    await waitFor(() => expect(stub.calls('git.push')).toHaveLength(1));
    const order = stub.log
      .map((c) => c.method)
      .filter((m) => m === 'git.commit' || m === 'git.push');
    expect(order).toEqual(['git.commit', 'git.push']);
    expect(stub.remote.get('origin/main')).toBe(stub.head);
  });

  it('Commit & push publishes a branch with no upstream', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    stub.remotes.add('origin');
    stub.stageText('a.ts', 'b\n');
    const { user } = await renderPanel({ stub });
    await user.type(summary(), 'Change a');
    await openMenu(user, within(panel()).getByRole('button', { name: 'More commit actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Commit & push' }));
    await waitFor(() => expect(stub.calls('git.push')).toHaveLength(1));
    expect(stub.calls('git.push')[0]).toEqual({ sessionId: 's1', publish: true });
  });

  it('Commit & push on a first commit is off: commit first, then Publish', async () => {
    const stub = new GitStub();
    stub.remotes.add('origin');
    stub.stageText('a.ts', 'a\n');
    const { user } = await renderPanel({ stub });
    await user.type(summary(), 'Start');
    await waitFor(() => expect((commitButton() as HTMLButtonElement).disabled).toBe(false));
    await openMenu(user, within(panel()).getByRole('button', { name: 'More commit actions' }));
    const item = await screen.findByRole('menuitem', { name: 'Commit & push' });
    expect(item.getAttribute('title')).toBe('Commit first, then Publish.');
    expect(item.hasAttribute('data-disabled')).toBe(true);
  });

  it('keeps the draft while the panel is closed, and clears it once committed', async () => {
    const { user, view, statuses, stub, env } = await renderPanel({ stub: staged() });
    await user.type(summary(), 'Half written');
    await user.type(description(), 'Why.');
    // Closed (a diff opened over it on the phone, another panel), then shown again.
    view.unmount();
    render(GitPanel, {
      props: {
        chatKey: KEY,
        api: stub.api,
        statuses,
        machineName: 'wobble',
        onOpenDiff: () => {},
        onClose: () => {},
      },
      context: env.context,
    });
    await waitFor(() => expect((summary() as HTMLInputElement).value).toBe('Half written'));
    expect((description() as HTMLTextAreaElement).value).toBe('Why.');
    await user.click(commitButton());
    await waitFor(() => expect(stub.calls('git.commit')).toHaveLength(1));
    await waitFor(() => expect((summary() as HTMLInputElement).value).toBe(''));
    expect((description() as HTMLTextAreaElement).value).toBe('');
  });

  it('runs one action at a time: the others are off, and do nothing, until it ends', async () => {
    const stub = staged();
    stub.write('c.ts', 'c\n');
    const release = stub.hold('git.push');
    const { user } = await renderPanel({ stub });
    await user.type(summary(), 'Change a');
    await user.click(within(panel()).getByRole('button', { name: 'Push' }));
    await waitFor(() => expect(stub.calls('git.push')).toHaveLength(1));

    const stage = within(panel()).getByRole('button', { name: 'Stage c.ts' });
    expect(stage.getAttribute('aria-disabled')).toBe('true');
    await user.click(stage);
    expect((commitButton() as HTMLButtonElement).disabled).toBe(true);
    // Neither Space on a row nor Ctrl+Enter in the box gets round it.
    rowButton('Unstaged', 'c.ts').focus();
    await user.keyboard(' ');
    summary().focus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(
      within(panel()).getByRole('button', { name: 'Pull' }).getAttribute('aria-disabled'),
    ).toBe('true');
    expect(stub.calls('git.stage')).toEqual([]);
    expect(stub.calls('git.commit')).toEqual([]);

    release();
    await waitFor(() => expect((commitButton() as HTMLButtonElement).disabled).toBe(false));
    await user.click(within(panel()).getByRole('button', { name: 'Stage c.ts' }));
    await waitFor(() => expect(stub.calls('git.stage')).toHaveLength(1));
  });

  it('a failed hook shows its output and keeps the message', async () => {
    const stub = staged();
    stub.hookFails = 'lint-staged: 1 problem\nsrc/a.ts:1 no-unused-vars';
    const { user } = await renderPanel({ stub });
    await user.type(summary(), 'Change a');
    await user.click(commitButton());
    const alert = await within(panel()).findByRole('alert');
    expect(alert.textContent).toContain('lint-staged: 1 problem');
    expect(alert.textContent).toContain('src/a.ts:1 no-unused-vars');
    // The hook's output keeps its lines.
    expect(alert.querySelector('pre')?.textContent).toContain('lint-staged: 1 problem\n');
    expect((summary() as HTMLInputElement).value).toBe('Change a');
  });

  it("a commit with no identity shows git's message", async () => {
    const stub = staged();
    stub.fail(
      'git.commit',
      GIT_ERRORS.failed,
      'Author identity unknown\n\n*** Please tell me who you are.\n\nRun\n\n  git config --global user.email "you@example.com"',
    );
    const { user } = await renderPanel({ stub });
    await user.type(summary(), 'Change a');
    await user.click(commitButton());
    const alert = await within(panel()).findByRole('alert');
    expect(alert.textContent).toContain('Author identity unknown');
  });

  it('shows "Claude is working in this chat" while the agent is mid-turn, and never blocks', async () => {
    const { user, view, stub } = await renderPanel({ stub: staged(), working: true });
    expect(within(panel()).getByText('Claude is working in this chat')).toBeTruthy();
    await user.type(summary(), 'Change a');
    expect((commitButton() as HTMLButtonElement).disabled).toBe(false);
    await view.rerender({ working: false });
    expect(within(panel()).queryByText('Claude is working in this chat')).toBeNull();
    await user.click(commitButton());
    await waitFor(() => expect(stub.calls('git.commit')).toHaveLength(1));
  });
});

describe('the Git panel: a sequence in progress', () => {
  it('a merge names itself, lists the conflicts and fills the box from MERGE_MSG', async () => {
    const stub = everyState();
    await renderPanel({ stub });
    const bar = within(panel()).getByRole('region', { name: 'Merging feature/x' });
    expect(within(bar).getByText('Merging feature/x')).toBeTruthy();
    expect(
      within(bar)
        .getAllByRole('listitem')
        .map((li) => li.textContent?.trim()),
    ).toEqual(['both-added.ts', 'conflict.ts', 'gone.ts']);
    expect((summary() as HTMLInputElement).value).toBe("Merge branch 'feature/x'");
    // Commit concludes it, once nothing is conflicted.
    expect((commitButton() as HTMLButtonElement).disabled).toBe(true);
    expect(within(panel()).queryByRole('button', { name: 'Continue' })).toBeNull();
  });

  it('a merge with its conflicts resolved commits', async () => {
    const stub = everyState();
    const { user } = await renderPanel({ stub });
    for (const f of ['both-added.ts', 'conflict.ts', 'gone.ts']) {
      await user.click(within(list('Unstaged')).getByRole('button', { name: `Stage ${f}` }));
      await waitFor(() => expect(rows('Unstaged')).not.toContain(`! ${f}`));
    }
    await waitFor(() => expect((commitButton() as HTMLButtonElement).disabled).toBe(false));
    await user.click(commitButton());
    await waitFor(() => expect(stub.state).toBe('none'));
    expect(stub.calls('git.commit')[0]).toMatchObject({ summary: "Merge branch 'feature/x'" });
  });

  it('a rebase replaces Commit with Continue, disabled while conflicts remain (Review Focus 3)', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n', 'b.ts': 'b\n' }, origin: true });
    stub.startRebase({ ref: 'origin/main', done: 3, total: 7, conflicts: ['a.ts'] });
    const { user } = await renderPanel({ stub });
    expect(within(panel()).getByRole('region', { name: 'Rebasing: 3 of 7' })).toBeTruthy();
    expect(within(panel()).queryByRole('button', { name: 'Commit' })).toBeNull();
    expect(within(panel()).queryByRole('textbox', { name: 'Commit summary' })).toBeNull();
    const cont = within(panel()).getByRole('button', { name: 'Continue' }) as HTMLButtonElement;
    expect(cont.disabled).toBe(true);
    expect(within(panel()).getByRole('button', { name: 'Abort' })).toBeTruthy();

    await user.click(within(list('Unstaged')).getByRole('button', { name: 'Stage a.ts' }));
    await waitFor(() =>
      expect(
        (within(panel()).getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    await user.click(within(panel()).getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(stub.state).toBe('none'));
    await waitFor(() =>
      expect(within(panel()).queryByRole('button', { name: 'Continue' })).toBeNull(),
    );
  });

  it('Abort confirms, then goes back to the HEAD from before', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
    const before = stub.head;
    stub.startRebase({ ref: 'origin/main', done: 1, total: 2, conflicts: ['a.ts'] });
    const { user } = await renderPanel({ stub });
    await user.click(within(panel()).getByRole('button', { name: 'Abort' }));
    const d = await dialog();
    expect(within(d).getByText('Abort the rebase?')).toBeTruthy();
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(stub.calls('git.abort')).toEqual([]);

    await user.click(within(panel()).getByRole('button', { name: 'Abort' }));
    await user.click(within(await dialog()).getByRole('button', { name: 'Abort' }));
    await waitFor(() => expect(stub.state).toBe('none'));
    expect(stub.head).toBe(before);
    await waitFor(() =>
      expect(within(panel()).queryByRole('region', { name: /Rebasing/ })).toBeNull(),
    );
  });

  it('names a cherry-pick, a revert and a git am, each with Continue', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    stub.startCherryPick({ ref: 'abc1234', conflicts: ['a.ts'] });
    await renderPanel({ stub });
    expect(within(panel()).getByRole('region', { name: 'Cherry-picking abc1234' })).toBeTruthy();
    expect(within(panel()).getByRole('button', { name: 'Continue' })).toBeTruthy();
    expect(sequenceTitle({ state: 'reverting', stateRef: 'abc1234' })).toBe('Reverting abc1234');
    expect(sequenceTitle({ state: 'applying', rebaseStep: { done: 2, total: 5 } })).toBe(
      'Applying patches: 2 of 5',
    );
    expect(sequenceTitle({ state: 'rebasing' })).toBe('Rebasing');
    expect(sequenceTitle({ state: 'merging' })).toBe('Merging');
  });
});
