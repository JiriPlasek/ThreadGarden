import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { isInside, resolveInProject, transcriptRel } from '../../src/files/project-path.js';
import { ServiceError } from '../../src/errors.js';
import { put, tmpProject } from './helpers.js';

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof ServiceError) return err.code;
    throw err;
  }
  return 'resolved';
};

/** A symlink to a folder (a junction on Windows, which needs no privilege). */
const linkFolder = (target: string, at: string): void =>
  symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

/** A symlink to a file; false where the OS refuses one (Windows without the privilege). */
const linkFile = (target: string, at: string): boolean => {
  try {
    symlinkSync(target, at, 'file');
    return true;
  } catch {
    return false;
  }
};

describe('resolveInProject', () => {
  it('resolves a path inside the folder, with / separators', async () => {
    const root = tmpProject();
    const file = put(root, 'src/a.ts', 'x');
    const r = await resolveInProject(root, 'src/a.ts');
    expect(r.abs).toBe(file);
    expect(r.rel).toBe('src/a.ts');
    expect(r.exists).toBe(true);
    expect((await resolveInProject(root, '')).rel).toBe('');
    expect((await resolveInProject(root, './src/../src/a.ts')).rel).toBe('src/a.ts');
  });

  it('refuses .. that leaves the folder, and absolute paths', async () => {
    const root = tmpProject();
    expect(await codeOf(resolveInProject(root, '../x'))).toBe(FILES_ERRORS.outsideProject);
    expect(await codeOf(resolveInProject(root, 'src/../../x'))).toBe(FILES_ERRORS.outsideProject);
    expect(await codeOf(resolveInProject(root, '/etc/passwd'))).toBe(FILES_ERRORS.outsideProject);
    expect(await codeOf(resolveInProject(root, 'C:/Windows/win.ini'))).toBe(
      FILES_ERRORS.outsideProject,
    );
    expect(await codeOf(resolveInProject(root, 'a\0b'))).toBe(FILES_ERRORS.outsideProject);
  });

  it('answers NOT_FOUND for a missing path unless missing is allowed', async () => {
    const root = tmpProject();
    expect(await codeOf(resolveInProject(root, 'nope.ts'))).toBe(FILES_ERRORS.notFound);
    const r = await resolveInProject(root, 'nope.ts', { allowMissing: true });
    expect(r.exists).toBe(false);
    expect(r.abs).toBe(path.join(root, 'nope.ts'));
    // Only the file itself may be missing, not its folder.
    expect(await codeOf(resolveInProject(root, 'new/nope.ts', { allowMissing: true }))).toBe(
      FILES_ERRORS.notFound,
    );
  });

  // Review Focus 2: a symlink inside the project to somewhere outside it.
  it('refuses a folder symlink that leads outside the project (and paths through it)', async () => {
    const outside = tmpProject('tg-outside-');
    put(outside, 'secret.txt', 'secret');
    const root = tmpProject();
    linkFolder(outside, path.join(root, 'escape'));
    expect(await codeOf(resolveInProject(root, 'escape'))).toBe(FILES_ERRORS.outsideProject);
    expect(await codeOf(resolveInProject(root, 'escape/secret.txt'))).toBe(
      FILES_ERRORS.outsideProject,
    );
    // A new file through it is outside too.
    expect(await codeOf(resolveInProject(root, 'escape/new.txt', { allowMissing: true }))).toBe(
      FILES_ERRORS.outsideProject,
    );
  });

  it('refuses a file symlink to a file outside, allows one to a file inside', async (ctx) => {
    const outside = tmpProject('tg-outside-');
    const secret = put(outside, 'secret.txt', 'secret');
    const root = tmpProject();
    const inner = put(root, 'real.txt', 'ok');
    if (!linkFile(secret, path.join(root, 'leak.txt'))) return ctx.skip();
    linkFile(inner, path.join(root, 'alias.txt'));
    expect(await codeOf(resolveInProject(root, 'leak.txt'))).toBe(FILES_ERRORS.outsideProject);
    const alias = await resolveInProject(root, 'alias.txt');
    // Reads and writes go to the real file, so a save never replaces the link itself.
    expect(alias.abs).toBe(inner);
    expect(alias.rel).toBe('alias.txt');
  });

  it('works when the chat folder itself is reached through a symlink', async () => {
    const real = tmpProject();
    put(real, 'a.ts', 'x');
    const holder = tmpProject('tg-holder-');
    linkFolder(real, path.join(holder, 'linked'));
    const r = await resolveInProject(path.join(holder, 'linked'), 'a.ts');
    expect(r.abs).toBe(path.join(real, 'a.ts'));
  });

  it('answers NOT_FOUND when the chat folder is gone', async () => {
    const root = tmpProject();
    mkdirSync(path.join(root, 'x'));
    expect(await codeOf(resolveInProject(path.join(root, 'gone'), ''))).toBe(FILES_ERRORS.notFound);
  });
});

