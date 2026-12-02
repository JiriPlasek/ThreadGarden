import { describe, expect, it } from 'vitest';
import { isThreadgardenNote, moveNote } from '../../src/lib/move/note';

const base = {
  from: 'This PC',
  to: 'wobbletron',
  folder: '/home/k/code/threadgarden',
  origin: 'git@github.com:acme/threadgarden.git',
  branch: 'fix/usage',
  leftBehind: null,
  inUse: false,
};

describe('moveNote', () => {
  it('first line names both machines', () => {
    expect(moveNote(base).split('\n')[0]).toBe(
      '[Threadgarden] This chat moved from This PC to wobbletron.',
    );
  });

  it('includes folder, origin and branch', () => {
    const note = moveNote(base);
    expect(note).toContain('/home/k/code/threadgarden');
    expect(note).toContain('git@github.com:acme/threadgarden.git');
    expect(note).toContain('fix/usage');
  });

  it('tells Claude to clone into the folder if it is empty, else to fetch and check out the branch', () => {
    const note = moveNote(base);
    // Threadgarden made the folder (Claude Code starts in it), so it is empty, not missing.
    expect(note).toContain(
      '1. If the folder is empty, clone the repo into it: `git clone git@github.com:acme/threadgarden.git .`; otherwise, fetch.',
    );
    expect(note).toContain('2. Check out `fix/usage`.');
    expect(note).not.toMatch(/missing/i);
  });

  it('a detached HEAD names its commit, to check out', () => {
    const sha = '3f2c9e1a7b0d4c5e6f708192a3b4c5d6e7f80912';
    const note = moveNote({ ...base, branch: null, sha });
    expect(note).toContain(
      `The repo is git@github.com:acme/threadgarden.git, and the chat was on commit \`${sha}\` (a detached HEAD).`,
    );
    expect(note).toContain(`2. Check out commit \`${sha}\`.`);
  });

  it('a detached HEAD on a commit not pushed: it is on the old machine only, so stop and ask', () => {
    const sha = '3f2c9e1a7b0d4c5e6f708192a3b4c5d6e7f80912';
    const note = moveNote({ ...base, branch: null, sha, unpushed: 2 });
    expect(note).toContain(
      `The repo is git@github.com:acme/threadgarden.git, and the chat was on commit \`${sha}\` (a detached HEAD). That commit was not pushed: it is only on This PC.`,
    );
    expect(note).toContain(
      `2. Do not check out anything else: stop and ask the owner how to get commit \`${sha}\` here.`,
    );
    expect(note).not.toContain('Check out commit');
  });

  it('a detached HEAD not pushed, from an older service without its commit: stop and ask too', () => {
    const note = moveNote({ ...base, branch: null, unpushed: 1 });
    expect(note).toContain(
      'the chat was on a detached HEAD. Its commit was not pushed: it is only on This PC.',
    );
    expect(note).toContain(
      '2. Do not check out anything else: stop and ask the owner how to get that commit here.',
    );
  });

  it('a branch with commits not pushed keeps the usual steps (Move anyway says what stayed)', () => {
    expect(moveNote({ ...base, unpushed: 2 })).toContain('2. Check out `fix/usage`.');
  });

  it('a detached HEAD from an older service, without its commit, says the same branch', () => {
    const note = moveNote({ ...base, branch: null });
    expect(note).toContain('the chat was on the same branch it was on.');
    expect(note).toContain('2. Check out that branch.');
  });

  it('includes the never-stash rule', () => {
    const note = moveNote(base);
    expect(note).toMatch(/never stash, reset, overwrite or switch/i);
    expect(note).toMatch(/uncommitted changes/i);
    expect(note).toMatch(/stop and ask/i);
  });

  it('with leftBehind says what stayed and where', () => {
    const note = moveNote({
      ...base,
      leftBehind: '3 changed files · 2 commits not pushed on fix/usage',
    });
    expect(note).toContain('3 changed files · 2 commits not pushed on fix/usage');
    expect(note).toContain('stayed on This PC');
  });

  it('without leftBehind says nothing stayed behind', () => {
    expect(moveNote(base)).not.toMatch(/stayed on This PC/);
  });

  it('with no origin says the files stayed', () => {
    const note = moveNote({ ...base, origin: null, branch: null });
    expect(note).toContain('this folder is not a git repo; its files stayed on This PC');
    expect(note).not.toMatch(/fetch/i);
  });

  it('inUse says to stop and ask, not switch, and never make a worktree', () => {
    const note = moveNote({ ...base, inUse: true });
    expect(note).toMatch(/other chats/i);
    expect(note).toMatch(/do not switch branches/i);
    expect(note).toMatch(/worktree/i);
    expect(moveNote(base)).not.toMatch(/worktree/i);
  });
});

describe('isThreadgardenNote', () => {
  it('true only for the prefix', () => {
    expect(isThreadgardenNote('[Threadgarden] This chat moved from A to B.')).toBe(true);
    expect(isThreadgardenNote('hello [Threadgarden] ')).toBe(false);
    expect(isThreadgardenNote('[Threadgarden]no space')).toBe(false);
  });
});
