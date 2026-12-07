import type { GitHunk } from '@threadgarden/protocol';
import { cleanup, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DiffTab from '../../src/lib/components/files/DiffTab.svelte';
import { createDiff } from '../../src/lib/editor/editor';
import type { GitDiffSource } from '../../src/lib/files/diff-source';
import { GitDiffDoc } from '../../src/lib/git/git-diff-doc.svelte';
import { GitStatuses } from '../../src/lib/git/git-status.svelte';
import { hunkLine, hunkMarks, lineCount, type HunkAction } from '../../src/lib/git/hunks';
import { diffs, resetFakes } from '../files/fake-editor';
import '../files/real-editor';
import { GitStub, hunksOf } from './stub';

vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));

const twenty = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
const KEY = 'wobble-id/s1';

beforeEach(() => resetFakes());

describe("where a hunk's buttons go", () => {
  const only = (a: string, b: string): GitHunk => hunksOf(a, b)[0]!;

  it('on the first changed line of the new side, past the context', () => {
    const h = only(twenty, twenty.replace('line 10\n', 'ten\n'));
    expect(h.id.newStart).toBe(7);
    expect(hunkLine(h, 21)).toBe(10);
  });

  it('at the top of the file, with less context', () => {
    expect(hunkLine(only(twenty, twenty.replace('line 1\n', 'one\n')), 21)).toBe(1);
    expect(hunkLine(only(twenty, `zero\n${twenty}`), 22)).toBe(1);
  });

  it('a removal points at the line after the removed ones', () => {
    const h = only(twenty, twenty.replace('line 10\nline 11\n', ''));
    expect(hunkLine(h, 19)).toBe(10);
  });

  it('a removal at the end points at the last line', () => {
    const h = only(twenty, twenty.replace('line 20\n', ''));
    expect(hunkLine(h, lineCount(twenty.replace('line 20\n', '')))).toBe(20);
  });

  it('a file emptied or deleted: line 1', () => {
    expect(hunkLine(only(twenty, ''), 1)).toBe(1);
    expect(hunkLine(only(twenty, null as unknown as string), 1)).toBe(1);
  });

  it('every hunk of a diff, by its index', () => {
    const after = twenty.replace('line 2\n', 'two\n').replace('line 18\n', 'eighteen\n');
    expect(hunkMarks(hunksOf(twenty, after), lineCount(after))).toEqual([
      { index: 0, line: 2 },
      { index: 1, line: 18 },
    ]);
  });
});

/** A place for a real diff view, gone after the test even when it fails. */
const viewParent = (): HTMLElement => {
  const parent = document.createElement('div');
  parent.dataset.viewParent = '';
  document.body.append(parent);
  return parent;
};

