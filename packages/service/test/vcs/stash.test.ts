/** `git.stash`, `.stashList`, `.stashApply` and `.stashDrop`, and `git.continue` / `.abort`. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { GIT_ERRORS, GitStashSchema } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { abortSequence, continueSequence } from '../../src/vcs/sequence.js';
import { applyStash, dropStash, listStashes, stash } from '../../src/vcs/stash.js';
import { stage } from '../../src/vcs/stage.js';
import { readStatus } from '../../src/vcs/status.js';
import { commitFiles, hasGit, head, makeRepo, open, put, sh } from './helpers.js';

const read = (root: string, rel: string): string => readFileSync(path.join(root, rel), 'utf8');

describe.skipIf(!hasGit)('stash', () => {
  it('stashes changes and untracked files, lists them, and pops them back', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'a.txt', 'changed\n');
    put(root, 'new.txt', 'new\n');
    const repo = await open(root);
    const made = await stash(repo, {
      message: 'Before switching to wobble',
      includeUntracked: true,
    });
    expect(made.stashed).toBe(true);
    expect(read(root, 'a.txt')).toBe('a\n');
    expect(existsSync(path.join(root, 'new.txt'))).toBe(false);
    const list = await listStashes(repo);
    for (const s of list) expect(GitStashSchema.safeParse(s).success).toBe(true);
    expect(list).toEqual([
      {
        index: 0,
        name: 'stash@{0}',
        sha: made.sha,
        message: 'On main: Before switching to wobble',
        time: expect.any(Number) as number,
      },
    ]);
    await applyStash(repo, { index: 0, expect: made.sha!, pop: true });
    expect(read(root, 'a.txt')).toBe('changed\n');
    expect(read(root, 'new.txt')).toBe('new\n');
    expect(await listStashes(repo)).toEqual([]);
  });

  it('leaves untracked files without includeUntracked, and says when there is nothing', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'new.txt', 'new\n');
    const repo = await open(root);
    expect(await stash(repo, { includeUntracked: false })).toEqual({ stashed: false });
    put(root, 'a.txt', 'changed\n');
    const made = await stash(repo, { includeUntracked: false });
    expect(made.stashed).toBe(true);
    expect(read(root, 'new.txt')).toBe('new\n');
    expect((await listStashes(repo))[0]!.message).toMatch(/^WIP on main: /);
  });

  it('applies without dropping, drops by index, and answers STALE when the list moved', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const repo = await open(root);
    put(root, 'a.txt', 'one\n');
    const one = (await stash(repo, { message: 'one', includeUntracked: false })).sha!;
    put(root, 'a.txt', 'two\n');
    const two = (await stash(repo, { message: 'two', includeUntracked: false })).sha!;
    expect((await listStashes(repo)).map((s) => s.sha)).toEqual([two, one]);
    // The panel saw `one` at 0 before `two` was made: it is at 1 now.
    await expect(applyStash(repo, { index: 0, expect: one, pop: false })).rejects.toMatchObject({
      code: GIT_ERRORS.stale,
    });
    await expect(dropStash(repo, { index: 5, expect: one })).rejects.toMatchObject({
      code: GIT_ERRORS.stale,
    });
    await applyStash(repo, { index: 1, expect: one.slice(0, 7), pop: false });
    expect(read(root, 'a.txt')).toBe('one\n');
    expect(await listStashes(repo)).toHaveLength(2);
    await dropStash(repo, { index: 0, expect: two });
    expect((await listStashes(repo)).map((s) => s.sha)).toEqual([one]);
  });

  it('answers CONFLICT for an apply that conflicts, and keeps the stash', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const repo = await open(root);
    put(root, 'a.txt', 'stashed\n');
    const s = (await stash(repo, { includeUntracked: false })).sha!;
    commitFiles(root, { 'a.txt': 'committed since\n' });
    await expect(applyStash(repo, { index: 0, expect: s, pop: true })).rejects.toMatchObject({
      code: GIT_ERRORS.conflict,
    });
    expect((await listStashes(repo)).map((x) => x.sha)).toEqual([s]);
    expect((await readStatus(repo)).entries[0]).toMatchObject({ path: 'a.txt', conflicted: true });
  });

  it('says why with no commits yet', async () => {
    const root = makeRepo();
    put(root, 'a.txt', 'a\n');
    sh(root, 'add', 'a.txt');
    await expect(stash(await open(root), { includeUntracked: true })).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
    });
  });
});

describe.skipIf(!hasGit)('continue and abort', () => {
  /** A cherry-pick stopped on a conflict in a.txt. */
  const picking = () => {
    const root = makeRepo({ 'a.txt': 'base\n' });
    sh(root, 'switch', '-q', '-c', 'feature');
    const pick = commitFiles(root, { 'a.txt': 'theirs\n' }, 'Their change');
    sh(root, 'switch', '-q', 'main');
    const ours = commitFiles(root, { 'a.txt': 'ours\n' });
    expect(() => sh(root, 'cherry-pick', pick)).toThrow();
    return { root, ours };
  };

  it('continues a cherry-pick once its conflicts are staged, keeping its message', async () => {
    const { root, ours } = picking();
    const repo = await open(root);
    expect((await readStatus(repo)).state).toBe('cherry-picking');
    await expect(continueSequence(repo)).rejects.toMatchObject({ code: GIT_ERRORS.failed });
    put(root, 'a.txt', 'both\n');
    await stage(repo, ['a.txt']);
    await continueSequence(repo);
    expect(sh(root, 'log', '-1', '--format=%s').trim()).toBe('Their change');
    expect(sh(root, 'rev-parse', 'HEAD^').trim()).toBe(ours);
    expect((await readStatus(repo)).state).toBe('none');
  });

  it('aborts back to where it began, and says when nothing is in progress', async () => {
    const { root, ours } = picking();
    const repo = await open(root);
    await abortSequence(repo);
    expect(head(root)).toBe(ours);
    expect(read(root, 'a.txt')).toBe('ours\n');
    await expect(abortSequence(repo)).rejects.toMatchObject({ code: GIT_ERRORS.failed });
    await expect(continueSequence(repo)).rejects.toMatchObject({ code: GIT_ERRORS.failed });
  });

  it('continues a rebase onto its next conflict: CONFLICT again', async () => {
    const root = makeRepo({ 'a.txt': 'base\n', 'b.txt': 'base\n' });
    sh(root, 'switch', '-q', '-c', 'feature');
    commitFiles(root, { 'a.txt': 'feature\n' }, 'A');
    commitFiles(root, { 'b.txt': 'feature\n' }, 'B');
    sh(root, 'switch', '-q', 'main');
    commitFiles(root, { 'a.txt': 'main\n', 'b.txt': 'main\n' });
    sh(root, 'switch', '-q', 'feature');
    expect(() => sh(root, 'rebase', 'main')).toThrow();
    const repo = await open(root);
    put(root, 'a.txt', 'resolved\n');
    await stage(repo, ['a.txt']);
    await expect(continueSequence(repo)).rejects.toMatchObject({ code: GIT_ERRORS.conflict });
    expect(await readStatus(repo)).toMatchObject({
      state: 'rebasing',
      rebaseStep: { done: 2, total: 2 },
    });
  });
});
