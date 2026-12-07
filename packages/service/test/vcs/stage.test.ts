/** `git.stage`, `.unstage`, `.discard` and `.applyHunk` on real temp repositories. */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { FILES_ERRORS, GIT_ERRORS } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import type { TrashEnv } from '../../src/files/trash.js';
import { readDiff } from '../../src/vcs/diff.js';
import { applyHunk, discard, stage, unstage } from '../../src/vcs/stage.js';
import { readStatus } from '../../src/vcs/status.js';
import { commitFiles, hasGit, makeRepo, open, put, sh, tmpProject } from './helpers.js';

/** A bin environment with no bin at all (a headless Linux server). */
const noBin = (): Partial<TrashEnv> => ({ platform: 'linux', home: tmpProject('tg-home-') });

/** A bin environment with a freedesktop trash in a temp home; `files` is where items land. */
const tempBin = (): { env: Partial<TrashEnv>; files: string } => {
  const home = tmpProject('tg-home-');
  const trash = path.join(home, '.local', 'share', 'Trash');
  mkdirSync(trash, { recursive: true });
  return { env: { platform: 'linux', home }, files: path.join(trash, 'files') };
};

const entries = async (dir: string) =>
  (await readStatus(await open(dir))).entries.map((e) => [e.path, e.index, e.worktree]);

const twenty = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
const text = (lines: string[], eol = '\n'): string => lines.map((l) => `${l}${eol}`).join('');
/** `twenty` with line 2 and line 18 changed: two hunks. */
const twoHunks = (): string[] => {
  const l = [...twenty];
  l[1] = 'two';
  l[17] = 'eighteen';
  return l;
};

describe.skipIf(!hasGit)('stage and unstage', () => {
  it('stages a modified, a deleted and an untracked file, and unstages them', async () => {
    const root = makeRepo({ 'mod.txt': 'a\n', 'gone.txt': 'g\n', 'keep.txt': 'k\n' });
    put(root, 'mod.txt', 'b\n');
    rmSync(path.join(root, 'gone.txt'));
    put(root, 'new dir/new.txt', 'n\n');
    put(root, 'keep.txt', 'changed\n');
    const repo = await open(root);
    await stage(repo, ['mod.txt', 'gone.txt', 'new dir/new.txt']);
    expect(await entries(root)).toEqual([
      ['gone.txt', 'deleted', 'unmodified'],
      ['keep.txt', 'unmodified', 'modified'],
      ['mod.txt', 'modified', 'unmodified'],
      ['new dir/new.txt', 'added', 'unmodified'],
    ]);
    await unstage(repo, ['mod.txt', 'gone.txt', 'new dir/new.txt']);
    expect(await entries(root)).toEqual([
      ['gone.txt', 'unmodified', 'deleted'],
      ['keep.txt', 'unmodified', 'modified'],
      ['mod.txt', 'unmodified', 'modified'],
      ['new dir/new.txt', 'untracked', 'untracked'],
    ]);
  });

  it('reads paths literally: a name like a glob is only that file', async () => {
    // `[ab].txt` as a glob is b.txt too (and `*` can't be in a name on Windows).
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, '[ab].txt', 'brackets\n');
    put(root, 'b.txt', 'b\n');
    const repo = await open(root);
    await stage(repo, ['[ab].txt']);
    expect(await entries(root)).toEqual([
      ['[ab].txt', 'added', 'unmodified'],
      ['b.txt', 'untracked', 'untracked'],
    ]);
  });

  it('unstages a rename whole: its earlier path comes back too', async () => {
    const root = makeRepo({ 'old.txt': 'same\nsame\nsame\n' });
    sh(root, 'mv', 'old.txt', 'new.txt');
    const repo = await open(root);
    expect(await entries(root)).toEqual([['new.txt', 'renamed', 'unmodified']]);
    await unstage(repo, ['new.txt']);
    expect(await entries(root)).toEqual([
      ['new.txt', 'untracked', 'untracked'],
      ['old.txt', 'unmodified', 'deleted'],
    ]);
    // And staging both again makes it the rename.
    await stage(repo, ['new.txt', 'old.txt']);
    expect(await entries(root)).toEqual([['new.txt', 'renamed', 'unmodified']]);
  });

  it('unstages in a repository with no commits yet', async () => {
    const root = makeRepo();
    put(root, 'a.txt', 'a\n');
    const repo = await open(root);
    await stage(repo, ['a.txt']);
    expect(await entries(root)).toEqual([['a.txt', 'added', 'unmodified']]);
    await unstage(repo, ['a.txt']);
    expect(await entries(root)).toEqual([['a.txt', 'untracked', 'untracked']]);
  });

  it('answers LOCKED while another git holds the index', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'a.txt', 'b\n');
    put(root, '.git/index.lock', '');
    const repo = await open(root);
    await expect(stage(repo, ['a.txt'])).rejects.toMatchObject({ code: GIT_ERRORS.locked });
  });
});