describe('the hunk gutter in the real diff view', () => {
  afterEach(() => document.querySelectorAll('[data-view-parent]').forEach((e) => e.remove()));

  const after = twenty.replace('line 2\n', 'two\n').replace('line 18\n', 'eighteen\n');
  const marks = hunkMarks(hunksOf(twenty, after), lineCount(after));

  for (const layout of ['unified', 'split'] as const) {
    it(`${layout}: a group of buttons per hunk on the new side; a click names the hunk`, async () => {
      const parent = viewParent();
      const clicked: [number, HunkAction][] = [];
      let finish = () => {};
      const view = await createDiff({
        parent,
        path: 'src/a.ts',
        name: 'a.ts',
        before: twenty,
        after,
        layout,
        hunks: {
          marks,
          actions: ['stage', 'discard'],
          onAction: (i, a) => {
            clicked.push([i, a]);
            return new Promise<void>((r) => (finish = r));
          },
        },
      });
      const groups = [...parent.querySelectorAll<HTMLElement>('.cm-hunk-actions[role=group]')];
      expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual([
        'Change at line 2',
        'Change at line 18',
      ]);
      const buttons = within(parent).getAllByRole('button', { name: /the change at line/ });
      expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
        'Stage the change at line 2',
        'Discard the change at line 2',
        'Stage the change at line 18',
        'Discard the change at line 18',
      ]);
      expect(buttons[0]!.title).toBe('Stage this change');
      if (layout === 'split') {
        // On the new side only.
        expect(parent.querySelectorAll('.cm-merge-a .cm-hunk-button')).toHaveLength(0);
      }
      buttons[3]!.click();
      expect(clicked).toEqual([[1, 'discard']]);
      // Every button waits for the action to end (the diff to come back)...
      const enabled = () =>
        within(parent)
          .getAllByRole('button', { name: /the change at line/ })
          .map((b) => !(b as HTMLButtonElement).disabled);
      expect(enabled()).toEqual([false, false, false, false]);
      buttons[0]!.click();
      expect(clicked).toEqual([[1, 'discard']]);
      // ...and works again once it has.
      finish();
      await waitFor(() => expect(enabled()).toEqual([true, true, true, true]));
      view.destroy();
      parent.remove();
    });
  }

  it('a Discard cancelled at the confirm leaves every button working', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    stub.write('app/src/a.ts', after);
    const statuses = new GitStatuses();
    statuses.init({ apiFor: () => stub.api, supports: () => true, machineName: () => 'wobble' });
    await statuses.of(KEY).refresh();
    const ask = vi.fn(async () => false);
    const doc = new GitDiffDoc({
      api: () => stub.api,
      sessionId: 's1',
      chatKey: KEY,
      path: 'app/src/a.ts',
      source: 'git:unstaged',
      statuses,
      ask,
    });
    await doc.load();
    const parent = viewParent();
    const view = await createDiff({
      parent,
      path: 'app/src/a.ts',
      name: 'a.ts',
      before: doc.before!,
      after: doc.after!,
      layout: 'unified',
      hunks: {
        marks: hunkMarks(doc.diff!.hunks, lineCount(doc.after!)),
        actions: doc.actions,
        onAction: (i, a) => doc.act(i, a),
      },
    });
    const buttons = () => within(parent).getAllByRole('button', { name: /the change at line/ });
    within(parent).getByRole('button', { name: 'Discard the change at line 2' }).click();
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(buttons().every((b) => !(b as HTMLButtonElement).disabled)).toBe(true),
    );
    expect(stub.calls('git.applyHunk')).toHaveLength(0);
    // Still works: Stage goes through.
    within(parent).getByRole('button', { name: 'Stage the change at line 18' }).click();
    await waitFor(() => expect(stub.calls('git.applyHunk')).toHaveLength(1));
    view.destroy();
    parent.remove();
  });

  const forty = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  for (const layout of ['unified', 'split'] as const) {
    it(`${layout}: a hunk's buttons show even far from any change (nothing folds away)`, async () => {
      const parent = viewParent();
      const view = await createDiff({
        parent,
        path: 'src/a.ts',
        name: 'a.ts',
        before: forty,
        after: forty.replace('line 20\n', 'twenty\n'),
        layout,
        hunks: { marks: [{ index: 0, line: 1 }], actions: ['stage'], onAction: () => {} },
      });
      expect(
        within(parent).getByRole('button', { name: 'Stage the change at line 1' }),
      ).toBeTruthy();
      view.destroy();
      parent.remove();
    });
  }

  it('no gutter without actions (a commit)', async () => {
    const parent = viewParent();
    const view = await createDiff({
      parent,
      path: 'src/a.ts',
      name: 'a.ts',
      before: twenty,
      after,
      layout: 'unified',
      hunks: { marks, actions: [], onAction: () => {} },
    });
    expect(parent.querySelector('.cm-hunk-gutter')).toBeNull();
    view.destroy();
    parent.remove();
  });
});

