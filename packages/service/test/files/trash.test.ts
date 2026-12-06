/** The system's bin for `files.delete`: freedesktop, macOS, Windows and WSL. */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { deletePath } from '../../src/files/manage.js';
import {
  binFor,
  moveToBin,
  OSASCRIPT,
  osascriptArgs,
  powershellArgs,
  trashItem,
  WINDOWS_POWERSHELL,
  WSL_POWERSHELL,
  type Run,
  type TrashEnv,
} from '../../src/files/trash.js';
import { put, tmpProject } from './helpers.js';

const realDev = async (p: string): Promise<number> => (await lstat(p)).dev;

/** An environment for `binFor`: a temp home, nothing run unless a test says so. */
const envOf = (o: Partial<TrashEnv> = {}): TrashEnv => ({
  platform: 'linux',
  home: tmpProject('tg-home-'),
  uid: 501,
  systemRoot: 'C:\\Windows',
  run: vi.fn<Run>(async () => ({ code: 0, stdout: 'bin', stderr: '' })),
  now: () => new Date(2026, 11, 6, 9, 5, 7),
  dev: realDev,
  sizeOf: async () => 10,
  ...o,
});

/** What `powershellArgs` put in its encoded parts. */
const decoded = (args: string[]): { script: string; args: string } => {
  const at = (flag: string): string =>
    Buffer.from(args[args.indexOf(flag) + 1]!, 'base64').toString('utf16le');
  return { script: at('-EncodedCommand'), args: at('-EncodedArguments') };
};

describe('the freedesktop trash (Linux)', () => {
  it('is none when the trash folder is not there (a headless server)', async () => {
    const env = envOf();
    const item = put(tmpProject(), 'a.txt', 'x');
    expect(await binFor(item, env)).toBeNull();
  });

  it('moves the item to files/ and writes its info, numbering a taken name', async () => {
    const env = envOf();
    const trash = path.join(env.home, '.local', 'share', 'Trash');
    mkdirSync(trash, { recursive: true });
    const root = tmpProject();
    const first = put(root, 'my notes%.txt', 'one');
    const bin = await binFor(first, env);
    expect(bin).toEqual({ kind: 'freedesktop', dir: trash });
    await moveToBin(first, bin!, env);
    expect(existsSync(first)).toBe(false);
    expect(readFileSync(path.join(trash, 'files', 'my notes%.txt'), 'utf8')).toBe('one');
    const info = readFileSync(path.join(trash, 'info', 'my notes%.txt.trashinfo'), 'utf8');
    expect(info).toBe(
      `[Trash Info]\nPath=${first.split('/').map(encodeURIComponent).join('/')}\nDeletionDate=2026-12-06T09:05:07\n`,
    );
    expect(info).toMatch(/\nPath=[^\n]*(?:\/|%5C)my%20notes%25\.txt\n/);

    const second = put(root, 'my notes%.txt', 'two');
    await moveToBin(second, bin!, env);
    expect(readFileSync(path.join(trash, 'files', 'my notes% 2.txt'), 'utf8')).toBe('two');
    expect(existsSync(path.join(trash, 'info', 'my notes% 2.txt.trashinfo'))).toBe(true);
  });

  it('follows XDG_DATA_HOME', async () => {
    const data = tmpProject('tg-data-');
    mkdirSync(path.join(data, 'Trash'));
    const env = envOf({ xdgDataHome: data });
    const item = put(tmpProject(), 'a.txt');
    expect(await binFor(item, env)).toEqual({ kind: 'freedesktop', dir: path.join(data, 'Trash') });
  });

  it('is none for an item on another filesystem than the trash', async () => {
    const env = envOf();
    const trash = path.join(env.home, '.local', 'share', 'Trash');
    mkdirSync(trash, { recursive: true });
    const item = put(tmpProject(), 'a.txt');
    env.dev = async (p) => (p === item ? 2 : 1);
    expect(await binFor(item, env)).toBeNull();
  });

  it('moves a folder with its contents', async () => {
    const env = envOf();
    const trash = path.join(env.home, '.local', 'share', 'Trash');
    mkdirSync(trash, { recursive: true });
    const root = tmpProject();
    put(root, 'src/deep/x.ts', 'x');
    const folder = path.join(root, 'src');
    await moveToBin(folder, (await binFor(folder, env))!, env);
    expect(existsSync(folder)).toBe(false);
    expect(readFileSync(path.join(trash, 'files', 'src', 'deep', 'x.ts'), 'utf8')).toBe('x');
  });

  it('a trash that refuses is TRASH_FAILED, and the item stays', async () => {
    const env = envOf();
    const trash = path.join(env.home, '.local', 'share', 'Trash');
    mkdirSync(trash, { recursive: true });
    // `files` is a file, so nothing can go in it.
    writeFileSync(path.join(trash, 'files'), '');
    const item = put(tmpProject(), 'a.txt', 'keep');
    const bin = (await binFor(item, env))!;
    await expect(moveToBin(item, bin, env)).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
    });
    expect(readFileSync(item, 'utf8')).toBe('keep');
    // No info left behind for an item that isn't there.
    const infos = existsSync(path.join(trash, 'info')) ? readdirSync(path.join(trash, 'info')) : [];
    expect(infos).toEqual([]);
  });
});

