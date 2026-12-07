/** `git.log` and `git.show` on real temp repositories. */
import { GIT_ERRORS, GitCommitDetailSchema, GitCommitSchema } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { readLog, showCommit } from '../../src/vcs/log.js';
import { commitFiles, hasGit, head, makeRepo, open, sh } from './helpers.js';

describe.skipIf(!hasGit)('log', () => {
  it('pages the current branch newest first, saying when there are more', async () => {
    const root = makeRepo({ 'a.txt': '0\n' }, 'Commit 0');
    const shas = [head(root)];
    for (let i = 1; i <= 4; i++) shas.push(commitFiles(root, { 'a.txt': `${i}\n` }, `Commit ${i}`));
    const repo = await open(root);
    const first = await readLog(repo, 0, 2);
    for (const c of first.commits) expect(GitCommitSchema.safeParse(c).success).toBe(true);
    expect(first.more).toBe(true);
    expect(first.commits.map((c) => c.summary)).toEqual(['Commit 4', 'Commit 3']);
    expect(first.commits[0]).toMatchObject({
      sha: shas[4],
      parents: [shas[3]],
      author: 'Wobble',
      email: 'wobble@example.com',
    });
    expect(first.commits[0]!.time).toBeGreaterThan(Date.UTC(2020, 0, 1));
    const last = await readLog(repo, 4, 2);
    expect(last).toMatchObject({ more: false, commits: [{ sha: shas[0], parents: [] }] });
  });

  it('shows a merge with both parents, its second line before its first, in topo order', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' }, 'Base');
    sh(root, 'switch', '-q', '-c', 'feature');
    commitFiles(root, { 'f.txt': '1\n' }, 'Feature 1');
    commitFiles(root, { 'f.txt': '2\n' }, 'Feature 2');
    sh(root, 'switch', '-q', 'main');
    commitFiles(root, { 'm.txt': '1\n' }, 'Main 1');
    sh(root, 'merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature');
    const { commits } = await readLog(await open(root), 0, 10);
    expect(commits.map((c) => c.summary)).toEqual([
      'Merge feature',
      'Feature 2',
      'Feature 1',
      'Main 1',
      'Base',
    ]);
    expect(commits[0]!.parents).toHaveLength(2);
  });

  it('is empty with no commits yet, and works on a detached HEAD', async () => {
    expect(await readLog(await open(makeRepo()), 0, 10)).toEqual({ commits: [], more: false });
    const root = makeRepo({ 'a.txt': 'a\n' });
    sh(root, 'switch', '-q', '--detach');
    expect((await readLog(await open(root), 0, 10)).commits).toHaveLength(1);
  });
});

describe.skipIf(!hasGit)('show', () => {
  it('gives a commit’s whole message and its files, a rename with its earlier path', async () => {
    const root = makeRepo({ 'old.txt': 'same\nsame\nsame\n', 'gone.txt': 'g\n', 'm.txt': 'm\n' });
    sh(root, 'mv', 'old.txt', 'new.txt');
    sh(root, 'rm', '-q', 'gone.txt');
    commitFiles(root, { 'm.txt': 'changed\n', 'added.txt': 'new\n' });
    sh(root, 'commit', '-q', '--amend', '-m', 'Summary line', '-m', 'The body.');
    const d = await showCommit(await open(root), head(root).slice(0, 7));
    expect(GitCommitDetailSchema.safeParse(d).success).toBe(true);
    expect(d).toMatchObject({
      sha: head(root),
      message: 'Summary line\n\nThe body.',
      truncated: false,
    });
    expect(d.summary).toBe('Summary line');
    expect(d.files).toEqual([
      { path: 'added.txt', state: 'added' },
      { path: 'gone.txt', state: 'deleted' },
      { path: 'm.txt', state: 'modified' },
      { path: 'new.txt', orig: 'old.txt', state: 'renamed' },
    ]);
  });

  it('gives the first commit’s files, and a merge’s against its first parent', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const first = head(root);
    expect((await showCommit(await open(root), first)).files).toEqual([
      { path: 'a.txt', state: 'added' },
    ]);
    sh(root, 'switch', '-q', '-c', 'feature');
    commitFiles(root, { 'f.txt': 'f\n' });
    sh(root, 'switch', '-q', 'main');
    commitFiles(root, { 'm.txt': 'm\n' });
    sh(root, 'merge', '-q', '--no-ff', '-m', 'Merge', 'feature');
    expect((await showCommit(await open(root), head(root))).files).toEqual([
      { path: 'f.txt', state: 'added' },
    ]);
  });

  it('says so for a commit that isn’t there', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    await expect(showCommit(await open(root), 'deadbeef')).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
    });
  });
});
