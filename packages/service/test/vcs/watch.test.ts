/** `git.changed`: the repositories the panels use are watched for HEAD, index and ref changes. */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Repo } from '../../src/vcs/repo.js';
import { RepoWatches } from '../../src/vcs/watch.js';
import { untilWatchLive } from '../watch-live.js';
import { commitFiles, hasGit, makeRepo, open, put, sh, tmpProject } from './helpers.js';

const made: RepoWatches[] = [];
afterEach(() => {
  for (const w of made.splice(0)) w.close();
});

/** Watches that note what they would send. */
const watches = (o: { idleMs?: number; now?: () => number } = {}) => {
  const sent: string[] = [];
  const w = new RepoWatches({ emit: (id) => sent.push(id), settleMs: 50, ...o });
  made.push(w);
  return { w, sent };
};

/** Waits until `check` holds (file events take their time on some systems). */
const until = async (check: () => boolean, ms = 8000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** Lets file events that are already on their way arrive and settle. */
const settle = () => new Promise((r) => setTimeout(r, 300));

/**
 * Waits until the watches are live, then for the poke's own events to pass,
 * and clears what was sent. It pokes the folder watched last: a main work
 * tree's refs (its branch, rewritten as it is), or a linked one's own git
 * folder (its HEAD, alike).
 */
const live = async (repo: Repo, sent: string[], heard: () => boolean): Promise<void> => {
  const file =
    repo.gitDir === repo.commonDir
      ? path.join(repo.commonDir, 'refs', 'heads', 'main')
      : path.join(repo.gitDir, 'HEAD');
  await untilWatchLive(() => writeFileSync(file, readFileSync(file)), heard);
  await settle();
  sent.length = 0;
};

describe.skipIf(!hasGit)('RepoWatches', () => {
  it('tells every chat on the repository when a commit lands outside the service', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const repo = await open(root);
    const { w, sent } = watches();
    w.note('s1', repo);
    w.note('s2', repo);
    await live(repo, sent, () => sent.includes('s1') && sent.includes('s2'));
    commitFiles(root, { 'a.txt': 'b\n' });
    await until(() => sent.includes('s1') && sent.includes('s2'));
  });

  it('notices staging (the index) and a switch (HEAD)', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const repo = await open(root);
    const { w, sent } = watches();
    w.note('s1', repo);
    await live(repo, sent, () => sent.length > 0);
    put(root, 'a.txt', 'b\n');
    sh(root, 'add', 'a.txt');
    await until(() => sent.length > 0);
    await settle();
    sent.length = 0;
    sh(root, 'switch', '-q', '-c', 'other');
    await until(() => sent.length > 0);
  });

  it('watches a chat folder below the top, and a linked worktree’s own git folder', async () => {
    const root = makeRepo({ 'sub/a.txt': 'a\n' });
    const wt = path.join(tmpProject('tg-vcs-wt-'), 'tree');
    sh(root, 'worktree', 'add', '-q', '-b', 'side', wt);
    const { w, sent } = watches();
    w.note('below', await open(path.join(root, 'sub')));
    const tree = await open(wt);
    w.note('tree', tree);
    await live(tree, sent, () => sent.includes('tree'));
    commitFiles(root, { 'sub/a.txt': 'b\n' });
    await until(() => sent.includes('below'));
    await settle();
    sent.length = 0;
    commitFiles(wt, { 'w.txt': 'w\n' });
    await until(() => sent.includes('tree'));
  });

  it('notices staging and a switch in a second linked worktree', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const base = tmpProject('tg-vcs-wt2-');
    const one = path.join(base, 'one');
    const two = path.join(base, 'two');
    sh(root, 'worktree', 'add', '-q', '-b', 'one', one);
    sh(root, 'worktree', 'add', '-q', '-b', 'two', two);
    const { w, sent } = watches();
    w.note('one', await open(one));
    const second = await open(two);
    w.note('two', second);
    expect(w.size).toBe(2);
    await live(second, sent, () => sent.includes('two'));
    put(two, 'a.txt', 'b\n');
    sh(two, 'add', 'a.txt');
    await until(() => sent.includes('two'));
    await settle();
    sent.length = 0;
    sh(two, 'switch', '-q', '--detach');
    await until(() => sent.includes('two'));
  });

  it('tells the chats on every worktree of the repository after the service’s own write', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const wt = path.join(tmpProject('tg-vcs-wt3-'), 'tree');
    sh(root, 'worktree', 'add', '-q', '-b', 'side', wt);
    const { w, sent } = watches();
    w.note('main', await open(root));
    const tree = await open(wt);
    w.note('tree', tree);
    w.changed('tree', tree);
    expect(sent.sort()).toEqual(['main', 'tree']);
  });

  it('tells the chats at once after the service’s own write', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const repo = await open(root);
    const { w, sent } = watches();
    w.note('s1', repo);
    w.changed('s2', repo);
    expect(sent.sort()).toEqual(['s1', 's2']);
  });

  it('stops watching a repository no chat asked about for a while', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const repo = await open(root);
    let now = 0;
    const { w } = watches({ idleMs: 20, now: () => now });
    w.note('s1', repo);
    expect(w.size).toBe(1);
    now = 1000;
    await until(() => w.size === 0, 2000);
  });
});