describe('the freedesktop trash, never over an item', () => {
  it('a name taken in files/ (no info for it) is skipped, and that item stays', async () => {
    const env = envOf();
    const trash = path.join(env.home, '.local', 'share', 'Trash');
    mkdirSync(path.join(trash, 'files'), { recursive: true });
    writeFileSync(path.join(trash, 'files', 'a.txt'), 'already there');
    const item = put(tmpProject(), 'a.txt', 'mine');
    await moveToBin(item, (await binFor(item, env))!, env);
    expect(readFileSync(path.join(trash, 'files', 'a.txt'), 'utf8')).toBe('already there');
    expect(readFileSync(path.join(trash, 'files', 'a 2.txt'), 'utf8')).toBe('mine');
    expect(readdirSync(path.join(trash, 'info'))).toEqual(['a 2.txt.trashinfo']);
  });

  it('removes a half-written info file, and the item stays', async () => {
    const env = envOf();
    const trash = path.join(env.home, '.local', 'share', 'Trash');
    mkdirSync(trash, { recursive: true });
    const item = put(tmpProject(), 'a.txt', 'keep');
    const probe = await open(item, 'r');
    const proto = Object.getPrototypeOf(probe) as { writeFile: () => Promise<void> };
    await probe.close();
    const spy = vi.spyOn(proto, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(moveToBin(item, (await binFor(item, env))!, env)).rejects.toMatchObject({
        code: FILES_ERRORS.trashFailed,
        message: expect.stringContaining('disk full'),
      });
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(item, 'utf8')).toBe('keep');
    expect(readdirSync(path.join(trash, 'info'))).toEqual([]);
  });
});