/** A diff tab on a stub repository: the chat in `app`, `app/src/a.ts` changed in two places. */
const tab = async (
  o: {
    source?: GitDiffSource;
    path?: string;
    orig?: string;
    stub?: GitStub;
    ask?: (q: unknown) => Promise<boolean>;
    supports?: boolean;
  } = {},
) => {
  const stub =
    o.stub ??
    (() => {
      const s = new GitStub({
        chatPrefix: 'app',
        files: { 'app/src/a.ts': twenty, 'lib/b.ts': twenty },
      });
      s.write(
        'app/src/a.ts',
        twenty.replace('line 2\n', 'two\n').replace('line 18\n', 'eighteen\n'),
      );
      return s;
    })();
  const statuses = new GitStatuses();
  statuses.init({
    apiFor: () => stub.api,
    supports: () => o.supports ?? true,
    machineName: () => 'wobble',
  });
  await statuses.of(KEY).refresh();
  const ask = vi.fn(o.ask ?? (async () => true));
  const doc = new GitDiffDoc({
    api: () => stub.api,
    sessionId: 's1',
    chatKey: KEY,
    path: o.path ?? 'app/src/a.ts',
    source: o.source ?? 'git:unstaged',
    ...(o.orig ? { orig: o.orig } : {}),
    statuses,
    ask,
  });
  const onOpenFile = vi.fn();
  const onAddToChat = vi.fn();
  render(DiffTab, { props: { doc, machineName: 'wobble', onOpenFile, onAddToChat } });
  return { stub, statuses, doc, ask, onOpenFile, onAddToChat };
};

const shown = () => diffs.filter((d) => !d.destroyed).at(-1);
const hunkButtons = () => screen.queryAllByRole('button', { name: /the change at line/ });

