import { FILES_ERRORS, GIT_ERRORS, GIT_METHODS, methods } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { gitClient, gitProblemText } from '../../src/lib/git/git-client';
import { RequestError } from '../../src/lib/service/client';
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
    expect(gitProblemText(GIT_ERRORS.notARepo, 'fatal: …', 'wobble')).toBe('Not a git repository');
    expect(gitProblemText(GIT_ERRORS.locked, 'fatal: …', 'wobble')).toMatch(/index\.lock/);
    expect(gitProblemText(GIT_ERRORS.failed, '  error: nope \n', 'wobble')).toBe('error: nope');
  });
});

describe('the stub repository', () => {
  it('answers every git method, in the protocol shapes', async () => {
    const stub = everyState({ merging: false });
    const c = stub.client();
    const check = async (m: (typeof GIT_METHODS)[number], r: Promise<unknown>) =>
      expect(methods[m].result.safeParse(await r).success, m).toBe(true);
    expect(Object.keys(stub.handlers).sort()).toEqual([...GIT_METHODS].sort());
    await check('git.status', c.status());
    await check('git.diff', c.diff({ path: 'packages/a/modified.ts' }));
    await check('git.branches', c.branches());
    await check('git.log', c.log({ skip: 0, limit: 10 }));
    await check('git.show', c.show({ sha: stub.head! }));
    await check('git.stashList', c.stashList());
    await check('git.commit', c.commit({ summary: 'Commit', amend: false }));
  });

  it('shows every state, inside the chat folder and elsewhere', async () => {
    const s = await everyState().client().status();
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
    expect(by['packages/a/conflict.ts']).toMatchObject({ conflicted: true });
    expect(by['packages/b/one.ts']).toMatchObject({ index: 'modified' });
    expect(s).toMatchObject({ state: 'merging', stateRef: 'feature/x', chatPrefix: 'packages/a' });
    expect(s.mergeMessage).toBe("Merge branch 'feature/x'");
    const rare = withRareStates(s).entries.map((e) => e.index);
    expect(rare).toEqual(expect.arrayContaining(['copied', 'typechange', 'ignored']));
  });

  it('a repository with no commits, and a detached HEAD', async () => {
    const empty = new GitStub();
    empty.write('a.ts', 'a\n');
    expect(await empty.client().status()).toMatchObject({
      head: null,
      branch: 'main',
      upstream: null,
    });
    expect(await empty.client().log({ skip: 0, limit: 10 })).toEqual({ commits: [], more: false });
    const detached = new GitStub({ files: { 'a.ts': 'a\n' } });
    detached.detach();
    expect(await detached.client().status()).toMatchObject({ branch: null, head: detached.head });
  });

  it('stages, unstages and discards (an untracked file to the bin)', async () => {
    const stub = everyState({ merging: false });
    const c = stub.client();
    await c.stage({ paths: ['packages/a/modified.ts'] });
    await c.unstage({ paths: ['packages/a/staged.ts', 'packages/a/added.ts'] });
    const s = await c.status();
    const by = Object.fromEntries(s.entries.map((e) => [e.path, e]));
    expect(by['packages/a/modified.ts']).toMatchObject({
      index: 'modified',
      worktree: 'unmodified',
    });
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
    stub.binRefuses = 'The bin is full.';
    stub.write('packages/a/x.ts', 'x\n');
    expect(await codeOf(c.discard({ paths: ['packages/a/x.ts'], trash: true }))).toBe(
      FILES_ERRORS.trashFailed,
    );
    expect(await c.discard({ paths: ['packages/a/x.ts'], trash: false })).toEqual({
      trashed: false,
    });
  });

  it('stages, unstages and discards a hunk; a stale hunk is refused', async () => {
    const stub = new GitStub({
      files: { 'a.ts': Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n' },
    });
    const c = stub.client();
    const lines = stub.worktree.get('a.ts')!.split('\n');
    lines[1] = 'TWO';
    lines[17] = 'EIGHTEEN';
    stub.write('a.ts', lines.join('\n'));
    const d = await c.diff({ path: 'a.ts' });
    expect(d.hunks.map((h) => h.header)).toEqual(['@@ -1,5 +1,5 @@', '@@ -15,6 +15,6 @@']);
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
    expect(hunksOf('a\n', 'b\n')[0]!.header).toBe('@@ -1 +1 @@');
    expect(hunksOf('x\n', 'x\n')).toEqual([]);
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

  it('switches branches, refusing over local changes (DIRTY), and deletes merged ones only', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    await c.createBranch({ name: 'feature/y', checkout: true });
    stub.commitFiles({ 'a.ts': 'y\n' }, 'On y');
    await c.checkout({ branch: 'main' });
    expect(stub.worktree.get('a.ts')).toBe('a\n');
    stub.write('a.ts', 'mine\n');
    await expect(c.checkout({ branch: 'feature/y' })).rejects.toMatchObject({
      code: GIT_ERRORS.dirty,
      message: expect.stringContaining('\ta.ts'),
    });
    stub.write('a.ts', 'a\n');
    expect(await codeOf(c.deleteBranch({ name: 'feature/y' }))).toBe(GIT_ERRORS.failed);
    await c.createBranch({ name: 'merged', checkout: false });
    await c.deleteBranch({ name: 'merged' });
    expect((await c.branches()).branches.map((b) => b.name)).toEqual(['feature/y', 'main']);
  });

  it('fetches, lists remote-only branches, checks one out as tracking', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' }, origin: true });
    const c = stub.client();
    stub.remoteCommit('feature/z', { 'z.ts': 'z\n' });
    expect((await c.branches()).branches).toHaveLength(1);
    await c.fetch();
    const remote = (await c.branches()).branches.find((b) => b.remote === 'origin');
    expect(remote).toMatchObject({ name: 'feature/z', upstream: null, current: false });
    await c.checkout({ branch: 'feature/z' });
    expect(await c.status()).toMatchObject({
      branch: 'feature/z',
      upstream: 'origin/feature/z',
      headPushed: true,
    });
  });

  it('pulls, pushes and publishes; a diverged pull is DIVERGED; a login is AUTH', async () => {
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
    expect(await codeOf(c.pull())).toBe(GIT_ERRORS.diverged);
    stub.pullStrategy = 'merge';
    await c.pull();
    expect((await c.log({ skip: 0, limit: 1 })).commits[0]!.parents).toHaveLength(2);
    await c.createBranch({ name: 'new', checkout: true });
    expect(await codeOf(c.push())).toBe(GIT_ERRORS.failed);
    await c.push({ publish: true });
    expect(await c.status()).toMatchObject({ upstream: 'origin/new', headPushed: true });
    stub.needsLogin = true;
    expect(await codeOf(c.fetch())).toBe(GIT_ERRORS.auth);
  });

  it('stashes and applies, pops and drops', async () => {
    const stub = new GitStub({ files: { 'a.ts': 'a\n' } });
    const c = stub.client();
    stub.write('a.ts', 'changed\n');
    stub.write('new.ts', 'new\n');
    await c.stash({ message: 'Before switching to main', includeUntracked: true });
    expect((await c.status()).entries).toEqual([]);
    const { stashes } = await c.stashList();
    expect(stashes).toMatchObject([
      { index: 0, name: 'stash@{0}', message: 'On main: Before switching to main' },
    ]);
    await c.stashApply({ index: 0, pop: false });
    expect(stub.worktree.get('new.ts')).toBe('new\n');
    expect((await c.stashList()).stashes).toHaveLength(1);
    expect(await codeOf(c.stashApply({ index: 0, pop: true }))).toBe(GIT_ERRORS.failed);
    await c.stashDrop({ index: 0 });
    expect(await codeOf(c.stashDrop({ index: 0 }))).toBe(GIT_ERRORS.failed);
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
    expect(await codeOf(c.commit({ summary: 'x', amend: false }))).toBe(GIT_ERRORS.failed);
    await c.abort();
    expect(await c.status()).toMatchObject({ state: 'none', head, entries: [] });
    stub.startRebase({ ref: 'origin/main', done: 1, total: 1, conflicts: ['a.ts'] });
    stub.write('a.ts', 'resolved\n');
    await c.stage({ paths: ['a.ts'] });
    await c.continue();
    expect(await c.status()).toMatchObject({ state: 'none', entries: [] });
    expect(await codeOf(c.abort())).toBe(GIT_ERRORS.failed);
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