describe('the macOS Trash', () => {
  it('asks NSFileManager through osascript, the path an argument and never in the script', async () => {
    const root = tmpProject();
    const item = put(root, "it's $HOME `x`.md", 'one');
    const run = vi.fn<Run>(async (_file, args) => {
      rmSync(args.at(-1)!);
      return { code: 0, stdout: 'ok\n', stderr: '' };
    });
    const env = envOf({ platform: 'darwin', run });
    const bin = await binFor(item, env);
    expect(bin).toEqual({ kind: 'mac', dir: path.join(env.home, '.Trash') });
    await moveToBin(item, bin!, env);
    const [file, args] = run.mock.calls[0]!;
    expect(file).toBe(OSASCRIPT);
    expect(file).toBe('/usr/bin/osascript');
    expect(args).toEqual(osascriptArgs(item));
    expect(args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
    expect(args[3]).toContain('function run(argv)');
    expect(args[3]).toContain('trashItemAtURLResultingItemURLError');
    expect(args[3]).not.toContain(root);
    expect(args[4]).toBe(item);
  });

  it('a Trash that refuses is TRASH_FAILED with its reason, and so is an item still there', async () => {
    const item = put(tmpProject(), 'a.txt', 'keep');
    const refuses = vi.fn<Run>(async () => ({
      code: 1,
      stdout: '',
      stderr:
        'execution error: Error: “a.txt” couldn’t be moved to the trash because you don’t have permission to access it. (-2700)\n',
    }));
    await expect(
      moveToBin(item, { kind: 'mac', dir: '/x' }, envOf({ platform: 'darwin', run: refuses })),
    ).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
      message:
        "It couldn't go to the bin: “a.txt” couldn’t be moved to the trash because you don’t have permission to access it.",
    });
    const quiet = vi.fn<Run>(async () => ({ code: 0, stdout: 'ok', stderr: '' }));
    await expect(
      moveToBin(item, { kind: 'mac', dir: '/x' }, envOf({ platform: 'darwin', run: quiet })),
    ).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
      message: expect.stringContaining('still there'),
    });
    expect(readFileSync(item, 'utf8')).toBe('keep');
  });

  it("uses another volume's .Trashes/<uid>, and is none without it", async () => {
    const env = envOf({ platform: 'darwin' });
    const volume = tmpProject('tg-volume-');
    const item = put(volume, 'work/a.txt', 'x');
    // The volume is its own device, from its root down.
    env.dev = async (p) => (p === volume || p.startsWith(volume + path.sep) ? 7 : 1);
    expect(await binFor(item, env)).toBeNull();

    const theirs = path.join(volume, '.Trashes', '501');
    mkdirSync(theirs, { recursive: true });
    expect(await binFor(item, env)).toEqual({ kind: 'mac', dir: theirs });
  });
});

