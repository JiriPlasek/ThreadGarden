import { FILES_ERRORS, GIT_ERRORS, GIT_METHODS, methods } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import {
  REJECTED_TEXT,
  appendCommits,
  gitClient,
  gitProblemText,
} from '../../src/lib/git/git-client';
import type { RequestError } from '../../src/lib/service/client';
import { FakeServer } from '../service/fake-ws';
import { GitStub, everyState, hunksOf, withRareStates } from './stub';

/** The code a call rejects with. */
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as RequestError).code;
  }
  return 'resolved';
};

const twenty = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

describe('gitClient', () => {
  it('has one call per git method, each adding the chat', async () => {
    const sent: [string, unknown][] = [];
    const c = gitClient(
      {
        request: (async (m: string, p: unknown) => {
          sent.push([m, p]);
          return {};
        }) as never,
      },
      's9',
    );
    expect(Object.keys(c).sort()).toEqual(GIT_METHODS.map((m) => m.slice(4)).sort());
    await c.status();
    await c.stage({ paths: ['a.ts'] });
    await c.continue();
    expect(sent).toEqual([
      ['git.status', { sessionId: 's9' }],
      ['git.stage', { paths: ['a.ts'], sessionId: 's9' }],
      ['git.continue', { sessionId: 's9' }],
    ]);
  });

  it('puts the codes with plain lines in plain words', () => {
    expect(gitProblemText(GIT_ERRORS.auth, 'fatal: …', 'wobble')).toBe(
      'Push needs a login on wobble. Set up an SSH key or run `gh auth setup-git` there.',
    );
    expect(gitProblemText(GIT_ERRORS.diverged, 'fatal: …', 'wobble')).toBe(
      'The branches have diverged. Pull with merge or rebase in a terminal for now.',
    );
    expect(gitProblemText(GIT_ERRORS.rejected, '! [rejected]', 'wobble')).toBe(REJECTED_TEXT);
    expect(REJECTED_TEXT).toBe('The remote has new commits. Pull first.');
    expect(gitProblemText(GIT_ERRORS.notARepo, 'fatal: …', 'wobble')).toBe('Not a git repository');
    expect(gitProblemText(GIT_ERRORS.locked, 'fatal: …', 'wobble')).toMatch(/index\.lock/);
    expect(gitProblemText(GIT_ERRORS.failed, '  error: nope \n', 'wobble')).toBe('error: nope');
  });

  it("keeps a hook's last words when its output is cut, other messages' first", () => {
    const long = `${'noise\n'.repeat(1000)}eslint: a.ts:1 bad`;
    const hook = gitProblemText(GIT_ERRORS.hookFailed, long, 'wobble');
    expect(hook.startsWith('…')).toBe(true);
    expect(hook.endsWith('eslint: a.ts:1 bad')).toBe(true);
    const other = gitProblemText(GIT_ERRORS.failed, `first ${'x'.repeat(5000)}`, 'wobble');
    expect(other.startsWith('first')).toBe(true);
    expect(other.endsWith('…')).toBe(true);
  });

  it('keeps each commit once across log pages that overlap', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    stub.commitFiles({ 'a.ts': 'b\n' }, 'Two');
    const c = stub.client();
    const first = await c.log({ skip: 0, limit: 1 });
    stub.commitFiles({ 'a.ts': 'c\n' }, 'Three');
    // The next page, asked after a commit arrived, repeats one.
    const next = await c.log({ skip: 1, limit: 5 });
    const shown = appendCommits(first.commits, next.commits);
    expect(shown.map((x) => x.summary)).toEqual(['Two', 'First commit']);
  });
});