describe('isInside', () => {
  it('compares Windows paths without case and with either separator', () => {
    expect(isInside('C:\\Users\\Wobble\\proj', 'c:\\users\\wobble\\PROJ\\src\\a.ts', 'win32')).toBe(
      true,
    );
    expect(isInside('C:\\Users\\Wobble\\proj', 'C:/Users/Wobble/proj/a.ts', 'win32')).toBe(true);
    expect(isInside('C:\\Users\\Wobble\\proj', 'C:\\Users\\Wobble\\project2\\a.ts', 'win32')).toBe(
      false,
    );
    expect(isInside('C:\\Users\\Wobble\\proj', 'D:\\Users\\Wobble\\proj\\a.ts', 'win32')).toBe(
      false,
    );
    expect(isInside('C:\\', 'C:\\a.ts', 'win32')).toBe(true);
    expect(isInside('\\\\wobbletron\\share\\proj', '\\\\WOBBLETRON\\share\\proj\\a', 'win32')).toBe(
      true,
    );
  });

  it('is exact about case on Linux, without case on macOS', () => {
    expect(isInside('/home/w/proj', '/home/w/proj/a', 'linux')).toBe(true);
    expect(isInside('/home/w/proj', '/home/w/Proj/a', 'linux')).toBe(false);
    expect(isInside('/home/w/proj', '/home/w/projx/a', 'linux')).toBe(false);
    expect(isInside('/Users/w/proj', '/users/w/PROJ/a', 'darwin')).toBe(true);
    expect(isInside('/', '/a', 'linux')).toBe(true);
    expect(isInside('/home/w/proj', '/home/w/proj', 'linux')).toBe(true);
  });
});

describe('transcriptRel', () => {
  it('maps a recorded path to the project, Windows or POSIX', () => {
    expect(transcriptRel('/home/w/proj/src/a.ts', ['/home/w/proj'])).toBe('src/a.ts');
    expect(transcriptRel('src/a.ts', ['/home/w/proj'])).toBe('src/a.ts');
    expect(transcriptRel('C:\\Users\\W\\proj\\src\\a.ts', ['C:\\Users\\W\\proj'])).toBe('src/a.ts');
    expect(transcriptRel('c:/users/w/PROJ/src/a.ts', ['C:\\Users\\W\\proj'])).toBe('src/a.ts');
    expect(transcriptRel('/home/w/other/a.ts', ['/home/w/proj'])).toBeNull();
    expect(transcriptRel('/home/w/proj/../x', ['/home/w/proj'])).toBeNull();
    expect(transcriptRel('/home/w/proj', ['/home/w/proj'])).toBeNull();
    // A moved chat: its transcript recorded the old folder.
    expect(transcriptRel('C:\\old\\proj\\a.ts', ['/home/w/proj', 'C:\\old\\proj'])).toBe('a.ts');
  });
});