describe('the Windows Recycle Bin', () => {
  const tricky = "C:\\Users\\wobble\\My Project\\it's $HOME `x` ;rm.txt";

  it('runs PowerShell by its full path, with the path as an argument and never in the script', () => {
    const args = powershellArgs('recycle', tricky, 1234);
    expect(args.slice(0, 2)).toEqual(['-NoProfile', '-NonInteractive']);
    expect(args).toContain('-EncodedCommand');
    expect(args).toContain('-EncodedArguments');
    for (const a of args) expect(a).not.toContain('wobble');
    const { script, args: encoded } = decoded(args);
    expect(script).not.toContain('wobble');
    expect(script).not.toContain('$HOME');
    // The arguments are PowerShell's own serialized list (CLIXML), escaped.
    expect(encoded).toContain('<T>System.Collections.ArrayList</T>');
    expect(encoded).toContain('<S>recycle</S>');
    expect(encoded).toContain('<S>1234</S>');
    expect(encoded).toContain(
      "<S>C:\\Users\\wobble\\My Project\\it's $HOME `x` ;rm.txt</S>".replace(/_/g, '_x005F_'),
    );
    expect(path.win32.isAbsolute(WINDOWS_POWERSHELL('C:\\Windows'))).toBe(true);
    expect(WINDOWS_POWERSHELL('C:\\Windows')).toBe(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
  });

  it('escapes what XML and CLIXML would read otherwise', () => {
    const { args } = decoded(powershellArgs('probe', 'C:\\a<b>&_x0041_.txt', 1));
    expect(args).toContain('<S>C:\\a&lt;b&gt;&amp;_x005F_x0041_x005F_.txt</S>');
  });

  it('asks the bin whether it takes the item, with its size', async () => {
    const run = vi.fn<Run>(async () => ({ code: 0, stdout: 'bin', stderr: '' }));
    const env = envOf({ platform: 'win32', run, sizeOf: async () => 4096 });
    const item = 'C:\\work\\a.txt';
    expect(await binFor(item, env)).toEqual({
      kind: 'windows',
      exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      path: item,
      size: 4096,
    });
    const [file, args] = run.mock.calls[0]!;
    expect(file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(decoded(args).args).toContain('<S>probe</S>');
    expect(decoded(args).args).toContain('<S>4096</S>');
  });

  it('is none for a drive without a bin, a network share, or an item too large for it', async () => {
    const run = vi.fn<Run>(async () => ({
      code: 0,
      stdout: "none:it's larger than the Recycle Bin holds",
      stderr: '',
    }));
    expect(await binFor('D:\\big.iso', envOf({ platform: 'win32', run }))).toBeNull();
    const unc = vi.fn<Run>();
    expect(
      await binFor('\\\\server\\share\\a.txt', envOf({ platform: 'win32', run: unc })),
    ).toBeNull();
    expect(unc).not.toHaveBeenCalled();
  });

  it('a check that fails is TRASH_FAILED, never "no bin"', async () => {
    const run = vi.fn<Run>(async () => ({ code: 1, stdout: '', stderr: 'Add-Type is blocked' }));
    await expect(binFor('C:\\a.txt', envOf({ platform: 'win32', run }))).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
      message: expect.stringContaining('Add-Type is blocked'),
    });
  });

  it('recycles, and a bin that refuses is TRASH_FAILED with the reason', async () => {
    const run = vi.fn<Run>(async () => ({ code: 0, stdout: '', stderr: '' }));
    const env = envOf({ platform: 'win32', run });
    const bin = { kind: 'windows', exe: 'C:\\ps.exe', path: 'C:\\a.txt', size: 3 } as const;
    await moveToBin('C:\\a.txt', bin, env);
    expect(decoded(run.mock.calls[0]![1]).args).toContain('<S>recycle</S>');

    run.mockResolvedValueOnce({ code: 4, stdout: '', stderr: 'The file is open in another app' });
    await expect(moveToBin('C:\\a.txt', bin, env)).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
      message: expect.stringContaining('open in another app'),
    });
  });

  it('the script refuses a path Windows reads differently, and recycles only', () => {
    const args = powershellArgs('recycle', 'C:\\a.txt', 1);
    expect(args).toContain('-Sta');
    const { script } = decoded(args);
    expect(script).toContain('[IO.Path]::GetFullPath($item) -cne $item');
    // IFileOperation, no UI, recycling asked; a delete that isn't a recycle is aborted.
    expect(script).toContain('ITgFileOperation');
    expect(script).toContain('0x40 | 0x614 | 0x2000 | 0x80000');
    expect(script).toContain('TSF_DELETE_RECYCLE_IF_POSSIBLE = 0x80');
    expect(script).toContain('return E_ABORT');
    expect(script).not.toContain('SHFileOperationW');
    // A bin turned off by policy, or one that can't be read, is no bin.
    expect(script).toContain('NoRecycleFiles');
    expect(script).toContain("its drive's Recycle Bin couldn't be checked");
  });

  it('a delete that must go to the bin runs the recycle alone, and fails when the bin won’t take it', async () => {
    const run = vi.fn<Run>(async () => ({ code: 0, stdout: '', stderr: '' }));
    const env = envOf({ platform: 'win32', run, sizeOf: async () => 7 });
    await trashItem('C:\\work\\a.txt', env);
    expect(run).toHaveBeenCalledTimes(1);
    expect(decoded(run.mock.calls[0]![1]).args).toContain('<S>recycle</S>');
    expect(decoded(run.mock.calls[0]![1]).args).toContain('<S>7</S>');

    run.mockResolvedValueOnce({ code: 3, stdout: '', stderr: 'the Recycle Bin can’t take it' });
    await expect(trashItem('C:\\work\\big.iso', env)).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
      message: "It couldn't go to the bin: the Recycle Bin can’t take it",
    });
    run.mockClear();
    await expect(trashItem('\\\\server\\share\\a.txt', env)).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('a delete that must go to the bin (Linux, macOS)', () => {
  it('is TRASH_FAILED when there is no bin for the item now', async () => {
    const item = put(tmpProject(), 'a.txt', 'keep');
    await expect(trashItem(item, envOf())).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
      message: expect.stringContaining('no bin'),
    });
    expect(readFileSync(item, 'utf8')).toBe('keep');
  });
});

