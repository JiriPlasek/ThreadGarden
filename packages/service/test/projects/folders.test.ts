import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  completeFolder,
  fsError,
  listFolders,
  makeChatFolder,
  makeFolder,
  nameRefusal,
  validName,
} from '../../src/projects/folders.js';

let tmp: string;
let code: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'threadgarden-folders-'));
  code = path.join(tmp, 'code');
  mkdirSync(path.join(code, 'alpha', '.git'), { recursive: true });
  mkdirSync(path.join(code, 'beta'));
  mkdirSync(path.join(code, '.hidden'));
  writeFileSync(path.join(tmp, 'file.txt'), '');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (err) {
    return (err as { code?: string }).code ?? 'NO_CODE';
  }
  return 'NO_ERROR';
};

describe('makeChatFolder', () => {
  it('makes a missing folder with its parents, empty', async () => {
    const cwd = path.join(tmp, 'home', 'projects', 'repo');
    await makeChatFolder(cwd, path.join(tmp, 'claude'));
    expect(existsSync(cwd)).toBe(true);
  });

  it("refuses Claude Code's config dir and anything in it, even a name starting with ..", async () => {
    const claude = path.join(tmp, 'claude');
    for (const cwd of [claude, path.join(claude, 'projects'), path.join(claude, '..foo')]) {
      expect(await codeOf(() => makeChatFolder(cwd, claude))).toBe('INVALID_PARAMS');
      expect(existsSync(cwd)).toBe(false);
    }
  });

  it('a sibling of the config dir is not inside it', async () => {
    const cwd = path.join(tmp, 'claude-work');
    await makeChatFolder(cwd, path.join(tmp, 'claude'));
    expect(existsSync(cwd)).toBe(true);
  });
});

describe('listFolders', () => {
  it('lists only visible folders with git marks', async () => {
    const listing = await listFolders(code);
    expect(listing.path).toBe(code);
    expect(listing.parent).toBe(tmp);
    expect(listing.folders).toEqual([
      { name: 'alpha', path: path.join(code, 'alpha'), git: true },
      { name: 'beta', path: path.join(code, 'beta'), git: false },
    ]);
  });

  it('~ means the home folder', async () => {
    const listing = await listFolders('~/code', tmp);
    expect(listing.path).toBe(code);
    expect(listing.folders.map((f) => f.name)).toEqual(['alpha', 'beta']);
  });

  it('normalizes the path it was given', async () => {
    const dotted = await listFolders(path.join(code, '..', 'code'));
    expect(dotted.path).toBe(code);
    expect(dotted.parent).toBe(tmp);
    const up = await listFolders(path.join(code, '..'));
    expect(up.path).toBe(tmp);
    expect(up.parent).toBe(path.dirname(tmp));
    expect((await listFolders(code + path.sep)).path).toBe(code);
  });

  it('a relative path is refused', async () => {
    await expect(listFolders('code/alpha', tmp)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Type a full path, or start with ~',
    });
  });

  it('missing, file, and the root', async () => {
    expect(await codeOf(() => listFolders(path.join(tmp, 'nope')))).toBe('NOT_FOUND');
    expect(await codeOf(() => listFolders(path.join(tmp, 'file.txt')))).toBe('NOT_A_FOLDER');
    expect((await listFolders(path.parse(tmp).root)).parent).toBeNull();
  });
});

describe('completeFolder', () => {
  it('completes by prefix and lists children after a separator', async () => {
    expect(await completeFolder(path.join(code, 'al'))).toEqual([path.join(code, 'alpha')]);
    expect(await completeFolder(code + path.sep)).toEqual([
      path.join(code, 'alpha'),
      path.join(code, 'beta'),
    ]);
    expect(await completeFolder(path.join(code, '.h'))).toEqual([path.join(code, '.hidden')]);
  });

  it('keeps the trailing separator through ~', async () => {
    expect(await completeFolder('~/', tmp)).toEqual([code]);
    expect(await completeFolder('~/code/', tmp)).toEqual([
      path.join(code, 'alpha'),
      path.join(code, 'beta'),
    ]);
    if (path.sep === '\\') expect(await completeFolder('~\\', tmp)).toEqual([code]);
  });
});

describe('completeFolder cap', () => {
  const many = (n: number): string => {
    const dir = path.join(tmp, 'many');
    for (let i = 0; i < n; i++)
      mkdirSync(path.join(dir, `d${String(i).padStart(3, '0')}`), { recursive: true });
    return dir + path.sep;
  };

  it('returns all of exactly 50 matches', async () => {
    expect(await completeFolder(many(50))).toHaveLength(50);
  });

  it('cuts 51 matches to the first 50 by name', async () => {
    const dir = many(51);
    const found = await completeFolder(dir);
    expect(found).toHaveLength(50);
    expect(found[0]).toBe(path.join(dir, 'd000'));
    expect(found.at(-1)).toBe(path.join(dir, 'd049'));
  });

  it('counts only the matches of the prefix toward the cap', async () => {
    const dir = many(60);
    mkdirSync(path.join(dir, 'other'));
    expect(await completeFolder(path.join(dir, 'd05'))).toHaveLength(10);
  });
});

