/** `git.status` on real temp repositories. */
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GIT_ERRORS, GitStatusSchema, type GitEntry } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { readStatus } from '../../src/vcs/status.js';
import { Vcs } from '../../src/vcs/repo.js';
import {
  cloneOf,
  commitFiles,
  hasGit,
  head,
  makeRepo,
  open,
  put,
  sh,
  tmpProject,
  withOrigin,
} from './helpers.js';

const statusOf = async (dir: string) => {
  const s = await readStatus(await open(dir));
  // Every answer is one the protocol carries.
  expect(GitStatusSchema.safeParse(s).success).toBe(true);
  return s;
};

const entry = (
  path: string,
  index: GitEntry['index'],
  worktree: GitEntry['worktree'],
  more: Partial<GitEntry> = {},
): GitEntry => ({
  path,
  index,
  worktree,
  conflicted: false,
  ...more,
});

describe.skipIf(!hasGit)('readStatus', () => {
  it('describes a clean repository on its branch', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const s = await statusOf(root);
    expect(s).toMatchObject({
      repoRoot: realpathSync.native(root),
      chatPrefix: '',
      branch: 'main',
      head: head(root),
      upstream: null,
      upstreamGone: false,
      ahead: 0,
      behind: 0,
      defaultRemote: null,
      headPushed: false,
      state: 'none',
      entries: [],
      truncated: false,
    });
    expect(s.rebaseStep).toBeUndefined();
    expect(s.mergeMessage).toBeUndefined();
  });

  it('lists modified, staged, untracked, deleted and renamed files, one entry each', async () => {
    const root = makeRepo({
      'mod.txt': 'a\n',
      'staged.txt': 'a\n',
      'both.txt': 'a\n',
      'gone.txt': 'a\n',
      'old name.txt': 'moved\nmoved\nmoved\n',
      'back.txt': 'back\n',
    });
    put(root, 'mod.txt', 'a\nb\n');
    put(root, 'staged.txt', 'a\nstaged\n');
    sh(root, 'add', 'staged.txt');
    put(root, 'both.txt', 'a\nstaged\n');
    sh(root, 'add', 'both.txt');
    put(root, 'both.txt', 'a\nstaged\nmore\n');
    rmSync(path.join(root, 'gone.txt'));
    sh(root, 'mv', 'old name.txt', 'new name.txt');
    put(root, 'deep/er/new.ts', 'new\n');
    put(root, 'deep/other.ts', 'new\n');
    // Deleted in the index, on disk again: porcelain's `D.` and `?`.
    sh(root, 'rm', '-q', '--cached', 'back.txt');
    const s = await statusOf(root);
    expect(s.entries).toEqual([
      entry('back.txt', 'deleted', 'untracked'),
      entry('both.txt', 'modified', 'modified'),
      entry('deep/er/new.ts', 'untracked', 'untracked'),
      entry('deep/other.ts', 'untracked', 'untracked'),
      entry('gone.txt', 'unmodified', 'deleted'),
      entry('mod.txt', 'unmodified', 'modified'),
      entry('new name.txt', 'renamed', 'unmodified', { orig: 'old name.txt' }),
      entry('staged.txt', 'modified', 'unmodified'),
    ]);
  });

  it('lists a new file staged, and one only in the index', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'b.txt', 'b\n');
    sh(root, 'add', 'b.txt');
    rmSync(path.join(root, 'b.txt'));
    put(root, 'c.txt', 'c\n');
    sh(root, 'add', 'c.txt');
    expect((await statusOf(root)).entries).toEqual([
      entry('b.txt', 'added', 'deleted'),
      entry('c.txt', 'added', 'unmodified'),
    ]);
  });

  it('works in a repository with no commits yet', async () => {
    const root = makeRepo();
    put(root, 'a.txt', 'a\n');
    put(root, 'b.txt', 'b\n');
    sh(root, 'add', 'b.txt');
    const s = await statusOf(root);
    expect(s).toMatchObject({ branch: 'main', head: null, upstream: null, headPushed: false });
    expect(s.entries).toEqual([
      entry('a.txt', 'untracked', 'untracked'),
      entry('b.txt', 'added', 'unmodified'),
    ]);
  });

  it('works on a detached HEAD', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const first = head(root);
    commitFiles(root, { 'a.txt': 'b\n' });
    sh(root, 'switch', '-q', '--detach', first);
    const s = await statusOf(root);
    expect(s).toMatchObject({ branch: null, head: first, upstream: null, ahead: 0, behind: 0 });
  });

  it('marks conflicted files, each side as the protocol says', async () => {
    const root = makeRepo({ 'both.txt': 'base\n', 'gone.txt': 'base\n', 'kept.txt': 'base\n' });
    sh(root, 'switch', '-q', '-c', 'feature');
    commitFiles(root, { 'both.txt': 'theirs\n', 'gone.txt': 'theirs\n', 'added.txt': 'theirs\n' });
    sh(root, 'rm', '-q', 'kept.txt');
    sh(root, 'commit', '-q', '-m', 'Drop kept');
    sh(root, 'switch', '-q', 'main');
    put(root, 'kept.txt', 'ours\n');
    sh(root, 'rm', '-q', 'gone.txt');
    commitFiles(root, { 'both.txt': 'ours\n', 'added.txt': 'ours\n' });
    expect(() => sh(root, 'merge', 'feature')).toThrow();
    const s = await statusOf(root);
    expect(s.state).toBe('merging');
    expect(s.stateRef).toBe('feature');
    expect(s.mergeMessage).toMatch(/^Merge branch 'feature'/);
    expect(s.mergeMessage).not.toContain('#');
    expect(s.entries).toEqual([
      entry('added.txt', 'added', 'added', { conflicted: true }),
      entry('both.txt', 'modified', 'modified', { conflicted: true }),
      entry('gone.txt', 'deleted', 'modified', { conflicted: true }),
      entry('kept.txt', 'modified', 'deleted', { conflicted: true }),
    ]);
  });

  it('says how far a rebase is, and which branch it rebases', async () => {
    const root = makeRepo({ 'a.txt': 'base\n' });
    sh(root, 'switch', '-q', '-c', 'feature');
    commitFiles(root, { 'b.txt': 'one\n' }, 'One');
    commitFiles(root, { 'a.txt': 'feature\n' }, 'Two');
    commitFiles(root, { 'c.txt': 'three\n' }, 'Three');
    sh(root, 'switch', '-q', 'main');
    commitFiles(root, { 'a.txt': 'main\n' });
    sh(root, 'switch', '-q', 'feature');
    expect(() => sh(root, 'rebase', 'main')).toThrow();
    const s = await statusOf(root);
    expect(s.state).toBe('rebasing');
    expect(s.rebaseStep).toEqual({ done: 2, total: 3 });
    expect(s.stateRef).toBe('feature');
    expect(s.entries.find((e) => e.path === 'a.txt')?.conflicted).toBe(true);
  });

  it('says how far a rebase is with the apply backend', async () => {
    const root = makeRepo({ 'a.txt': 'base\n' });
    sh(root, 'switch', '-q', '-c', 'feature');
    commitFiles(root, { 'a.txt': 'feature\n' }, 'One');
    commitFiles(root, { 'b.txt': 'two\n' }, 'Two');
    sh(root, 'switch', '-q', 'main');
    commitFiles(root, { 'a.txt': 'main\n' });
    sh(root, 'switch', '-q', 'feature');
    expect(() => sh(root, 'rebase', '--apply', 'main')).toThrow();
    const s = await statusOf(root);
    expect(s).toMatchObject({
      state: 'rebasing',
      rebaseStep: { done: 1, total: 2 },
      stateRef: 'feature',
    });
  });

  it('says a revert is in progress, with its prepared message', async () => {
    const root = makeRepo({ 'a.txt': 'one\n' });
    const target = commitFiles(root, { 'a.txt': 'two\n' }, 'Make it two');
    commitFiles(root, { 'a.txt': 'three\n' });
    expect(() => sh(root, 'revert', '--no-edit', target)).toThrow();
    const s = await statusOf(root);
    expect(s).toMatchObject({ state: 'reverting', stateRef: target.slice(0, 7) });
    expect(s.mergeMessage).toMatch(/^Revert "Make it two"/);
  });

  it('says a mailbox is being applied (git am), and how far', async () => {
    const root = makeRepo({ 'a.txt': 'base\n' });
    sh(root, 'switch', '-q', '-c', 'feature');
    commitFiles(root, { 'a.txt': 'feature\n' }, 'Patch one');
    commitFiles(root, { 'b.txt': 'b\n' }, 'Patch two');
    const mbox = path.join(tmpProject('tg-vcs-mbox-'), 'patches.mbox');
    writeFileSync(mbox, sh(root, 'format-patch', '--stdout', 'main..feature'));
    sh(root, 'switch', '-q', 'main');
    commitFiles(root, { 'a.txt': 'main\n' });
    expect(() => sh(root, 'am', mbox)).toThrow();
    const s = await statusOf(root);
    expect(s).toMatchObject({ state: 'applying', rebaseStep: { done: 1, total: 2 } });
    expect(s.stateRef).toBeUndefined();
  });

  it('keeps a cherry-pick of several commits in progress once a step was committed by hand', async () => {
    const root = makeRepo({ 'a.txt': 'base\n' });
    sh(root, 'switch', '-q', '-c', 'feature');
    const one = commitFiles(root, { 'a.txt': 'feature\n' }, 'One');
    commitFiles(root, { 'b.txt': 'two\n' }, 'Two');
    sh(root, 'switch', '-q', 'main');
    commitFiles(root, { 'a.txt': 'main\n' });
    expect(() => sh(root, 'cherry-pick', 'main..feature')).toThrow();
    put(root, 'a.txt', 'both\n');
    sh(root, 'add', 'a.txt');
    sh(root, 'commit', '-q', '--no-edit');
    const s = await statusOf(root);
    // The step it stopped at, until it goes on.
    expect(s).toMatchObject({ state: 'cherry-picking', stateRef: one.slice(0, 7) });
  });

  it('cuts past 5,000 entries, the chat folder first', async () => {
    const root = makeRepo({ 'keep.txt': 'k\n' });
    // 5,001 files elsewhere, and a few in the chat's folder, which come first.
    for (let i = 0; i < 5001; i++) {
      put(root, `elsewhere/${String(i).padStart(5, '0')}.txt`, '');
    }
    put(root, 'zz-chat/one.txt', '1');
    put(root, 'zz-chat/two.txt', '2');
    const s = await statusOf(path.join(root, 'zz-chat'));
    expect(s.chatPrefix).toBe('zz-chat');
    expect(s.truncated).toBe(true);
    expect(s.entries).toHaveLength(5000);
    expect(s.entries.slice(0, 2).map((e) => e.path)).toEqual([
      'zz-chat/one.txt',
      'zz-chat/two.txt',
    ]);
    expect(s.entries[2]!.path).toBe('elsewhere/00000.txt');
  }, 60_000);

  it('names the chat folder in a subfolder, with / on every platform', async () => {
    const root = makeRepo({ 'packages/a b/ö.ts': 'x\n', 'packages/b/y.ts': 'y\n' });
    put(root, 'packages/a b/ö.ts', 'changed\n');
    put(root, 'packages/b/y.ts', 'changed\n');
    const s = await statusOf(path.join(root, 'packages', 'a b'));
    expect(s.repoRoot).toBe(realpathSync.native(root));
    expect(s.chatPrefix).toBe('packages/a b');
    expect(s.entries.map((e) => e.path)).toEqual(['packages/a b/ö.ts', 'packages/b/y.ts']);
  });

  it.skipIf(process.platform === 'win32')(
    'leaves out a name the protocol can’t carry (a backslash in it)',
    async () => {
      const root = makeRepo({ 'a.txt': 'a\n' });
      put(root, 'odd\\name.txt', 'x\n');
      put(root, 'b.txt', 'b\n');
      expect((await statusOf(root)).entries.map((e) => e.path)).toEqual(['b.txt']);
    },
  );

  it('counts ahead and behind against the upstream, and says when it is gone', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    commitFiles(other, { 'theirs.txt': 't\n' });
    sh(other, 'push', '-q');
    commitFiles(root, { 'mine.txt': 'm\n' });
    commitFiles(root, { 'mine2.txt': 'm\n' });
    sh(root, 'fetch', '-q');
    let s = await statusOf(root);
    expect(s).toMatchObject({
      upstream: 'origin/main',
      ahead: 2,
      behind: 1,
      upstreamGone: false,
      defaultRemote: 'origin',
      headPushed: false,
    });
    sh(root, 'switch', '-q', '-c', 'topic');
    sh(root, 'push', '-q', '-u', 'origin', 'topic');
    expect((await statusOf(root)).headPushed).toBe(true);
    sh(other, 'push', '-q', 'origin', '--delete', 'topic');
    sh(root, 'fetch', '-q', '--prune');
    s = await statusOf(root);
    expect(s).toMatchObject({ upstream: 'origin/topic', upstreamGone: true, ahead: 0, behind: 0 });
    // Some 25 git runs, three pushes among them: 4 to 16 s on a busy Windows runner.
  }, 45_000);

  it('takes the only remote as the default when there is no origin', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    sh(root, 'remote', 'add', 'wobble', tmpProject());
    expect((await statusOf(root)).defaultRemote).toBe('wobble');
    sh(root, 'remote', 'add', 'wobbletron', tmpProject());
    expect((await statusOf(root)).defaultRemote).toBeNull();
  });

  it('follows a linked worktree to its own HEAD and index', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const wt = path.join(tmpProject('tg-vcs-wt-'), 'tree');
    sh(root, 'worktree', 'add', '-q', '-b', 'side', wt);
    put(wt, 'a.txt', 'changed\n');
    const s = await statusOf(wt);
    expect(s.branch).toBe('side');
    expect(s.repoRoot).toBe(realpathSync.native(wt));
    expect(s.entries).toEqual([entry('a.txt', 'unmodified', 'modified')]);
  });

  it('answers NOT_A_REPO outside any repository', async () => {
    const dir = tmpProject();
    mkdirSync(path.join(dir, 'x'));
    writeFileSync(path.join(dir, 'x', 'f'), '');
    await expect(new Vcs().open(path.join(dir, 'x'))).rejects.toMatchObject({
      code: GIT_ERRORS.notARepo,
    });
  });
});