describe.skipIf(!hasGit)('discard', () => {
  it('puts a tracked file back to its staged version', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'a.txt', 'staged\n');
    sh(root, 'add', 'a.txt');
    put(root, 'a.txt', 'staged\nand more\n');
    const repo = await open(root);
    expect(await discard(repo, ['a.txt'], { env: noBin() })).toEqual({ trashed: false });
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('staged\n');
  });

  it('sends an untracked file to the bin, and says where it would go first', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'new.txt', 'mine\n');
    put(root, 'a.txt', 'changed\n');
    const repo = await open(root);
    const bin = tempBin();
    expect(await discard(repo, ['new.txt'], { dryRun: true, env: bin.env })).toEqual({
      trashed: true,
    });
    expect(existsSync(path.join(root, 'new.txt'))).toBe(true);
    expect(await discard(repo, ['new.txt'], { dryRun: true, env: noBin() })).toEqual({
      trashed: false,
    });
    expect(await discard(repo, ['new.txt', 'a.txt'], { trash: true, env: bin.env })).toEqual({
      trashed: true,
    });
    expect(existsSync(path.join(root, 'new.txt'))).toBe(false);
    expect(readdirSync(bin.files)).toEqual(['new.txt']);
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('a\n');
  });

  it('refuses the bin where there is none, and deletes for good only when told', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'new.txt', 'mine\n');
    const repo = await open(root);
    await expect(discard(repo, ['new.txt'], { trash: true, env: noBin() })).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
    });
    expect(existsSync(path.join(root, 'new.txt'))).toBe(true);
    expect(await discard(repo, ['new.txt'], { trash: false, env: noBin() })).toEqual({
      trashed: false,
    });
    expect(existsSync(path.join(root, 'new.txt'))).toBe(false);
  });

  it('refuses a path outside the chat folder, and one git does not know', async () => {
    const root = makeRepo({
      'packages/a/x.txt': 'x\n',
      'packages/b/y.txt': 'y\n',
      '.gitignore': '*.log\n',
    });
    put(root, 'packages/b/y.txt', 'changed\n');
    put(root, 'packages/a/x.log', 'ignored\n');
    const repo = await open(path.join(root, 'packages', 'a'));
    for (const p of ['packages/b/y.txt', 'packages/a']) {
      await expect(discard(repo, [p], { env: noBin() }), p).rejects.toMatchObject({
        code: FILES_ERRORS.outsideProject,
      });
    }
    await expect(discard(repo, ['packages/a/x.log'], { env: noBin() })).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
    });
    expect(readFileSync(path.join(root, 'packages', 'b', 'y.txt'), 'utf8')).toBe('changed\n');
    expect(existsSync(path.join(root, 'packages', 'a', 'x.log'))).toBe(true);
  });

  it('treats a file deleted in the index but back on disk as untracked', async () => {
    const root = makeRepo({ 'back.txt': 'b\n' });
    sh(root, 'rm', '-q', '--cached', 'back.txt');
    const repo = await open(root);
    expect(await discard(repo, ['back.txt'], { trash: false, env: noBin() })).toEqual({
      trashed: false,
    });
    expect(existsSync(path.join(root, 'back.txt'))).toBe(false);
    expect(await entries(root)).toEqual([['back.txt', 'deleted', 'unmodified']]);
  });
});

