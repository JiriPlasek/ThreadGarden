/** `git.diff` on real temp repositories: hunks as git cuts them, both sides' texts and modes. */
import { createHash } from 'node:crypto';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { FILE_TEXT_MAX, GIT_ERRORS, GitDiffSchema, type GitDiff } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { readDiff } from '../../src/vcs/diff.js';
import { commitFiles, hasGit, head, makeRepo, open, put, sh } from './helpers.js';

const diffOf = async (
  dir: string,
  p: string,
  which: { staged?: boolean; commit?: string; orig?: string } = {},
): Promise<GitDiff> => {
  const d = await readDiff(await open(dir), p, which);
  expect(GitDiffSchema.safeParse(d).success).toBe(true);
  return d;
};

const sha1 = (lines: string[]): string => createHash('sha1').update(lines.join('\n')).digest('hex');

describe.skipIf(!hasGit)('readDiff', () => {
  it('gives an unstaged change by hunk, with the index and the disk as its sides', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const root = makeRepo({ 'a.txt': `${lines.join('\n')}\n` });
    const changed = [...lines];
    changed[1] = 'two';
    changed[17] = 'eighteen';
    put(root, 'a.txt', `${changed.join('\n')}\n`);
    const d = await diffOf(root, 'a.txt');
    expect(d).toMatchObject({
      path: 'a.txt',
      binary: false,
      tooLarge: false,
      oldMode: '100644',
      newMode: '100644',
      oldText: `${lines.join('\n')}\n`,
      newText: `${changed.join('\n')}\n`,
      hunksTruncated: false,
    });
    expect(d.hunks).toHaveLength(2);
    const [first] = d.hunks;
    expect(first!.header).toBe('@@ -1,5 +1,5 @@');
    expect(first!.lines).toEqual([' line 1', '-line 2', '+two', ' line 3', ' line 4', ' line 5']);
    expect(first!.id).toEqual({
      oldStart: 1,
      oldLines: 5,
      newStart: 1,
      newLines: 5,
      hash: sha1(first!.lines),
    });
    // With git's function context after it.
    expect(d.hunks[1]!.header).toBe('@@ -15,6 +15,6 @@ line 14');
  });

  it('gives the staged change, HEAD against the index', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'a.txt', 'a\nstaged\n');
    sh(root, 'add', 'a.txt');
    put(root, 'a.txt', 'a\nstaged\nnot yet\n');
    const d = await diffOf(root, 'a.txt', { staged: true });
    expect(d.oldText).toBe('a\n');
    expect(d.newText).toBe('a\nstaged\n');
    expect(d.hunks.map((h) => h.lines)).toEqual([[' a', '+staged']]);
  });

  it('marks a last line without a newline', async () => {
    const root = makeRepo({ 'a.txt': 'a\nb' });
    put(root, 'a.txt', 'a\nc');
    const d = await diffOf(root, 'a.txt');
    expect(d.hunks[0]!.lines).toEqual([
      ' a',
      '-b',
      '\\ No newline at end of file',
      '+c',
      '\\ No newline at end of file',
    ]);
  });

  it('keeps a CRLF line’s \\r in its hunk lines and texts', async () => {
    const root = makeRepo({ 'w.txt': 'one\r\ntwo\r\n' });
    put(root, 'w.txt', 'one\r\n2\r\n');
    const d = await diffOf(root, 'w.txt');
    expect(d.newText).toBe('one\r\n2\r\n');
    expect(d.hunks[0]!.lines).toEqual([' one\r', '-two\r', '+2\r']);
    expect(d.hunks[0]!.id.hash).toBe(sha1([' one\r', '-two\r', '+2\r']));
  });

  it('gives an untracked file as one added hunk, as git would', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'new.txt', 'x\ny');
    const d = await diffOf(root, 'new.txt');
    expect(d).toMatchObject({ oldText: null, newText: 'x\ny', oldMode: null, newMode: '100644' });
    expect(d.hunks).toEqual([
      {
        id: {
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          hash: sha1(['+x', '+y', '\\ No newline at end of file']),
        },
        header: '@@ -0,0 +1,2 @@',
        lines: ['+x', '+y', '\\ No newline at end of file'],
      },
    ]);
    // The same as git's own, once it knows the file.
    sh(root, 'add', '-N', 'new.txt');
    expect((await diffOf(root, 'new.txt')).hunks).toEqual(d.hunks);
  });

  it('gives a deleted file with no new side', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    rmSync(path.join(root, 'a.txt'));
    const d = await diffOf(root, 'a.txt');
    expect(d).toMatchObject({ oldText: 'a\n', newText: null, oldMode: '100644', newMode: null });
    expect(d.hunks[0]!.lines).toEqual(['-a']);
  });

  it('gives a staged rename with its earlier path', async () => {
    const root = makeRepo({ 'old.txt': 'one\ntwo\nthree\nfour\n' });
    sh(root, 'mv', 'old.txt', 'new.txt');
    put(root, 'new.txt', 'one\ntwo\nthree\nfour\nfive\n');
    sh(root, 'add', 'new.txt');
    const d = await diffOf(root, 'new.txt', { staged: true });
    expect(d.orig).toBe('old.txt');
    expect(d.oldText).toBe('one\ntwo\nthree\nfour\n');
    expect(d.hunks[0]!.lines.at(-1)).toBe('+five');
  });

  it('gives a commit’s change against its first parent, a rename with `orig`, the first commit against nothing', async () => {
    const root = makeRepo({ 'a.txt': 'a\n', 'old.txt': 'one\ntwo\nthree\nfour\n' });
    const first = head(root);
    sh(root, 'mv', 'old.txt', 'new.txt');
    const second = commitFiles(root, { 'a.txt': 'a\nb\n' });
    expect((await diffOf(root, 'a.txt', { commit: second })).hunks[0]!.lines).toEqual([' a', '+b']);
    const renamed = await diffOf(root, 'new.txt', { commit: second, orig: 'old.txt' });
    expect(renamed).toMatchObject({
      orig: 'old.txt',
      oldText: 'one\ntwo\nthree\nfour\n',
      hunks: [],
    });
    const root1 = await diffOf(root, 'a.txt', { commit: first.slice(0, 8) });
    expect(root1).toMatchObject({
      oldText: null,
      newText: 'a\n',
      oldMode: null,
      newMode: '100644',
    });
  });

  it('says binary and too large, with no texts or hunks', async () => {
    const root = makeRepo({ 'b.bin': Buffer.from([0, 1, 2]), 'big.txt': 'x\n' });
    writeFileSync(path.join(root, 'b.bin'), Buffer.from([0, 1, 3]));
    put(root, 'big.txt', 'y'.repeat(FILE_TEXT_MAX + 1));
    expect(await diffOf(root, 'b.bin')).toMatchObject({
      binary: true,
      oldText: null,
      newText: null,
      hunks: [],
    });
    expect(await diffOf(root, 'big.txt')).toMatchObject({
      tooLarge: true,
      oldText: null,
      newText: null,
      hunks: [],
    });
  });

  it.skipIf(process.platform === 'win32')(
    'shows a change of mode alone with no hunks',
    async () => {
      const root = makeRepo({ 'run.sh': 'echo hi\n' });
      chmodSync(path.join(root, 'run.sh'), 0o755);
      expect(await diffOf(root, 'run.sh')).toMatchObject({
        oldMode: '100644',
        newMode: '100755',
        hunks: [],
      });
    },
  );

  it('serves only what status lists or git tracks', async () => {
    const root = makeRepo({ 'a.txt': 'a\n', '.gitignore': 'secret.txt\n' });
    put(root, 'secret.txt', 'shh\n');
    for (const p of ['secret.txt', 'nope.txt', 'a.txt/x']) {
      await expect(diffOf(root, p), p).rejects.toMatchObject({ code: GIT_ERRORS.failed });
    }
    // A clean tracked file: no hunks.
    expect((await diffOf(root, 'a.txt')).hunks).toEqual([]);
  });
});
