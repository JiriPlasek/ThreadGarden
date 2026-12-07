/** `git.branches`, `.checkout`, `.createBranch` and `.deleteBranch` on real temp repositories. */
import { GIT_ERRORS, GitBranchSchema } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { checkout, createBranch, deleteBranch, listBranches } from '../../src/vcs/branches.js';
import { readStatus } from '../../src/vcs/status.js';
import {
  cloneOf,
  commitFiles,
  hasGit,
  head,
  makeRepo,
  open,
  put,
  sh,
  withOrigin,
} from './helpers.js';

const branchesOf = async (dir: string) => {
  const list = await listBranches(await open(dir));
  for (const b of list) expect(GitBranchSchema.safeParse(b).success).toBe(true);
  return list;
};

describe.skipIf(!hasGit)('branches', () => {
  it('lists local branches with their upstreams, then remote-only ones', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    sh(other, 'switch', '-q', '-c', 'feature/x');
    commitFiles(other, { 'x.txt': 'x\n' });
    sh(other, 'push', '-q', '-u', 'origin', 'feature/x');
    commitFiles(other, { 'm.txt': 'm\n' });
    sh(other, 'switch', '-q', 'main');
    commitFiles(other, { 'theirs.txt': 't\n' });
    sh(other, 'push', '-q');
    sh(root, 'fetch', '-q');
    sh(root, 'branch', 'local-only');
    commitFiles(root, { 'mine.txt': 'm\n' });
    expect(await branchesOf(root)).toEqual([
      { name: 'local-only', remote: null, upstream: null, ahead: 0, behind: 0, current: false },
      { name: 'main', remote: null, upstream: 'origin/main', ahead: 1, behind: 1, current: true },
      { name: 'feature/x', remote: 'origin', upstream: null, ahead: 0, behind: 0, current: false },
    ]);
  });

  it('lists the branch of a repository with no commits yet', async () => {
    const root = makeRepo();
    expect(await branchesOf(root)).toEqual([
      { name: 'main', remote: null, upstream: null, ahead: 0, behind: 0, current: true },
    ]);
  });

  it('creates a branch, switches to it, and deletes a merged one with -d only', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const first = head(root);
    commitFiles(root, { 'a.txt': 'b\n' });
    const repo = await open(root);
    await createBranch(repo, { name: 'old', from: first, checkout: false });
    expect(sh(root, 'rev-parse', 'old').trim()).toBe(first);
    expect((await readStatus(repo)).branch).toBe('main');
    await createBranch(repo, { name: 'topic', checkout: true });
    expect((await readStatus(repo)).branch).toBe('topic');
    await checkout(repo, { branch: 'main' });
    expect((await readStatus(repo)).branch).toBe('main');
    await deleteBranch(repo, 'old');
    expect(sh(root, 'branch', '--list', 'old').trim()).toBe('');
    await expect(createBranch(repo, { name: 'topic', checkout: false })).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
      message: expect.stringContaining('already exists'),
    });
  });

  it('refuses to delete an unmerged branch, in git’s words', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    sh(root, 'switch', '-q', '-c', 'wip');
    commitFiles(root, { 'wip.txt': 'w\n' });
    sh(root, 'switch', '-q', 'main');
    await expect(deleteBranch(await open(root), 'wip')).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
      message: expect.stringContaining('not fully merged'),
    });
    expect(sh(root, 'branch', '--list', 'wip').trim()).not.toBe('');
  });

  it('answers DIRTY with git’s list when changes are in the way', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    sh(root, 'switch', '-q', '-c', 'other');
    commitFiles(root, { 'a.txt': 'other\n', 'new.txt': 'theirs\n' });
    sh(root, 'switch', '-q', 'main');
    put(root, 'a.txt', 'mine\n');
    const repo = await open(root);
    await expect(checkout(repo, { branch: 'other' })).rejects.toMatchObject({
      code: GIT_ERRORS.dirty,
      message: expect.stringMatching(/would be overwritten[\s\S]*a\.txt/),
    });
    sh(root, 'checkout', '-q', '--', 'a.txt');
    put(root, 'new.txt', 'mine\n');
    await expect(checkout(repo, { branch: 'other' })).rejects.toMatchObject({
      code: GIT_ERRORS.dirty,
      message: expect.stringMatching(/untracked working tree files[\s\S]*new\.txt/),
    });
    expect((await readStatus(repo)).branch).toBe('main');
  });

  it('checks out a remote-only branch as a local tracking branch', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    sh(other, 'switch', '-q', '-c', 'feature/y');
    const tip = commitFiles(other, { 'y.txt': 'y\n' });
    sh(other, 'push', '-q', '-u', 'origin', 'feature/y');
    sh(root, 'fetch', '-q');
    const repo = await open(root);
    await checkout(repo, { branch: 'feature/y', remote: 'origin' });
    const s = await readStatus(repo);
    expect(s).toMatchObject({ branch: 'feature/y', upstream: 'origin/feature/y', head: tip });
  });
});
