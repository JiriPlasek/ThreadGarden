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

    linkFolder(elsewhere, path.join(root, 'out'));
    const { env, trash } = tempBin();
    await deletePath(root, 'out', { env });
    expect(existsSync(path.join(root, 'out'))).toBe(false);
    expect(lstatSync(path.join(trash, 'files', 'out')).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('K');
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
