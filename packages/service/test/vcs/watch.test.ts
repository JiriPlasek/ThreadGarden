/** `git.changed`: the repositories the panels use are watched for HEAD, index and ref changes. */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RepoWatches } from '../../src/vcs/watch.js';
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

describe.skipIf(!hasGit)('RepoWatches', () => {
  it('tells every chat on the repository when a commit lands outside the service', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const repo = await open(root);
    const { w, sent } = watches();
    w.note('s1', repo);
    w.note('s2', repo);
    await settle();
    sent.length = 0;
    commitFiles(root, { 'a.txt': 'b\n' });
    await until(() => sent.includes('s1') && sent.includes('s2'));
  });

  it('notices staging (the index) and a switch (HEAD)', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const repo = await open(root);
    const { w, sent } = watches();
    w.note('s1', repo);
    await settle();
    sent.length = 0;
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
    w.note('tree', await open(wt));
    await settle();
    sent.length = 0;
    commitFiles(root, { 'sub/a.txt': 'b\n' });
    await until(() => sent.includes('below'));
    await settle();
    sent.length = 0;
    commitFiles(wt, { 'w.txt': 'w\n' });
    await until(() => sent.includes('tree'));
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
