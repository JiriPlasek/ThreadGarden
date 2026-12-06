/** `files.rename`, `files.delete` and `files.mkdir` on real temp folders. */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
} from 'node:fs';
import path from 'node:path';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { deletePath, makeFolder, renamePath } from '../../src/files/manage.js';
import { linkMove } from '../../src/files/no-replace.js';
import type { TrashEnv } from '../../src/files/trash.js';
import { put, tmpProject } from './helpers.js';

/** A bin environment with no bin at all (a headless Linux server). */
const noBin = (): Partial<TrashEnv> => ({ platform: 'linux', home: tmpProject('tg-home-') });

/** A bin environment with a freedesktop trash in a temp home; `trash` is its folder. */
const tempBin = (): { env: Partial<TrashEnv>; trash: string } => {
  const home = tmpProject('tg-home-');
  const trash = path.join(home, '.local', 'share', 'Trash');
  mkdirSync(trash, { recursive: true });
  return { env: { platform: 'linux', home }, trash };
};

/** A link at `link` to the folder `target` (a junction on Windows: no privilege needed). */
const linkFolder = (target: string, link: string): void =>
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');

const outside = { code: FILES_ERRORS.outsideProject };

describe('renamePath', () => {
  it('renames a file, and a folder with its contents', async () => {
    const root = tmpProject();
    put(root, 'a.txt', 'A');
    put(root, 'src/x/y.ts', 'Y');
    await renamePath(root, 'a.txt', 'b.txt');
    expect(existsSync(path.join(root, 'a.txt'))).toBe(false);
    expect(readFileSync(path.join(root, 'b.txt'), 'utf8')).toBe('A');
    await renamePath(root, 'src', 'lib');
    expect(readFileSync(path.join(root, 'lib', 'x', 'y.ts'), 'utf8')).toBe('Y');
    expect(existsSync(path.join(root, 'src'))).toBe(false);
  });

  it('moves into another folder, making the folders missing on the way', async () => {
    const root = tmpProject();
    put(root, 'a.txt', 'A');
    await renamePath(root, 'a.txt', 'docs/old/a.md');
    expect(readFileSync(path.join(root, 'docs', 'old', 'a.md'), 'utf8')).toBe('A');
  });

  it('changes only the case of a name', async () => {
    const root = tmpProject();
    put(root, 'readme.md', 'R');
    await renamePath(root, 'readme.md', 'README.md');
    expect(readdirSync(root)).toEqual(['README.md']);
    expect(readFileSync(path.join(root, 'README.md'), 'utf8')).toBe('R');
  });

  it('never overwrites: EXISTS, and both stay as they were', async () => {
    const root = tmpProject();
    put(root, 'a.txt', 'A');
    put(root, 'b.txt', 'B');
    mkdirSync(path.join(root, 'empty'));
    await expect(renamePath(root, 'a.txt', 'b.txt')).rejects.toMatchObject({
      code: FILES_ERRORS.exists,
    });
    // An empty folder would be replaced by a plain rename on Linux and macOS.
    mkdirSync(path.join(root, 'dir'));
    await expect(renamePath(root, 'dir', 'empty')).rejects.toMatchObject({
      code: FILES_ERRORS.exists,
    });
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A');
    expect(readFileSync(path.join(root, 'b.txt'), 'utf8')).toBe('B');
    expect(existsSync(path.join(root, 'dir'))).toBe(true);
  });

  it("refuses the chat's folder itself and anything outside it", async () => {
    const root = tmpProject();
    put(root, 'a.txt');
    for (const [from, to] of [
      ['', 'x'],
      ['.', 'x'],
      ['a.txt', ''],
      ['a.txt', 'sub/..'],
      ['../x', 'y'],
      ['a.txt', '../b.txt'],
    ] as const) {
      await expect(renamePath(root, from, to), `${from} -> ${to}`).rejects.toMatchObject(outside);
    }
    expect(existsSync(path.join(root, 'a.txt'))).toBe(true);
  });

  it('refuses a folder going inside itself', async () => {
    const root = tmpProject();
    put(root, 'a/b.txt');
    await expect(renamePath(root, 'a', 'a/inner/a')).rejects.toMatchObject({
      code: FILES_ERRORS.invalidName,
    });
    expect(existsSync(path.join(root, 'a', 'b.txt'))).toBe(true);
    expect(existsSync(path.join(root, 'a', 'inner'))).toBe(false);
  });

  it('is NOT_FOUND for an item that is not there', async () => {
    const root = tmpProject();
    await expect(renamePath(root, 'nope.txt', 'b.txt')).rejects.toMatchObject({
      code: FILES_ERRORS.notFound,
    });
  });

  it('renames a link as the link, its target untouched', async () => {
    const root = tmpProject();
    const elsewhere = tmpProject('tg-elsewhere-');
    put(elsewhere, 'keep.txt', 'K');
    linkFolder(elsewhere, path.join(root, 'out'));
    await renamePath(root, 'out', 'away');
    expect(lstatSync(path.join(root, 'away')).isSymbolicLink()).toBe(true);
    expect(path.resolve(readlinkSync(path.join(root, 'away')))).toBe(path.resolve(elsewhere));
    expect(readFileSync(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('K');
  });

  it('refuses a path that goes through a link to outside', async () => {
    const root = tmpProject();
    const elsewhere = tmpProject('tg-elsewhere-');
    put(elsewhere, 'keep.txt', 'K');
    linkFolder(elsewhere, path.join(root, 'out'));
    put(root, 'a.txt');
    await expect(renamePath(root, 'out/keep.txt', 'b.txt')).rejects.toMatchObject(outside);
    await expect(renamePath(root, 'a.txt', 'out/a.txt')).rejects.toMatchObject(outside);
    expect(readdirSync(elsewhere)).toEqual(['keep.txt']);
  });
});

describe('renamePath, safe from races and on Windows disks', () => {
  it('moves a file by a hard link: the same file, one name', async () => {
    const root = tmpProject();
    put(root, 'a.txt', 'A');
    const before = lstatSync(path.join(root, 'a.txt'), { bigint: true });
    await renamePath(root, 'a.txt', 'b.txt');
    const after = lstatSync(path.join(root, 'b.txt'), { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.nlink).toBe(1n);
    expect(existsSync(path.join(root, 'a.txt'))).toBe(false);
  });

  it('linkMove never replaces: a taken name leaves both as they were', async () => {
    const root = tmpProject();
    const a = put(root, 'a.txt', 'A');
    const b = put(root, 'b.txt', 'B');
    expect(await linkMove(a, b)).toBe('exists');
    expect(readFileSync(a, 'utf8')).toBe('A');
    expect(readFileSync(b, 'utf8')).toBe('B');
    expect(await linkMove(a, path.join(root, 'c.txt'))).toBe('moved');
    expect(existsSync(a)).toBe(false);
  });

  it('refuses a new name Windows would not keep, on a Windows disk only', async () => {
    const root = tmpProject();
    put(root, 'a.txt', 'A');
    const win = { platform: 'win32' as const };
    for (const [to, why] of [
      ['b.', "b. can't end in a dot or a space on Windows."],
      ['b ', "b  can't end in a dot or a space on Windows."],
      ['...', "... can't end in a dot or a space on Windows."],
      ['ab:c', "ab:c can't have a colon on Windows."],
      ['CON', 'CON is a reserved name on Windows.'],
      ['nul.txt', 'nul.txt is a reserved name on Windows.'],
      ['dir./b.txt', "dir. can't end in a dot or a space on Windows."],
      ['Com1.log', 'Com1.log is a reserved name on Windows.'],
    ] as const) {
      await expect(renamePath(root, 'a.txt', to, win)).rejects.toMatchObject({
        code: FILES_ERRORS.invalidName,
        message: why,
      });
      await expect(makeFolder(root, to, win)).rejects.toMatchObject({
        code: FILES_ERRORS.invalidName,
      });
    }
    // A WSL machine's folder on a Windows drive: refused before anything is looked at.
    await expect(makeFolder('/mnt/c/work', 'b.', { host: 'wsl' })).rejects.toMatchObject({
      code: FILES_ERRORS.invalidName,
    });
    // Fine names, and the same names elsewhere.
    await renamePath(root, 'a.txt', 'console.txt', win);
    await renamePath(root, 'console.txt', 'b.', { platform: 'linux' });
    // A name Windows drops can be renamed away (Node made it literally).
    await renamePath(root, 'b.', 'fixed.txt', win);
    expect(readFileSync(path.join(root, 'fixed.txt'), 'utf8')).toBe('A');
  });
});

describe('deletePath', () => {
  it('without a bin, deletes for good: a file, and a folder with its contents', async () => {
    const root = tmpProject();
    put(root, 'a.txt');
    put(root, 'src/x/y.ts');
    expect(await deletePath(root, 'a.txt', { env: noBin() })).toEqual({ trashed: false });
    expect(await deletePath(root, 'src', { env: noBin() })).toEqual({ trashed: false });
    expect(readdirSync(root)).toEqual([]);
  });

  it('with a bin, moves it there', async () => {
    const root = tmpProject();
    put(root, 'a.txt', 'A');
    put(root, 'src/y.ts', 'Y');
    const { env, trash } = tempBin();
    expect(await deletePath(root, 'a.txt', { env })).toEqual({ trashed: true });
    expect(await deletePath(root, 'src', { env })).toEqual({ trashed: true });
    expect(readdirSync(root)).toEqual([]);
    expect(readFileSync(path.join(trash, 'files', 'a.txt'), 'utf8')).toBe('A');
    expect(readFileSync(path.join(trash, 'files', 'src', 'y.ts'), 'utf8')).toBe('Y');
  });

  it('trash: true keeps the confirm’s promise: the bin, or TRASH_FAILED and nothing deleted', async () => {
    const root = tmpProject();
    put(root, 'a.txt', 'A');
    await expect(deletePath(root, 'a.txt', { trash: true, env: noBin() })).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
    });
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A');
    const { env, trash } = tempBin();
    expect(await deletePath(root, 'a.txt', { trash: true, env })).toEqual({ trashed: true });
    expect(readFileSync(path.join(trash, 'files', 'a.txt'), 'utf8')).toBe('A');
  });

  it('trash: false deletes for good, even with a bin there', async () => {
    const root = tmpProject();
    put(root, 'a.txt', 'A');
    const { env, trash } = tempBin();
    expect(await deletePath(root, 'a.txt', { trash: false, env })).toEqual({ trashed: false });
    expect(existsSync(path.join(root, 'a.txt'))).toBe(false);
    expect(existsSync(path.join(trash, 'files', 'a.txt'))).toBe(false);
  });

  it('on a Windows disk, refuses a path through a name Windows reads differently', async () => {
    const root = tmpProject();
    put(root, 'x./a.txt', 'A');
    for (const rel of ['x./a.txt', 'x.']) {
      for (const o of [{}, { dryRun: true }, { trash: true }, { trash: false }]) {
        await expect(
          deletePath(root, rel, { ...o, env: { ...noBin(), platform: 'win32' } }),
        ).rejects.toMatchObject({
          code: FILES_ERRORS.invalidName,
          message: "x. can't end in a dot or a space on Windows. Rename it first, then delete it.",
        });
      }
    }
    expect(readFileSync(path.join(root, 'x.', 'a.txt'), 'utf8')).toBe('A');
    // Elsewhere such a name is an ordinary one.
    expect(await deletePath(root, 'x.', { env: noBin() })).toEqual({ trashed: false });
  });

  it('dryRun deletes nothing and answers where it would go', async () => {
    const root = tmpProject();
    put(root, 'a.txt');
    expect(await deletePath(root, 'a.txt', { dryRun: true, env: noBin() })).toEqual({
      trashed: false,
    });
    expect(await deletePath(root, 'a.txt', { dryRun: true, env: tempBin().env })).toEqual({
      trashed: true,
    });
    expect(existsSync(path.join(root, 'a.txt'))).toBe(true);
  });

  it('deletes a link to a folder outside as the link only, its target untouched', async () => {
    const root = tmpProject();
    const elsewhere = tmpProject('tg-elsewhere-');
    put(elsewhere, 'keep.txt', 'K');
    put(elsewhere, 'deep/also.txt', 'A');
    linkFolder(elsewhere, path.join(root, 'out'));
    expect(await deletePath(root, 'out', { env: noBin() })).toEqual({ trashed: false });
    expect(existsSync(path.join(root, 'out'))).toBe(false);
    expect(readFileSync(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('K');
    expect(readFileSync(path.join(elsewhere, 'deep', 'also.txt'), 'utf8')).toBe('A');

    // With a bin: a link never goes there (macOS's Trash would follow one to a
    // folder); it is removed for good, as the link.
    linkFolder(elsewhere, path.join(root, 'out'));
    const { env, trash } = tempBin();
    expect(await deletePath(root, 'out', { dryRun: true, env })).toEqual({ trashed: false });
    await expect(deletePath(root, 'out', { trash: true, env })).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
      message: expect.stringContaining("a link can't go to the bin"),
    });
    expect(lstatSync(path.join(root, 'out')).isSymbolicLink()).toBe(true);
    expect(await deletePath(root, 'out', { env })).toEqual({ trashed: false });
    expect(existsSync(path.join(root, 'out'))).toBe(false);
    linkFolder(elsewhere, path.join(root, 'out'));
    expect(await deletePath(root, 'out', { trash: false, env })).toEqual({ trashed: false });
    expect(existsSync(path.join(root, 'out'))).toBe(false);
    expect(existsSync(path.join(trash, 'files', 'out'))).toBe(false);
    expect(readFileSync(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('K');
    expect(readFileSync(path.join(elsewhere, 'deep', 'also.txt'), 'utf8')).toBe('A');
  });

  it("refuses the chat's folder itself and anything outside it", async () => {
    const root = tmpProject();
    const elsewhere = tmpProject('tg-elsewhere-');
    put(elsewhere, 'keep.txt', 'K');
    linkFolder(elsewhere, path.join(root, 'out'));
    put(root, 'a.txt');
    for (const rel of ['', '.', 'a.txt/..', '../x', 'out/keep.txt']) {
      await expect(deletePath(root, rel, { env: noBin() }), rel).rejects.toMatchObject(outside);
      await expect(
        deletePath(root, rel, { dryRun: true, env: noBin() }),
        rel,
      ).rejects.toMatchObject(outside);
    }
    expect(existsSync(path.join(root, 'a.txt'))).toBe(true);
    expect(readdirSync(elsewhere)).toEqual(['keep.txt']);
  });

  it('is NOT_FOUND for an item that is not there', async () => {
    const root = tmpProject();
    await expect(deletePath(root, 'nope.txt', { env: noBin() })).rejects.toMatchObject({
      code: FILES_ERRORS.notFound,
    });
  });
});

describe('makeFolder', () => {
  it('makes a folder with its missing parents', async () => {
    const root = tmpProject();
    await makeFolder(root, 'a/b/c');
    expect(lstatSync(path.join(root, 'a', 'b', 'c')).isDirectory()).toBe(true);
  });

  it('is EXISTS when anything is there', async () => {
    const root = tmpProject();
    put(root, 'a.txt');
    mkdirSync(path.join(root, 'dir'));
    await expect(makeFolder(root, 'a.txt')).rejects.toMatchObject({ code: FILES_ERRORS.exists });
    await expect(makeFolder(root, 'dir')).rejects.toMatchObject({ code: FILES_ERRORS.exists });
  });

  it("refuses the chat's folder and anything outside it", async () => {
    const root = tmpProject();
    const elsewhere = tmpProject('tg-elsewhere-');
    linkFolder(elsewhere, path.join(root, 'out'));
    for (const rel of ['', '../x', 'out/new']) {
      await expect(makeFolder(root, rel), rel).rejects.toMatchObject(outside);
    }
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});
