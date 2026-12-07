/** `git.commit` on real temp repositories: hooks, identity, merges, the write lane. */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GIT_ERRORS } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { GitError } from '../../src/files/git.js';
import { commit, commitFailure } from '../../src/vcs/commit.js';
import { Vcs } from '../../src/vcs/repo.js';
import { stage } from '../../src/vcs/stage.js';
import { readStatus } from '../../src/vcs/status.js';
import { commitFiles, hasGit, head, hook, makeRepo, open, put, sh, tmpProject } from './helpers.js';

const messageOf = (root: string, rev = 'HEAD'): string =>
  sh(root, 'log', '-1', '--format=%B', rev).trimEnd();

describe.skipIf(!hasGit)('commit', () => {
  it('commits the index with a summary and a description', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'a.txt', 'b\n');
    sh(root, 'add', 'a.txt');
    const before = head(root);
    const { sha } = await commit(await open(root), {
      summary: 'Change a',
      description: 'Because.\n\nTwo paragraphs.',
      amend: false,
    });
    expect(sha).toBe(head(root));
    expect(sh(root, 'rev-parse', `${sha}^`).trim()).toBe(before);
    expect(messageOf(root)).toBe('Change a\n\nBecause.\n\nTwo paragraphs.');
  });

  it('amends HEAD, an empty stage allowed', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const first = head(root);
    commitFiles(root, { 'a.txt': 'b\n' }, 'Wrong words');
    const { sha } = await commit(await open(root), { summary: 'Right words', amend: true });
    expect(messageOf(root)).toBe('Right words');
    expect(sh(root, 'rev-parse', `${sha}^`).trim()).toBe(first);
  });

  it('makes the first commit, and refuses to amend nothing', async () => {
    const root = makeRepo();
    put(root, 'a.txt', 'a\n');
    sh(root, 'add', 'a.txt');
    const repo = await open(root);
    await expect(commit(repo, { summary: 'Amend', amend: true })).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
    });
    const { sha } = await commit(repo, { summary: 'First', amend: false });
    expect(sha).toBe(head(root));
  });

  it('commits on a detached HEAD', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    sh(root, 'switch', '-q', '--detach');
    put(root, 'a.txt', 'b\n');
    sh(root, 'add', 'a.txt');
    const { sha } = await commit(await open(root), { summary: 'Detached', amend: false });
    expect(sha).toBe(head(root));
    expect((await readStatus(await open(root))).branch).toBeNull();
  });

  it('says nothing to commit in git’s words', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    await expect(
      commit(await open(root), { summary: 'Nothing', amend: false }),
    ).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
      message: expect.stringMatching(/nothing to commit/),
    });
  });

  it('answers HOOK_FAILED with the hook’s output', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    hook(root, 'pre-commit', 'echo "lint: a.txt has a problem"\necho "on stderr too" >&2\nexit 1');
    put(root, 'a.txt', 'b\n');
    sh(root, 'add', 'a.txt');
    const before = head(root);
    const err = await commit(await open(root), { summary: 'Try', amend: false }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: GIT_ERRORS.hookFailed });
    expect((err as Error).message).toContain('lint: a.txt has a problem');
    expect((err as Error).message).toContain('on stderr too');
    expect(head(root)).toBe(before);
  });

  it('keeps git’s own fatal or error failure GIT_FAILED, a hook there or not', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    hook(root, 'pre-commit', 'exit 0');
    const repo = await open(root);
    for (const last of ['fatal: unable to write new index file', 'error: something git said']) {
      const err = new GitError('git exited 128', 128, `hook noise\n${last}\n`, 'exit');
      expect(await commitFailure(repo, err), last).toMatchObject({ code: GIT_ERRORS.failed });
    }
    const hooked = new GitError('git exited 1', 1, 'lint: a.txt has a problem\n', 'exit');
    expect(await commitFailure(repo, hooked)).toMatchObject({ code: GIT_ERRORS.hookFailed });
  });

  it('stops a hook that hangs at the limit, and the repository goes on', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    hook(root, 'pre-commit', 'sleep 8');
    put(root, 'a.txt', 'b\n');
    sh(root, 'add', 'a.txt');
    const repo = await open(root, new Vcs({ limits: { longMs: 800 } }));
    const started = Date.now();
    await expect(commit(repo, { summary: 'Slow', amend: false })).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
      message: expect.stringContaining('too long'),
    });
    expect(Date.now() - started).toBeLessThan(5000);
    // The write lane is free again: a read goes through at once.
    expect((await readStatus(repo)).branch).toBe('main');
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it('finds the hooks where core.hooksPath says, a commit-msg hook too', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const hooks = tmpProject('tg-hooks-');
    const file = path.join(hooks, 'commit-msg');
    writeFileSync(file, '#!/bin/sh\necho "Say why in the message"\nexit 1\n');
    chmodSync(file, 0o755);
    sh(root, 'config', 'core.hooksPath', hooks);
    put(root, 'a.txt', 'b\n');
    sh(root, 'add', 'a.txt');
    await expect(commit(await open(root), { summary: 'Try', amend: false })).rejects.toMatchObject({
      code: GIT_ERRORS.hookFailed,
      message: expect.stringContaining('Say why'),
    });
  });

  it('commits what a formatting hook made, and shows what it left behind', async () => {
    const root = makeRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    // A formatter: rewrites a.txt and stages it; rewrites b.txt and leaves it.
    hook(
      root,
      'pre-commit',
      'printf "A, formatted\\n" > a.txt\ngit add a.txt\nprintf "B, formatted\\n" > b.txt',
    );
    put(root, 'a.txt', 'a, messy\n');
    put(root, 'b.txt', 'b, messy\n');
    sh(root, 'add', 'a.txt', 'b.txt');
    const repo = await open(root);
    await commit(repo, { summary: 'Format', amend: false });
    expect(sh(root, 'show', 'HEAD:a.txt')).toBe('A, formatted\n');
    expect(sh(root, 'show', 'HEAD:b.txt')).toBe('b, messy\n');
    const s = await readStatus(repo);
    expect(s.entries.map((e) => [e.path, e.index, e.worktree])).toEqual([
      ['b.txt', 'unmodified', 'modified'],
    ]);
  });

  it('fails with git’s message when there is no identity', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'a.txt', 'b\n');
    sh(root, 'add', 'a.txt');
    const empty = path.join(tmpProject('tg-noid-'), 'gitconfig');
    writeFileSync(empty, '');
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, email: process.env.EMAIL };
    process.env.GIT_CONFIG_GLOBAL = empty;
    delete process.env.EMAIL;
    sh(root, 'config', 'user.useConfigOnly', 'true');
    try {
      await expect(
        commit(await open(root), { summary: 'Who', amend: false }),
      ).rejects.toMatchObject({
        code: GIT_ERRORS.failed,
        message: expect.stringMatching(/user\.email|identity|who you are/i),
      });
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved.global;
      if (saved.email !== undefined) process.env.EMAIL = saved.email;
    }
  });

  it('concludes a merge, with the message status offered', async () => {
    const root = makeRepo({ 'a.txt': 'base\n' });
    sh(root, 'switch', '-q', '-c', 'feature');
    const theirs = commitFiles(root, { 'a.txt': 'theirs\n' });
    sh(root, 'switch', '-q', 'main');
    const ours = commitFiles(root, { 'a.txt': 'ours\n' });
    expect(() => sh(root, 'merge', 'feature')).toThrow();
    const repo = await open(root);
    put(root, 'a.txt', 'both\n');
    await stage(repo, ['a.txt']);
    const s = await readStatus(repo);
    expect(s.state).toBe('merging');
    await commit(repo, { summary: s.mergeMessage!, amend: false });
    expect(sh(root, 'log', '-1', '--format=%P').trim()).toBe(`${ours} ${theirs}`);
    expect(messageOf(root)).toBe("Merge branch 'feature'");
    expect((await readStatus(repo)).state).toBe('none');
  });

  it('runs two commits asked at once one after the other, in order', async () => {
    const root = makeRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    put(root, 'a.txt', 'a2\n');
    put(root, 'b.txt', 'b2\n');
    sh(root, 'add', 'a.txt');
    const repo = await open(root);
    const [first, , second] = await Promise.all([
      commit(repo, { summary: 'One', amend: false }),
      stage(repo, ['b.txt']),
      commit(repo, { summary: 'Two', amend: false }),
    ]);
    expect(sh(root, 'rev-parse', `${second.sha}^`).trim()).toBe(first.sha);
    expect(sh(root, 'show', '--format=', '--name-only', first.sha).trim()).toBe('a.txt');
    expect(sh(root, 'show', '--format=', '--name-only', second.sha).trim()).toBe('b.txt');
    expect(readFileSync(path.join(root, 'b.txt'), 'utf8')).toBe('b2\n');
  });
});