describe('the stub repository', () => {
  it('answers every git method, in the protocol shapes', async () => {
    const stub = everyState({ merging: false });
    const c = stub.client();
    const check = async (m: (typeof GIT_METHODS)[number], r: Promise<unknown>) => {
      const parsed = methods[m].result.safeParse(await r);
      expect(parsed.success, `${m}: ${parsed.error?.message}`).toBe(true);
    };
    expect(Object.keys(stub.handlers).sort()).toEqual([...GIT_METHODS].sort());
    await check('git.status', c.status());
    await check('git.diff', c.diff({ path: 'packages/a/modified.ts' }));
    await check('git.branches', c.branches());
    await check('git.log', c.log({ skip: 0, limit: 10 }));
    await check('git.show', c.show({ sha: stub.head! }));
    await check('git.stashList', c.stashList());
    await check('git.commit', c.commit({ summary: 'Commit', amend: false }));
    await check('git.stash', c.stash({ includeUntracked: true }));
    await check('git.stashList', c.stashList());
  });

  it('shows every state, one entry per path, the chat folder first', async () => {
    const s = await everyState().client().status();
    expect(methods['git.status'].result.safeParse(s).success).toBe(true);
    const by = Object.fromEntries(s.entries.map((e) => [e.path, e]));
    expect(by['packages/a/modified.ts']).toMatchObject({
      index: 'unmodified',
      worktree: 'modified',
    });
    expect(by['packages/a/staged.ts']).toMatchObject({ index: 'modified', worktree: 'unmodified' });
    expect(by['packages/a/both.ts']).toMatchObject({ index: 'modified', worktree: 'modified' });
    expect(by['packages/a/added.ts']).toMatchObject({ index: 'added' });
    expect(by['packages/a/deleted.ts']).toMatchObject({ index: 'unmodified', worktree: 'deleted' });
    expect(by['packages/a/new-name.ts']).toMatchObject({
      index: 'renamed',
      orig: 'packages/a/old-name.ts',
    });
    expect(by['packages/a/old-name.ts']).toBeUndefined();
    expect(by['packages/a/untracked.ts']).toMatchObject({
      index: 'untracked',
      worktree: 'untracked',
    });
    expect(by['packages/a/back.ts']).toMatchObject({ index: 'deleted', worktree: 'untracked' });
    expect(by['packages/a/run.sh']).toMatchObject({ index: 'unmodified', worktree: 'modified' });
    expect(by['packages/a/conflict.ts']).toMatchObject({
      index: 'modified',
      worktree: 'modified',
      conflicted: true,
    });
    expect(by['packages/a/both-added.ts']).toMatchObject({
      index: 'added',
      worktree: 'added',
      conflicted: true,
    });
    expect(by['packages/a/gone.ts']).toMatchObject({
      index: 'deleted',
      worktree: 'modified',
      conflicted: true,
    });
    expect(by['packages/b/one.ts']).toMatchObject({ index: 'modified' });
    expect(new Set(s.entries.map((e) => e.path)).size).toBe(s.entries.length);
    // packages/a first, then the rest (README.md would sort before it by name).
    const inside = s.entries.map((e) => e.path.startsWith('packages/a/'));
    expect(inside.indexOf(false)).toBe(inside.lastIndexOf(true) + 1);
    expect(s).toMatchObject({
      state: 'merging',
      stateRef: 'feature/x',
      chatPrefix: 'packages/a',
      defaultRemote: 'origin',
      upstreamGone: false,
      headPushed: true,
    });
    expect(s.mergeMessage).toBe("Merge branch 'feature/x'");
    const rare = withRareStates(s).entries.map((e) => e.index);
    expect(rare).toEqual(expect.arrayContaining(['copied', 'typechange', 'ignored']));
  });

  it('cuts a long status at elsewhere first', async () => {
    const stub = new GitStub({ chatPrefix: 'a' });
    for (const f of ['z/1', 'z/2', 'a/1', 'a/2']) stub.write(f, 'x\n');
    stub.statusMax = 2;
    const s = await stub.client().status();
    expect(s.entries.map((e) => e.path)).toEqual(['a/1', 'a/2']);
    expect(s.truncated).toBe(true);
  });

  it('a repository with no commits, a detached HEAD, no remote', async () => {
    const empty = new GitStub();
    empty.write('a.ts', 'a\n');
    expect(await empty.client().status()).toMatchObject({
      head: null,
      branch: 'main',
      upstream: null,
      defaultRemote: null,
      headPushed: false,
    });
    expect(await empty.client().log({ skip: 0, limit: 10 })).toEqual({ commits: [], more: false });
    const detached = new GitStub({ files: { 'a.ts': 'a\n' } });
    detached.detach();
    expect(await detached.client().status()).toMatchObject({ branch: null, head: detached.head });
  });

  it('stages, unstages and discards (an untracked file to the bin)', async () => {
    const stub = everyState({ merging: false });
    const c = stub.client();
    await c.stage({ paths: ['packages/a/modified.ts', 'packages/a/run.sh'] });
    await c.unstage({ paths: ['packages/a/staged.ts', 'packages/a/added.ts'] });
    const s = await c.status();
    const by = Object.fromEntries(s.entries.map((e) => [e.path, e]));
    expect(by['packages/a/modified.ts']).toMatchObject({
      index: 'modified',
      worktree: 'unmodified',
    });
    expect(by['packages/a/run.sh']).toMatchObject({ index: 'modified', worktree: 'unmodified' });
    expect(by['packages/a/staged.ts']).toMatchObject({ index: 'unmodified', worktree: 'modified' });
    expect(by['packages/a/added.ts']).toMatchObject({ index: 'untracked' });
    expect(await c.discard({ paths: ['packages/a/untracked.ts'], dryRun: true })).toEqual({
      trashed: true,
    });
    expect(await c.discard({ paths: ['packages/a/untracked.ts', 'packages/a/both.ts'] })).toEqual({
      trashed: true,
    });
    expect(stub.worktree.has('packages/a/untracked.ts')).toBe(false);
    expect(stub.worktree.get('packages/a/both.ts')).toBe('a\nstaged\n');
    expect(await codeOf(c.discard({ paths: ['packages/b/one.ts'] }))).toBe(
      FILES_ERRORS.outsideProject,
    );
    // Only what status lists or git tracks.
    expect(await codeOf(c.discard({ paths: ['packages/a/nothing.ts'] }))).toBe(GIT_ERRORS.failed);
    expect(await codeOf(c.diff({ path: 'packages/a/nothing.ts' }))).toBe(GIT_ERRORS.failed);
    stub.binRefuses = 'The bin is full.';
    stub.write('packages/a/x.ts', 'x\n');
    expect(await codeOf(c.discard({ paths: ['packages/a/x.ts'], trash: true }))).toBe(
      FILES_ERRORS.trashFailed,
    );
    expect(await c.discard({ paths: ['packages/a/x.ts'], trash: false })).toEqual({
      trashed: false,
    });
  });

  it("staging or unstaging a rename's path covers its orig", async () => {
    const stub = everyState({ merging: false });
    const c = stub.client();
    await c.unstage({ paths: ['packages/a/new-name.ts'] });
    let s = await c.status();
    let by = Object.fromEntries(s.entries.map((e) => [e.path, e]));
    expect(stub.index.get('packages/a/old-name.ts')).toBe('moved\n');
    expect(by['packages/a/old-name.ts']).toMatchObject({
      index: 'unmodified',
      worktree: 'deleted',
    });
    expect(by['packages/a/new-name.ts']).toMatchObject({ index: 'untracked' });
    await c.stage({ paths: ['packages/a/new-name.ts', 'packages/a/old-name.ts'] });
    s = await c.status();
    by = Object.fromEntries(s.entries.map((e) => [e.path, e]));
    expect(by['packages/a/new-name.ts']).toMatchObject({
      index: 'renamed',
      orig: 'packages/a/old-name.ts',
    });
    const staged = await c.diff({ path: 'packages/a/new-name.ts', staged: true });
    expect(staged).toMatchObject({ orig: 'packages/a/old-name.ts', hunks: [] });
  });

  it('stages, unstages and discards a hunk; a stale hunk is refused', async () => {
    const stub = new GitStub({ files: { 'a.ts': twenty } });
    const c = stub.client();
    const lines = twenty.split('\n');
    lines[1] = 'TWO';
    lines[17] = 'EIGHTEEN';
    stub.write('a.ts', lines.join('\n'));
    const d = await c.diff({ path: 'a.ts' });
    expect(d.hunks.map((h) => h.header)).toEqual(['@@ -1,5 +1,5 @@', '@@ -15,6 +15,6 @@']);
    // A removal before its addition, as git writes them.
    expect(d.hunks[0]!.lines.slice(1, 3)).toEqual(['-line 2', '+TWO']);
    await c.applyHunk({ path: 'a.ts', hunk: d.hunks[0]!.id, action: 'stage' });
    expect(stub.index.get('a.ts')).toContain('TWO');
    expect(stub.index.get('a.ts')).not.toContain('EIGHTEEN');
    const staged = await c.diff({ path: 'a.ts', staged: true });
    expect(staged.hunks).toHaveLength(1);
    await c.applyHunk({ path: 'a.ts', hunk: staged.hunks[0]!.id, action: 'unstage' });
    expect(stub.index.get('a.ts')).toBe(stub.headTree.get('a.ts'));
    // Claude edits the file meanwhile: the hunk the tab shows is stale.
    const before = await c.diff({ path: 'a.ts' });
    stub.write('a.ts', stub.worktree.get('a.ts')!.replace('line 3', 'THREE'));
    expect(
      await codeOf(c.applyHunk({ path: 'a.ts', hunk: before.hunks[0]!.id, action: 'stage' })),
    ).toBe(GIT_ERRORS.stale);
    const now = await c.diff({ path: 'a.ts' });
    await c.applyHunk({ path: 'a.ts', hunk: now.hunks[1]!.id, action: 'discard' });
    expect(stub.worktree.get('a.ts')).not.toContain('EIGHTEEN');
    expect(stub.worktree.get('a.ts')).toContain('THREE');
  });

  it('cuts hunks as git does: ids from ranges and lines', () => {
    const [h] = hunksOf(null, 'a\nb\n');
    expect(h).toMatchObject({ header: '@@ -0,0 +1,2 @@', lines: ['+a', '+b'] });
    expect(h!.id).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 });
    expect(h!.id.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(hunksOf('a\n', 'b\n')[0]).toMatchObject({ header: '@@ -1 +1 @@', lines: ['-a', '+b'] });
    expect(hunksOf('x\n', 'x\n')).toEqual([]);
  });

  it('marks a last line without a newline, and applies such hunks exactly', async () => {
    expect(hunksOf('a\nb', 'a\nb\n')[0]!.lines).toEqual([
      ' a',
      '-b',
      '\\ No newline at end of file',
      '+b',
    ]);
    expect(hunksOf('a\n', 'a\nc')[0]!.lines).toEqual([' a', '+c', '\\ No newline at end of file']);
    const stub = new GitStub({ files: { 'a.ts': 'a\nb' } });
    const c = stub.client();
    stub.write('a.ts', 'a\nB\nc');
    const d = await c.diff({ path: 'a.ts' });
    await c.applyHunk({ path: 'a.ts', hunk: d.hunks[0]!.id, action: 'stage' });
    expect(stub.index.get('a.ts')).toBe('a\nB\nc');
    const staged = await c.diff({ path: 'a.ts', staged: true });
    await c.applyHunk({ path: 'a.ts', hunk: staged.hunks[0]!.id, action: 'unstage' });
    expect(stub.index.get('a.ts')).toBe('a\nb');
    await c.applyHunk({ path: 'a.ts', hunk: d.hunks[0]!.id, action: 'discard' });
    expect(stub.worktree.get('a.ts')).toBe('a\nb');
  });

  it('a diff says the modes, too large, binary, and cuts its hunks', async () => {
    const stub = everyState({ merging: false });
    const c = stub.client();
    expect(await c.diff({ path: 'packages/a/run.sh' })).toMatchObject({
      oldMode: '100644',
      newMode: '100755',
      hunks: [],
    });
    expect(await c.diff({ path: 'packages/a/untracked.ts' })).toMatchObject({
      oldMode: null,
      newMode: '100644',
      oldText: null,
    });
    stub.tooLarge.add('packages/a/modified.ts');
    expect(await c.diff({ path: 'packages/a/modified.ts' })).toMatchObject({
      tooLarge: true,
      binary: false,
      oldText: null,
      hunks: [],
    });
    stub.binary.add('packages/a/both.ts');
    expect(await c.diff({ path: 'packages/a/both.ts' })).toMatchObject({ binary: true, hunks: [] });
    const many = new GitStub({ files: { 'a.ts': twenty } });
    many.write('a.ts', twenty.replace('line 2\n', 'TWO\n').replace('line 18\n', 'X\n'));
    many.hunksMax = 1;
    expect(await many.client().diff({ path: 'a.ts' })).toMatchObject({ hunksTruncated: true });
  });

  it("show finds a commit's renames, and its diff follows them with orig", async () => {
    const stub = new GitStub({ files: { 'old.ts': 'same\n', 'b.ts': 'b\n' } });
    const sha = stub.commitFiles({ 'old.ts': null, 'new.ts': 'same\n', 'b.ts': 'B\n' }, 'Move');
    const c = stub.client();
    const shown = await c.show({ sha });
    expect(shown.files).toEqual([
      { path: 'b.ts', state: 'modified' },
      { path: 'new.ts', orig: 'old.ts', state: 'renamed' },
    ]);
    expect(shown.truncated).toBe(false);
    const d = await c.diff({ path: 'new.ts', commit: sha, orig: 'old.ts' });
    expect(d).toMatchObject({ orig: 'old.ts', oldText: 'same\n', newText: 'same\n', hunks: [] });
    stub.showMax = 1;
    expect((await c.show({ sha })).truncated).toBe(true);
  });

  it('commits, amends, and fails on a hook with its output', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    expect(await codeOf(c.commit({ summary: 'Nothing', amend: false }))).toBe(GIT_ERRORS.failed);
    stub.stageText('a.ts', 'b\n');
    stub.hookFails = 'lint: a.ts:1 bad';
    await expect(c.commit({ summary: 'Fix', amend: false })).rejects.toMatchObject({
      code: GIT_ERRORS.hookFailed,
      message: 'lint: a.ts:1 bad',
    });
    const { sha } = await c.commit({ summary: 'Fix', description: 'Why.', amend: false });
    expect((await c.show({ sha })).message).toBe('Fix\n\nWhy.');
    const amended = await c.commit({ summary: 'Fix better', amend: true });
    const log = await c.log({ skip: 0, limit: 10 });
    expect(log.commits.map((x) => x.summary)).toEqual(['Fix better', 'First commit']);
    expect(log.commits[0]!.sha).toBe(amended.sha);
  });

  it('lists history in topo order: a merge, its second line, then its first', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    await c.createBranch({ name: 'side', checkout: false });
    stub.commitFiles({ 'a.ts': 'main 1\n' }, 'Main 1');
    await c.checkout({ branch: 'side' });
    stub.commitFiles({ 'b.ts': 'side 1\n' }, 'Side 1');
    stub.commitFiles({ 'b.ts': 'side 2\n' }, 'Side 2');
    await c.checkout({ branch: 'main' });
    stub.commitFiles({ 'a.ts': 'main 2\n' }, 'Main 2');
    stub.startMerge({ ref: 'side', conflicts: [] });
    stub.stageText('b.ts', 'side 2\n');
    await c.commit({ summary: "Merge branch 'side'", amend: false });
    const log = await c.log({ skip: 0, limit: 10 });
    expect(log.commits.map((x) => x.summary)).toEqual([
      "Merge branch 'side'",
      'Side 2',
      'Side 1',
      'Main 2',
      'Main 1',
      'First commit',
    ]);
  });

  it('switches branches, refusing over changes or untracked files (DIRTY)', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    await c.createBranch({ name: 'feature/y', checkout: true });
    stub.commitFiles({ 'a.ts': 'y\n', 'new.ts': 'on y\n' }, 'On y');
    await c.checkout({ branch: 'main' });
    expect(stub.worktree.get('a.ts')).toBe('a\n');
    expect(stub.worktree.has('new.ts')).toBe(false);
    stub.write('a.ts', 'mine\n');
    await expect(c.checkout({ branch: 'feature/y' })).rejects.toMatchObject({
      code: GIT_ERRORS.dirty,
      message: expect.stringContaining('\ta.ts'),
    });
    stub.write('a.ts', 'a\n');
    stub.write('new.ts', 'mine too\n');
    await expect(c.checkout({ branch: 'feature/y' })).rejects.toMatchObject({
      code: GIT_ERRORS.dirty,
      message: expect.stringContaining('untracked working tree files would be overwritten'),
    });
    // Stash and switch takes untracked files along.
    await c.stash({ message: 'Before switching to feature/y', includeUntracked: true });
    await c.checkout({ branch: 'feature/y' });
    expect(stub.worktree.get('new.ts')).toBe('on y\n');
  });

  it('deletes merged branches only', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    await c.createBranch({ name: 'feature/y', checkout: true });
    stub.commitFiles({ 'a.ts': 'y\n' }, 'On y');
    await c.checkout({ branch: 'main' });
    expect(await codeOf(c.deleteBranch({ name: 'feature/y' }))).toBe(GIT_ERRORS.failed);
    await c.createBranch({ name: 'merged', checkout: false });
    await c.deleteBranch({ name: 'merged' });
    expect((await c.branches()).branches.map((b) => b.name)).toEqual(['feature/y', 'main']);
  });

  it('fetches, lists remote-only branches, checks one out with its remote', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
    const c = stub.client();
    stub.remoteCommit('feature/z', { 'z.ts': 'z\n' });
    stub.remoteCommit('feature/z', { 'z.ts': 'z\n' }, 'Fork', 'fork');
    expect((await c.branches()).branches).toHaveLength(1);
    await c.fetch();
    const remote = (await c.branches()).branches.filter((b) => b.remote !== null);
    expect(remote.map((b) => `${b.remote}/${b.name}`)).toEqual([
      'fork/feature/z',
      'origin/feature/z',
    ]);
    expect(remote[0]).toMatchObject({ upstream: null, current: false });
    // Two remotes have it: switch can't guess, the remote says which.
    expect(await codeOf(c.checkout({ branch: 'feature/z' }))).toBe(GIT_ERRORS.failed);
    expect(await codeOf(c.checkout({ branch: 'feature/q', remote: 'origin' }))).toBe(
      GIT_ERRORS.failed,
    );
    await c.checkout({ branch: 'feature/z', remote: 'origin' });
    expect(await c.status()).toMatchObject({
      branch: 'feature/z',
      upstream: 'origin/feature/z',
      headPushed: true,
      defaultRemote: 'origin',
    });
    expect(await codeOf(c.checkout({ branch: 'feature/z', remote: 'origin' }))).toBe(
      GIT_ERRORS.failed,
    );
  });

  it('pulls, pushes and publishes; DIVERGED, REJECTED and AUTH', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
    const c = stub.client();
    stub.remoteCommit('main', { 'b.ts': 'b\n' });
    await c.fetch();
    expect(await c.status()).toMatchObject({ behind: 1, ahead: 0 });
    await c.pull();
    expect(stub.worktree.get('b.ts')).toBe('b\n');
    stub.commitFiles({ 'a.ts': 'mine\n' });
    expect(await c.status()).toMatchObject({ ahead: 1, headPushed: false });
    await c.push();
    expect(await c.status()).toMatchObject({ ahead: 0, headPushed: true });
    stub.commitFiles({ 'a.ts': 'more\n' });
    stub.remoteCommit('main', { 'c.ts': 'c\n' });
    expect(await codeOf(c.push())).toBe(GIT_ERRORS.rejected);
    expect(await codeOf(c.pull())).toBe(GIT_ERRORS.diverged);
    stub.pullStrategy = 'merge';
    await c.pull();
    expect((await c.log({ skip: 0, limit: 1 })).commits[0]!.parents).toHaveLength(2);
    await c.push();
    await c.createBranch({ name: 'new', checkout: true });
    expect(await codeOf(c.push())).toBe(GIT_ERRORS.failed);
    await c.push({ publish: true });
    expect(await c.status()).toMatchObject({ upstream: 'origin/new', headPushed: true });
    stub.needsLogin = true;
    expect(await codeOf(c.fetch())).toBe(GIT_ERRORS.auth);
  });

  it('a pull that conflicts answers CONFLICT and leaves the state for the panel', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
    const c = stub.client();
    const before = stub.head;
    stub.commitFiles({ 'a.ts': 'ours\n' });
    const mine = stub.head;
    stub.remoteCommit('main', { 'a.ts': 'theirs\n' });
    stub.pullStrategy = 'rebase';
    let changed = 0;
    stub.api.on('git.changed', () => changed++);
    expect(await codeOf(c.pull())).toBe(GIT_ERRORS.conflict);
    expect(changed).toBe(1);
    const s = await c.status();
    expect(s).toMatchObject({ state: 'rebasing' });
    expect(s.entries.find((e) => e.path === 'a.ts')).toMatchObject({ conflicted: true });
    // Abort comes back to the exact HEAD.
    await c.abort();
    expect(await c.status()).toMatchObject({ state: 'none', head: mine, entries: [] });
    expect(before).not.toBe(mine);
  });

  it('a branch deleted on the remote shows its upstream gone', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
    const c = stub.client();
    stub.remoteDelete('main');
    await c.fetch();
    expect(await c.status()).toMatchObject({
      upstream: 'origin/main',
      upstreamGone: true,
      ahead: 0,
      behind: 0,
      headPushed: false,
    });
    expect(await codeOf(c.pull())).toBe(GIT_ERRORS.failed);
  });

  it('stashes by sha: nothing to stash, apply, pop, drop, and STALE when the list moved', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    expect(await c.stash({ includeUntracked: false })).toEqual({ stashed: false });
    stub.write('a.ts', 'changed\n');
    stub.write('new.ts', 'new\n');
    const made = await c.stash({ message: 'Before switching to main', includeUntracked: true });
    expect(made).toEqual({ stashed: true, sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect((await c.status()).entries).toEqual([]);
    const { stashes } = await c.stashList();
    expect(stashes).toMatchObject([
      { index: 0, name: 'stash@{0}', sha: made.sha, message: 'On main: Before switching to main' },
    ]);
    await c.stashApply({ index: 0, expect: made.sha!, pop: false });
    expect(stub.worktree.get('new.ts')).toBe('new\n');
    expect((await c.stashList()).stashes).toHaveLength(1);
    // Applying over the same changes: git refuses.
    expect(await codeOf(c.stashApply({ index: 0, expect: made.sha!, pop: true }))).toBe(
      GIT_ERRORS.failed,
    );
    // Another stash pushed meanwhile: index 0 is not the one shown.
    stub.write('b.ts', 'b\n');
    await c.stash({ includeUntracked: true });
    expect(await codeOf(c.stashDrop({ index: 0, expect: made.sha! }))).toBe(GIT_ERRORS.stale);
    await c.stashDrop({ index: 1, expect: made.sha! });
    expect((await c.stashList()).stashes).toHaveLength(1);
  });

  it('a stash that conflicts with HEAD answers CONFLICT and is kept', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    stub.write('a.ts', 'stashed\n');
    const { sha } = await c.stash({ includeUntracked: false });
    stub.commitFiles({ 'a.ts': 'committed\n' });
    expect(await codeOf(c.stashApply({ index: 0, expect: sha!, pop: true }))).toBe(
      GIT_ERRORS.conflict,
    );
    expect((await c.stashList()).stashes).toHaveLength(1);
    expect((await c.status()).entries).toMatchObject([{ path: 'a.ts', conflicted: true }]);
  });

  it('a rebase stops on conflicts: Continue once resolved, Abort to where it was', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    const head = stub.head;
    stub.startRebase({ ref: 'origin/main', done: 3, total: 7, conflicts: ['a.ts'] });
    expect(await c.status()).toMatchObject({
      state: 'rebasing',
      rebaseStep: { done: 3, total: 7 },
    });
    expect(await codeOf(c.continue())).toBe(GIT_ERRORS.failed);
    await expect(c.commit({ summary: 'x', amend: false })).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
      message: expect.stringContaining(
        'Committing is not possible because you have unmerged files',
      ),
    });
    await c.abort();
    expect(await c.status()).toMatchObject({ state: 'none', head, entries: [] });
    stub.startRebase({ ref: 'origin/main', done: 1, total: 1, conflicts: ['a.ts'] });
    stub.write('a.ts', 'resolved\n');
    await c.stage({ paths: ['a.ts'] });
    await c.continue();
    expect(await c.status()).toMatchObject({ state: 'none', entries: [] });
    expect(await codeOf(c.abort())).toBe(GIT_ERRORS.failed);
  });

  it('reverting and applying go on with Continue and stop with Abort too', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    stub.startRevert({ ref: 'abc1234', conflicts: [{ path: 'a.ts', kind: 'deleted-by-them' }] });
    expect(await c.status()).toMatchObject({
      state: 'reverting',
      mergeMessage: 'Revert "abc1234"',
      entries: [{ path: 'a.ts', index: 'modified', worktree: 'deleted', conflicted: true }],
    });
    await c.stage({ paths: ['a.ts'] });
    await c.continue();
    expect((await c.status()).state).toBe('none');
    stub.startApply({ done: 2, total: 5, conflicts: ['a.ts'] });
    expect(await c.status()).toMatchObject({
      state: 'applying',
      rebaseStep: { done: 2, total: 5 },
    });
    await c.abort();
    expect((await c.status()).state).toBe('none');
  });

  it('a merge in progress concludes with a commit of two parents', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    await stub.client().createBranch({ name: 'feature/x', checkout: false });
    stub.startMerge({ ref: 'feature/x', conflicts: ['a.ts'] });
    await stub.client().stage({ paths: ['a.ts'] });
    const { sha } = await stub
      .client()
      .commit({ summary: "Merge branch 'feature/x'", amend: false });
    expect((await stub.client().show({ sha })).parents).toHaveLength(2);
    expect((await stub.client().status()).state).toBe('none');
  });

  it('has the switches for the other codes, and scripted failures', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    stub.locked = true;
    expect(await codeOf(c.stage({ paths: ['a.ts'] }))).toBe(GIT_ERRORS.locked);
    stub.locked = false;
    stub.fail('git.push', GIT_ERRORS.auth, 'no login', 2);
    expect(await codeOf(c.push())).toBe(GIT_ERRORS.auth);
    expect(await codeOf(c.push())).toBe(GIT_ERRORS.auth);
    stub.notARepo = true;
    expect(await codeOf(c.status())).toBe(GIT_ERRORS.notARepo);
  });

  it('sends git.changed after its writes, on its Api and on a fake service', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const heard: unknown[] = [];
    stub.api.on('git.changed', (e) => heard.push(e));
    stub.write('a.ts', 'b\n');
    await stub.client().stage({ paths: ['a.ts'] });
    expect(heard).toEqual([{ sessionId: 's1' }]);
    const server = new FakeServer();
    stub.serve(server);
    expect(Object.keys(server.handlers)).toEqual(expect.arrayContaining([...GIT_METHODS]));
    stub.notARepo = true;
    await expect(server.handlers['git.status']!({ sessionId: 's1' })).rejects.toMatchObject({
      code: GIT_ERRORS.notARepo,
    });
  });
});