describe('makeFolder', () => {
  it('refuses bad names and existing folders, and makes one level', async () => {
    for (const bad of ['../x', 'a/b', '..', '']) {
      expect(await codeOf(() => makeFolder(code, bad))).toBe('INVALID_NAME');
    }
    expect(await codeOf(() => makeFolder(code, 'beta'))).toBe('EXISTS');
    expect(await makeFolder(code, 'gamma')).toBe(path.join(code, 'gamma'));
    expect(existsSync(path.join(code, 'gamma'))).toBe(true);
    expect(await codeOf(() => makeFolder(path.join(tmp, 'nope'), 'x'))).toBe('NOT_FOUND');
  });
});

describe('name length', () => {
  it('accepts a 100-character name and refuses a 101-character one', () => {
    expect(validName('a'.repeat(100))).toBe(true);
    expect(validName('a'.repeat(101))).toBe(false);
  });

  it('makeFolder makes the 100-character name and refuses 101 as INVALID_NAME', async () => {
    expect(await makeFolder(code, 'a'.repeat(100))).toBe(path.join(code, 'a'.repeat(100)));
    expect(await codeOf(() => makeFolder(code, 'b'.repeat(101)))).toBe('INVALID_NAME');
  });
});

describe('validName', () => {
  it('follows the protocol rule: no trailing dot on any platform', () => {
    expect(validName('plant', 'linux')).toBe(true);
    expect(validName('plant.', 'linux')).toBe(false);
    expect(validName('...', 'linux')).toBe(false);
  });

  it('refuses Windows device names there, with or without an extension', () => {
    for (const name of ['nul', 'CON', 'Con.txt', 'com1.md', 'LPT9', 'prn', 'aux.tar.gz']) {
      expect(validName(name, 'win32')).toBe(false);
      expect(validName(name, 'linux')).toBe(true);
    }
    for (const name of ['console', 'com10', 'lpt0', 'nul-x', 'auxiliary.md']) {
      expect(validName(name, 'win32')).toBe(true);
    }
  });

  it('says a Windows device name is reserved there, and the rule for any other bad name', () => {
    expect(nameRefusal('con', 'win32')).toBe('con is reserved on Windows');
    expect(nameRefusal('NUL.txt', 'win32')).toBe('NUL.txt is reserved on Windows');
    expect(nameRefusal('con', 'linux')).toBeNull();
    expect(nameRefusal('my folder', 'win32')).toBe(
      'Use letters, digits, dots, dashes and underscores only',
    );
    expect(nameRefusal('plant', 'win32')).toBeNull();
  });

  it.runIf(process.platform === 'win32')('makeFolder says so for a device name', async () => {
    await expect(makeFolder(code, 'com1')).rejects.toMatchObject({
      code: 'INVALID_NAME',
      message: 'com1 is reserved on Windows',
    });
  });
});

describe('symlinked folders', () => {
  it('lists a link to a folder (marked git when the target is), and skips broken and file links', async () => {
    symlinkSync(path.join(code, 'alpha'), path.join(code, 'to-alpha'), 'junction');
    symlinkSync(path.join(tmp, 'file.txt'), path.join(code, 'to-file'));
    symlinkSync(path.join(tmp, 'gone'), path.join(code, 'to-gone'), 'junction');
    // A link to its own parent must not loop: each listing is one level.
    symlinkSync(code, path.join(code, 'beta', 'up'), 'junction');
    const listing = await listFolders(code);
    expect(listing.folders.map((f) => f.name)).toEqual(['alpha', 'beta', 'to-alpha']);
    expect(listing.folders[2]).toEqual({
      name: 'to-alpha',
      path: path.join(code, 'to-alpha'),
      git: true,
    });
    expect((await listFolders(path.join(code, 'beta'))).folders.map((f) => f.name)).toEqual(['up']);
    expect(await completeFolder(path.join(code, 'to-'))).toEqual([path.join(code, 'to-alpha')]);
  });

  it('a link that loops on itself is skipped, and opening it says so', async () => {
    if (process.platform === 'win32') return;
    const loop = path.join(code, 'loop');
    symlinkSync(loop, loop);
    expect((await listFolders(code)).folders.map((f) => f.name)).toEqual(['alpha', 'beta']);
    await expect(listFolders(loop)).rejects.toMatchObject({
      message: 'That path links back to itself',
    });
  });
});

describe('fsError', () => {
  const say = (code: string) => fsError(Object.assign(new Error('x'), { code })).message;
  it('says unusual disk errors in short plain sentences', () => {
    expect(say('ENOENT')).toBe('No such folder');
    expect(say('EACCES')).toBe('Permission denied');
    expect(say('ELOOP')).toBe('That path links back to itself');
    expect(say('ENAMETOOLONG')).toBe('That path is too long');
    expect(say('ENOSPC')).toBe('The disk is full');
    expect(say('EROFS')).toBe('The disk is read-only');
    expect(say('EIO')).toBe('The disk could not be read');
    expect(say('EMFILE')).toBe('Too many files are open on that machine');
    expect(say('EWHATEVER')).toBe('That folder could not be opened');
  });
});