describe('a git diff tab', () => {
  it('unstaged: Stage and Discard per hunk; a click stages that hunk by its id', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { stub, doc } = await tab();
    await waitFor(() => expect(hunkButtons()).toHaveLength(4));
    expect(screen.getByText('Unstaged')).toBeTruthy();
    expect(shown()?.options.before).toBe(twenty);
    expect(shown()?.options.hunks?.marks).toEqual([
      { index: 0, line: 2 },
      { index: 1, line: 18 },
    ]);
    const id = doc.diff!.hunks[1]!.id;
    await user.click(screen.getByRole('button', { name: 'Stage the change at line 18' }));
    await waitFor(() => expect(stub.calls('git.applyHunk')).toHaveLength(1));
    expect(stub.calls('git.applyHunk')[0]).toEqual({
      sessionId: 's1',
      path: 'app/src/a.ts',
      hunk: id,
      action: 'stage',
    });
    // The tab shows the diff that is left: one hunk.
    await waitFor(() => expect(hunkButtons()).toHaveLength(2));
    expect(shown()?.options.after).toContain('eighteen');
    expect(stub.index.get('app/src/a.ts')).toContain('eighteen');
  });

  it('staged: Unstage per hunk, nothing else', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    stub.stageText('app/src/a.ts', twenty.replace('line 5\n', 'five\n'));
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await tab({ stub, source: 'git:staged' });
    await waitFor(() => expect(hunkButtons()).toHaveLength(1));
    expect(screen.getByText('Staged')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Unstage the change at line 5' }));
    await waitFor(() => expect(stub.index.get('app/src/a.ts')).toBe(twenty));
    await waitFor(() => expect(screen.getByText('No changes.')).toBeTruthy());
  });

  it('Discard asks first, then discards that hunk from the file', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { stub, ask } = await tab();
    await waitFor(() => expect(hunkButtons()).toHaveLength(4));
    await user.click(screen.getByRole('button', { name: 'Discard the change at line 2' }));
    await waitFor(() => expect(stub.calls('git.applyHunk')).toHaveLength(1));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(stub.worktree.get('app/src/a.ts')).toContain('line 2\n');
    expect(stub.worktree.get('app/src/a.ts')).toContain('eighteen\n');
  });

  it('Review Focus 1: Claude edits the hunk meanwhile; STALE stages nothing and shows the file as it is now', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { stub } = await tab();
    await waitFor(() => expect(hunkButtons()).toHaveLength(4));
    const index = stub.index.get('app/src/a.ts');
    stub.write(
      'app/src/a.ts',
      twenty.replace('line 2\n', 'two, says Claude\n').replace('line 18\n', 'eighteen\n'),
    );
    await user.click(screen.getByRole('button', { name: 'Stage the change at line 2' }));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(
        'The file changed, so nothing was staged. These are its changes now.',
      ),
    );
    expect(stub.index.get('app/src/a.ts')).toBe(index);
    await waitFor(() => expect(shown()?.options.after).toContain('two, says Claude'));
    await waitFor(() => expect(hunkButtons()).toHaveLength(4));
  });

  it("Discard on a new file sends it to the bin, through git's discard, after saying so", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    stub.write('app/src/new.ts', 'one\ntwo\n');
    const { ask } = await tab({ stub, path: 'app/src/new.ts' });
    await waitFor(() => expect(hunkButtons()).toHaveLength(2));
    await user.click(screen.getByRole('button', { name: 'Discard the change at line 1' }));
    await waitFor(() => expect(stub.worktree.has('app/src/new.ts')).toBe(false));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toMatchObject({
      title: 'Discard changes to new.ts?',
      description: 'The file is new: it goes to the bin.',
      destructive: true,
    });
    expect(stub.calls('git.applyHunk')).toHaveLength(0);
    expect(stub.calls('git.discard')).toEqual([
      { sessionId: 's1', paths: ['app/src/new.ts'], dryRun: true },
      { sessionId: 's1', paths: ['app/src/new.ts'], trash: true },
    ]);
  });

  it('a new file: cancelled, nothing goes; a bin that refuses asks again before deleting for good', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    stub.write('app/src/new.ts', 'one\n');
    stub.binRefuses = 'Permission denied';
    let answer = false;
    const { ask } = await tab({ stub, path: 'app/src/new.ts', ask: async () => answer });
    await waitFor(() => expect(hunkButtons()).toHaveLength(2));
    await user.click(screen.getByRole('button', { name: 'Discard the change at line 1' }));
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hunkButtons()).toHaveLength(2));
    expect(stub.worktree.has('app/src/new.ts')).toBe(true);
    expect(stub.calls('git.discard')).toHaveLength(1);

    answer = true;
    await user.click(screen.getByRole('button', { name: 'Discard the change at line 1' }));
    await waitFor(() => expect(stub.worktree.has('app/src/new.ts')).toBe(false));
    expect(ask.mock.calls[2]![0]).toMatchObject({
      title: 'The bin refused: Permission denied. Delete new.ts for good?',
      confirmLabel: 'Delete for good',
    });
    expect(stub.calls('git.discard').at(-1)).toEqual({
      sessionId: 's1',
      paths: ['app/src/new.ts'],
      trash: false,
    });
  });

  it('a conflicted file has no hunk buttons: it is fixed in the editor', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    stub.startMerge({ ref: 'feature', conflicts: ['app/src/a.ts'] });
    const { doc } = await tab({ stub });
    await waitFor(() => expect(doc.status).toBe('ready'));
    expect(doc.entry?.conflicted).toBe(true);
    expect(doc.actions).toEqual([]);
    expect(hunkButtons()).toHaveLength(0);
  });

  it('a tab restored on a machine without git says to update, with no Try again', async () => {
    const { stub } = await tab({ supports: false });
    await waitFor(() =>
      expect(screen.getByText('Update Threadgarden on wobble for Git.')).toBeTruthy(),
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(stub.calls('git.diff')).toHaveLength(0);
  });

  it('an empty file added or deleted says so, not "No changes."', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/old.txt': '' } });
    stub.write('app/new.txt', '');
    stub.write('app/old.txt', null);
    await tab({ stub, path: 'app/new.txt' });
    await waitFor(() => expect(screen.getByText('Empty file added.')).toBeTruthy());
    cleanup();
    await tab({ stub, path: 'app/old.txt' });
    await waitFor(() => expect(screen.getByText('Empty file deleted.')).toBeTruthy());
    expect(screen.queryByText('No changes.')).toBeNull();
  });

  it("a commit's diff is read-only: no buttons; a rename says where it came from", async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    const sha = stub.commitFiles({ 'app/src/a.ts': null, 'app/src/c.ts': twenty }, 'Move');
    await tab({ stub, source: `git:commit:${sha}`, path: 'app/src/c.ts', orig: 'app/src/a.ts' });
    await waitFor(() => expect(screen.getByText(`Commit ${sha.slice(0, 7)}`)).toBeTruthy());
    await waitFor(() => expect(screen.getByText('Renamed from app/src/a.ts')).toBeTruthy());
    expect(hunkButtons()).toHaveLength(0);
  });

  it('outside the chat folder: no hunk buttons, no Open file and no Add to chat', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'lib/b.ts': twenty } });
    stub.write('lib/b.ts', twenty.replace('line 9\n', 'nine\n'));
    await tab({ stub, path: 'lib/b.ts' });
    await waitFor(() => expect(shown()?.options.after).toContain('nine'));
    expect(hunkButtons()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Open file' })).toBeNull();
    expect(shown()?.options.onAddToChat).toBeUndefined();
  });

  it('Open file opens it by its path in the chat folder', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const { onOpenFile } = await tab();
    await user.click(await screen.findByRole('button', { name: 'Open file' }));
    expect(onOpenFile).toHaveBeenCalledWith('src/a.ts');
  });

  it('an empty diff says "No changes."', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    await tab({ stub });
    await waitFor(() => expect(screen.getByText('No changes.')).toBeTruthy());
    expect(shown()).toBeUndefined();
  });

  it('a change of mode alone says so', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/run.sh': 'echo hi\n' } });
    stub.chmod('app/run.sh', '100755');
    await tab({ stub, path: 'app/run.sh' });
    await waitFor(() =>
      expect(screen.getByText('Only the file mode changed: 100644 to 100755.')).toBeTruthy(),
    );
  });

  it('a mode change with other changes says so above the diff', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/run.sh': twenty } });
    stub.chmod('app/run.sh', '100755');
    stub.write('app/run.sh', twenty.replace('line 3\n', 'three\n'));
    await tab({ stub, path: 'app/run.sh' });
    await waitFor(() =>
      expect(screen.getByText('The file mode changed too: 100644 to 100755.')).toBeTruthy(),
    );
    await waitFor(() => expect(hunkButtons()).toHaveLength(2));
  });

  it('binary and too-large files say so', async () => {
    const stub = new GitStub({
      chatPrefix: 'app',
      files: { 'app/i.png': 'x', 'app/big.json': 'x' },
    });
    stub.write('app/i.png', 'y');
    stub.write('app/big.json', 'y');
    stub.binary.add('app/i.png');
    stub.tooLarge.add('app/big.json');
    await tab({ stub, path: 'app/i.png' });
    await waitFor(() =>
      expect(screen.getByText("This file isn't text, so its changes can't be shown.")).toBeTruthy(),
    );
    cleanup();
    await tab({ stub, path: 'app/big.json' });
    await waitFor(() =>
      expect(screen.getByText('This file is too large to show its changes here.')).toBeTruthy(),
    );
    expect(shown()).toBeUndefined();
  });

  it("a change of line endings alone says so, and keeps git's hunks to act on", async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': 'one\ntwo\n' } });
    stub.write('app/src/a.ts', 'one\r\ntwo\r\n');
    await tab({ stub });
    await waitFor(() => expect(screen.getByText('Only the line endings changed.')).toBeTruthy());
    await waitFor(() => expect(hunkButtons()).toHaveLength(2));
  });

  it('cut hunks say so', async () => {
    const stub = new GitStub({ chatPrefix: 'app', files: { 'app/src/a.ts': twenty } });
    stub.write(
      'app/src/a.ts',
      twenty.replace('line 2\n', 'two\n').replace('line 18\n', 'eighteen\n'),
    );
    stub.hunksMax = 1;
    await tab({ stub });
    await waitFor(() =>
      expect(
        screen.getByText('Too many changes to show them all here. These are the first 1.'),
      ).toBeTruthy(),
    );
    await waitFor(() => expect(hunkButtons()).toHaveLength(2));
  });

  it('follows the chat: a new status asks for the diff again, and draws it only when it changed', async () => {
    const { stub, statuses } = await tab();
    await waitFor(() => expect(hunkButtons()).toHaveLength(4));
    const drawn = diffs.length;
    const asked = stub.calls('git.diff').length;
    await statuses.of(KEY).refresh();
    await waitFor(() => expect(stub.calls('git.diff').length).toBeGreaterThan(asked));
    expect(diffs.length).toBe(drawn);
    stub.write('app/src/a.ts', twenty.replace('line 10\n', 'ten\n'));
    await statuses.of(KEY).refresh();
    await waitFor(() => expect(shown()?.options.after).toContain('ten\n'));
    expect(hunkButtons()).toHaveLength(2);
  });
});