describe('WSL', () => {
  it("sends a Windows drive's item to the Recycle Bin, by its Windows path", async () => {
    const run = vi.fn<Run>(async (file) =>
      file === 'wslpath'
        ? { code: 0, stdout: 'C:\\work\\a b.txt\n', stderr: '' }
        : { code: 0, stdout: 'bin', stderr: '' },
    );
    const env = envOf({ platform: 'linux', host: 'wsl', run });
    const bin = await binFor('/mnt/c/work/a b.txt', env);
    expect(run.mock.calls[0]).toEqual([
      'wslpath',
      ['-w', '/mnt/c/work/a b.txt'],
      expect.anything(),
    ]);
    expect(run.mock.calls[1]![0]).toBe(WSL_POWERSHELL);
    expect(bin).toEqual({
      kind: 'windows',
      exe: WSL_POWERSHELL,
      path: 'C:\\work\\a b.txt',
      size: 10,
    });
  });

  it('follows the Linux rule elsewhere', async () => {
    const run = vi.fn<Run>();
    const env = envOf({ platform: 'linux', host: 'wsl', run });
    const item = put(tmpProject(), 'a.txt');
    expect(await binFor(item, env)).toBeNull();
    mkdirSync(path.join(env.home, '.local', 'share', 'Trash'), { recursive: true });
    expect((await binFor(item, env))?.kind).toBe('freedesktop');
    expect(run).not.toHaveBeenCalled();
  });
});

// The real thing, on the Windows runner: PowerShell takes the encoded arguments,
// and the file goes to the Recycle Bin.
describe.runIf(process.platform === 'win32')('the Recycle Bin, for real', () => {
  it('takes a file of a fixed drive', { timeout: 120_000 }, async () => {
    const item = put(tmpProject(), "it's $HOME `x`.txt", 'bye');
    const bin = await binFor(item);
    expect(bin?.kind).toBe('windows');
    await moveToBin(item, bin!);
    expect(existsSync(item)).toBe(false);
  });

  it('takes a folder when the delete must go to the bin', { timeout: 120_000 }, async () => {
    const root = tmpProject();
    put(root, 'old/deep/a.txt', 'bye');
    await trashItem(path.join(root, 'old'));
    expect(existsSync(path.join(root, 'old'))).toBe(false);
    expect(existsSync(root)).toBe(true);
  });

  // Node makes a literal `...` (through `\\?\`); the shell would read it as its folder.
  it('a literal "..." never takes the chat\'s folder anywhere', { timeout: 120_000 }, async () => {
    const root = tmpProject();
    put(root, 'keep.txt', 'stay');
    mkdirSync(path.join(root, '...'));
    await expect(deletePath(root, '...')).rejects.toMatchObject({ code: FILES_ERRORS.invalidName });
    await expect(deletePath(root, '...', { trash: true })).rejects.toMatchObject({
      code: FILES_ERRORS.invalidName,
    });
    // Straight to the script: it refuses too.
    const bin = {
      kind: 'windows',
      exe: WINDOWS_POWERSHELL(process.env.SystemRoot ?? 'C:\\Windows'),
      path: `${root}\\...`,
      size: 0,
    } as const;
    await expect(moveToBin(path.join(root, '...'), bin)).rejects.toMatchObject({
      code: FILES_ERRORS.trashFailed,
    });
    expect(readFileSync(path.join(root, 'keep.txt'), 'utf8')).toBe('stay');
    expect(existsSync(path.join(root, '...'))).toBe(true);
  });
});

// The real thing, on the macOS runner: NSFileManager through osascript.
describe.runIf(process.platform === 'darwin')('the macOS Trash, for real', () => {
  it('takes a file, with the path as an argument', { timeout: 60_000 }, async () => {
    const item = put(tmpProject(), "it's $HOME `x`.txt", 'bye');
    expect((await binFor(item))?.kind).toBe('mac');
    await trashItem(item);
    expect(existsSync(item)).toBe(false);
  });
});