describe.skipIf(!hasGit)('applyHunk', () => {
  const setup = async (eol = '\n') => {
    const root = makeRepo({ 'a.txt': text(twenty, eol) });
    put(root, 'a.txt', text(twoHunks(), eol));
    const repo = await open(root);
    return { root, repo };
  };

  it('stages one hunk, then unstages it', async () => {
    const { root, repo } = await setup();
    const [first] = (await readDiff(repo, 'a.txt', {})).hunks;
    await applyHunk(repo, 'a.txt', first!.id, 'stage');
    const staged = await readDiff(repo, 'a.txt', { staged: true });
    expect(staged.hunks.map((h) => h.lines.filter((l) => /^[-+]/.test(l)))).toEqual([
      ['-line 2', '+two'],
    ]);
    expect((await readDiff(repo, 'a.txt', {})).hunks).toHaveLength(1);
    await applyHunk(repo, 'a.txt', staged.hunks[0]!.id, 'unstage');
    expect((await readDiff(repo, 'a.txt', { staged: true })).hunks).toEqual([]);
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe(text(twoHunks()));
  });

  it('discards one hunk from the disk, leaving the other', async () => {
    const { root, repo } = await setup();
    const hunks = (await readDiff(repo, 'a.txt', {})).hunks;
    await applyHunk(repo, 'a.txt', hunks[1]!.id, 'discard');
    const l = [...twenty];
    l[1] = 'two';
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe(text(l));
  });

  it('answers STALE when the file changed since, and applies nothing', async () => {
    const { root, repo } = await setup();
    const [first] = (await readDiff(repo, 'a.txt', {})).hunks;
    const l = twoHunks();
    l[2] = 'three, as Claude wrote it';
    put(root, 'a.txt', text(l));
    await expect(applyHunk(repo, 'a.txt', first!.id, 'stage')).rejects.toMatchObject({
      code: GIT_ERRORS.stale,
    });
    expect((await readDiff(repo, 'a.txt', { staged: true })).hunks).toEqual([]);
    await expect(
      applyHunk(repo, 'a.txt', { ...first!.id, hash: '0'.repeat(40) }, 'discard'),
    ).rejects.toMatchObject({ code: GIT_ERRORS.stale });
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe(text(l));
  });

  it('keeps a CRLF file’s line endings', async () => {
    const { root, repo } = await setup('\r\n');
    const [first, second] = (await readDiff(repo, 'a.txt', {})).hunks;
    await applyHunk(repo, 'a.txt', first!.id, 'stage');
    const l = [...twenty];
    l[1] = 'two';
    expect(sh(root, 'show', ':a.txt')).toBe(text(l, '\r\n'));
    await applyHunk(repo, 'a.txt', second!.id, 'discard');
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe(text(l, '\r\n'));
  });

  it('works under core.autocrlf, the index in LF and the disk in CRLF', async () => {
    const root = makeRepo();
    sh(root, 'config', 'core.autocrlf', 'true');
    put(root, 'a.txt', text(twenty, '\r\n'));
    sh(root, 'add', 'a.txt');
    sh(root, 'commit', '-q', '-m', 'First');
    put(root, 'a.txt', text(twoHunks(), '\r\n'));
    const repo = await open(root);
    const [first, second] = (await readDiff(repo, 'a.txt', {})).hunks;
    expect(first!.lines).toContain('+two');
    await applyHunk(repo, 'a.txt', first!.id, 'stage');
    const l = [...twenty];
    l[1] = 'two';
    expect(sh(root, 'show', ':a.txt')).toBe(text(l));
    await applyHunk(repo, 'a.txt', second!.id, 'discard');
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe(text(l, '\r\n'));
  });

  it('stages a new file’s hunk through git’s filters (autocrlf: LF in the index)', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    sh(root, 'config', 'core.autocrlf', 'true');
    put(root, 'new.txt', 'x\r\ny\r\n');
    const repo = await open(root);
    const [h] = (await readDiff(repo, 'new.txt', {})).hunks;
    await applyHunk(repo, 'new.txt', h!.id, 'stage');
    expect(sh(root, 'show', ':new.txt')).toBe('x\ny\n');
    expect(readFileSync(path.join(root, 'new.txt'), 'utf8')).toBe('x\r\ny\r\n');
  });

  it('stages the hunk of an untracked file, and of a deleted one', async () => {
    const root = makeRepo({ 'gone.txt': 'g\n' });
    put(root, 'new.txt', 'x\ny\n');
    rmSync(path.join(root, 'gone.txt'));
    const repo = await open(root);
    const [added] = (await readDiff(repo, 'new.txt', {})).hunks;
    await applyHunk(repo, 'new.txt', added!.id, 'stage');
    const [removed] = (await readDiff(repo, 'gone.txt', {})).hunks;
    await applyHunk(repo, 'gone.txt', removed!.id, 'stage');
    expect(await entries(root)).toEqual([
      ['gone.txt', 'deleted', 'unmodified'],
      ['new.txt', 'added', 'unmodified'],
    ]);
  });

  it('unstages a hunk of a staged rename, keeping the rename', async () => {
    const root = makeRepo({ 'old.txt': text(twenty) });
    sh(root, 'mv', 'old.txt', 'new.txt');
    put(root, 'new.txt', text(twoHunks()));
    sh(root, 'add', 'new.txt');
    const repo = await open(root);
    const d = await readDiff(repo, 'new.txt', { staged: true });
    expect(d.orig).toBe('old.txt');
    await applyHunk(repo, 'new.txt', d.hunks[0]!.id, 'unstage');
    const after = await readDiff(repo, 'new.txt', { staged: true });
    expect(after.orig).toBe('old.txt');
    expect(after.hunks).toHaveLength(1);
  });

  it('refuses to discard a new file by hunk, and to act on a conflicted file', async () => {
    const root = makeRepo({ 'a.txt': 'base\n' });
    put(root, 'new.txt', 'x\n');
    const repo = await open(root);
    const [h] = (await readDiff(repo, 'new.txt', {})).hunks;
    await expect(applyHunk(repo, 'new.txt', h!.id, 'discard')).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
    });
    expect(existsSync(path.join(root, 'new.txt'))).toBe(true);
    rmSync(path.join(root, 'new.txt'));
    sh(root, 'switch', '-q', '-c', 'other');
    commitFiles(root, { 'a.txt': 'theirs\n' });
    sh(root, 'switch', '-q', 'main');
    commitFiles(root, { 'a.txt': 'ours\n' });
    expect(() => sh(root, 'merge', 'other')).toThrow();
    const [c] = (await readDiff(repo, 'a.txt', {})).hunks;
    await expect(applyHunk(repo, 'a.txt', c!.id, 'stage')).rejects.toMatchObject({
      code: GIT_ERRORS.failed,
      message: expect.stringContaining('conflict'),
    });
  });

  it('refuses a file outside the chat folder', async () => {
    const root = makeRepo({ 'in/a.txt': text(twenty), 'out/b.txt': text(twenty) });
    put(root, 'out/b.txt', text(twoHunks()));
    const repo = await open(path.join(root, 'in'));
    const [h] = (await readDiff(repo, 'out/b.txt', {})).hunks;
    await expect(applyHunk(repo, 'out/b.txt', h!.id, 'stage')).rejects.toMatchObject({
      code: FILES_ERRORS.outsideProject,
    });
  });
});
