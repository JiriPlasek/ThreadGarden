/**
 * `files.delete`: the system's bin, where the machine has one for the item.
 *
 * - **Windows** (and WSL for a Windows drive, `/mnt/<letter>/…`): the Recycle
 *   Bin, through Windows PowerShell by its full path. The path goes to it as
 *   an argument (PowerShell's own encoded argument list), never in the script.
 *   The script calls the shell's delete with every dialog off, after checking
 *   that the bin would keep the item: the shell deletes for good, without a
 *   word, what its bin can't take (a network drive, a bin turned off, an item
 *   larger than the bin holds). Such an item has no bin here.
 * - **macOS:** `~/.Trash`, or another volume's `.Trashes/<uid>` when it has
 *   one. Finder isn't asked: it needs an automation permission.
 * - **Linux:** the freedesktop trash (`$XDG_DATA_HOME/Trash`), only when that
 *   folder is there already (a desktop made it) and on the item's filesystem,
 *   so a headless server never fills a bin nobody empties.
 *
 * No bin: the caller deletes for good, and its confirm said so. A bin that
 * fails is `TRASH_FAILED`, never a permanent delete.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { POWERSHELL as WSL_POWERSHELL_EXE } from '../power/windows-host.js';

export type RunResult = { code: number | null; stdout: string; stderr: string };
export type Run = (file: string, args: string[], o: { timeoutMs: number }) => Promise<RunResult>;

/** Windows PowerShell under `systemRoot` (`C:\Windows`). */
export const WINDOWS_POWERSHELL = (systemRoot: string): string =>
  path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** Windows PowerShell as WSL reaches it. */
export const WSL_POWERSHELL = WSL_POWERSHELL_EXE;

/** Where a deleted item goes. */
export type Bin =
  | { kind: 'freedesktop'; dir: string }
  | { kind: 'mac'; dir: string }
  /** `path`: the item as Windows names it; `size`: its bytes, for the bin's limit. */
  | { kind: 'windows'; exe: string; path: string; size: number };

export type TrashEnv = {
  platform: NodeJS.Platform;
  /** A worker in WSL. */
  host?: 'wsl';
  home: string;
  /** `$XDG_DATA_HOME`, when set. */
  xdgDataHome?: string;
  uid: number;
  /** `%SystemRoot%`. */
  systemRoot: string;
  run: Run;
  now: () => Date;
  /** The device a path is on (the link itself for a link). */
  dev: (p: string) => Promise<number>;
  /** An item's bytes, its folder's contents included (links not followed). */
  sizeOf: (p: string) => Promise<number>;
};

/** A check of the bin answers at once; the recycle of a big folder may take a while. */
const PROBE_TIMEOUT_MS = 60_000;
const RECYCLE_TIMEOUT_MS = 300_000;

const runFile: Run = (file, args, { timeoutMs }) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        if (err.killed) return reject(new Error(`${path.basename(file)} took too long`));
        if (typeof err.code === 'number') return resolve({ code: err.code, stdout, stderr });
        if (err.signal) return resolve({ code: null, stdout, stderr });
        reject(err);
      },
    );
  });

const sizeOf = async (p: string): Promise<number> => {
  const s = await lstat(p);
  if (!s.isDirectory()) return s.size;
  let total = 0;
  for (const name of await readdir(p)) total += await sizeOf(path.join(p, name)).catch(() => 0);
  return total;
};

export const defaultTrashEnv = (): TrashEnv => ({
  platform: process.platform,
  home: os.homedir(),
  ...(process.env.XDG_DATA_HOME ? { xdgDataHome: process.env.XDG_DATA_HOME } : {}),
  uid: process.getuid?.() ?? 0,
  systemRoot: process.env.SystemRoot ?? 'C:\\Windows',
  run: runFile,
  now: () => new Date(),
  dev: async (p) => (await lstat(p)).dev,
  sizeOf,
});

const failed = (why: string): ServiceError =>
  new ServiceError(FILES_ERRORS.trashFailed, `It couldn't go to the bin: ${why}`);

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isDir = async (p: string): Promise<boolean> =>
  (await stat(p).catch(() => null))?.isDirectory() === true;

// ── Windows ────────────────────────────────────────────────────────────────

/**
 * The helper the script compiles: whether the bin takes an item (`Why`: empty
 * when it does) and the shell's delete to the bin with no dialog
 * (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI |
 * FOF_NOCONFIRMMKDIR | FOF_NO_CONNECTED_ELEMENTS).
 */
const RECYCLER_CS = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;
public static class TgRecycler {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Op {
    public IntPtr hwnd; public uint func; public string from; public string to;
    public ushort flags; public int aborted; public IntPtr maps; public string title;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHFileOperationW(ref Op op);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumePathNameW(string path, StringBuilder root, int size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumeNameForVolumeMountPointW(string root, StringBuilder name, int size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern uint GetDriveTypeW(string root);
  public static string Why(string path, long size) {
    var root = new StringBuilder(1024);
    if (!GetVolumePathNameW(path, root, root.Capacity)) return "its drive wasn't found";
    if (GetDriveTypeW(root.ToString()) != 3) return "its drive has no Recycle Bin";
    var name = new StringBuilder(1024);
    if (!GetVolumeNameForVolumeMountPointW(root.ToString(), name, name.Capacity)) return "";
    var n = name.ToString();
    int a = n.IndexOf('{'), b = n.IndexOf('}');
    if (a < 0 || b < a) return "";
    var key = @"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\" + n.Substring(a, b - a + 1);
    using (var k = Registry.CurrentUser.OpenSubKey(key)) {
      if (k == null) return "";
      var nuke = k.GetValue("NukeOnDelete");
      if (nuke is int && (int)nuke != 0) return "the Recycle Bin is off for its drive";
      var max = k.GetValue("MaxCapacity");
      if (max is int && size > (long)(int)max * 1024 * 1024) return "it's larger than the Recycle Bin holds";
    }
    return "";
  }
  public static int Recycle(string path) {
    var op = new Op();
    op.func = 3;
    op.from = path + "\0\0";
    op.flags = 0x40 | 0x10 | 0x4 | 0x400 | 0x200 | 0x2000;
    int r = SHFileOperationW(ref op);
    if (r == 0 && op.aborted != 0) return 1223;
    return r;
  }
}
`;

/**
 * Takes `mode` (`probe` or `recycle`), the item's Windows path and its size as
 * its arguments (`$args`). `probe` writes `bin`, or `none:<why>` for an item
 * the bin wouldn't keep; `recycle` checks the same, then recycles. Exit 3:
 * the bin wouldn't keep it; 4: the shell refused; 1: the script failed.
 */
const RECYCLER_PS = `$ErrorActionPreference = 'Stop'
try {
  $mode = [string]$args[0]; $item = [string]$args[1]; $size = [long]$args[2]
  Add-Type -TypeDefinition @'
${RECYCLER_CS}
'@
  $why = [TgRecycler]::Why($item, $size)
  if ($mode -eq 'probe') {
    if ($why) { [Console]::Out.Write('none:' + $why) } else { [Console]::Out.Write('bin') }
    exit 0
  }
  if ($why) { [Console]::Error.Write($why); exit 3 }
  if (-not (Test-Path -LiteralPath $item)) { [Console]::Error.Write("it isn't there"); exit 4 }
  $r = [TgRecycler]::Recycle($item)
  if ($r -ne 0) { [Console]::Error.Write('Windows answered ' + $r); exit 4 }
  if (Test-Path -LiteralPath $item) { [Console]::Error.Write('it is still there'); exit 4 }
  exit 0
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`;

/** A string in CLIXML: XML-escaped, and every `_` escaped so no `_xHHHH_` is read as a character. */
const clixmlString = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/_/g, '_x005F_');

/**
 * PowerShell's arguments for the recycler: no profile, no prompts, the script
 * and its arguments each encoded (`-EncodedArguments` is the serialized list
 * PowerShell itself passes to a child; it becomes `$args`).
 */
export const powershellArgs = (mode: 'probe' | 'recycle', item: string, size: number): string[] => {
  const list = [mode, item, String(size)].map((a) => `<S>${clixmlString(a)}</S>`).join('');
  const clixml = `<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj RefId="0"><TN RefId="0"><T>System.Collections.ArrayList</T><T>System.Object</T></TN><LST>${list}</LST></Obj></Objs>`;
  return [
    '-NoProfile',
    '-NonInteractive',
    '-NoLogo',
    '-OutputFormat',
    'Text',
    '-EncodedCommand',
    Buffer.from(RECYCLER_PS, 'utf16le').toString('base64'),
    '-EncodedArguments',
    Buffer.from(clixml, 'utf16le').toString('base64'),
  ];
};

/** The readable part of PowerShell's error output. */
const psError = (r: RunResult): string =>
  r.stderr.replace(/\s+/g, ' ').trim() ||
  (r.code === null ? 'PowerShell was stopped' : `PowerShell exited with ${r.code}`);

const windowsBin = async (
  exe: string,
  winPath: string,
  abs: string,
  env: TrashEnv,
): Promise<Bin | null> => {
  // A network share (UNC) has no bin: the shell would delete for good.
  if (winPath.startsWith('\\\\')) return null;
  const size = await env.sizeOf(abs).catch(() => 0);
  let r: RunResult;
  try {
    r = await env.run(exe, powershellArgs('probe', winPath, size), { timeoutMs: PROBE_TIMEOUT_MS });
  } catch (err) {
    throw failed(reason(err));
  }
  if (r.code !== 0) throw failed(psError(r));
  const out = r.stdout.trim();
  if (out === 'bin') return { kind: 'windows', exe, path: winPath, size };
  if (out.startsWith('none:')) return null;
  throw failed(`PowerShell answered "${out.slice(0, 200)}"`);
};

// ── macOS and freedesktop ─────────────────────────────────────────────────

/** `name`, then `name 2`, `name 3`… (before the extension). */
const candidates = function* (name: string): Generator<string> {
  yield name;
  const ext = path.extname(name);
  const stem = ext && ext !== name ? name.slice(0, -ext.length) : name;
  const tail = stem === name ? '' : ext;
  for (let n = 2; n < 10_000; n++) yield `${stem} ${n}${tail}`;
};

const taken = async (p: string): Promise<boolean> => {
  try {
    await lstat(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
};

/** The topmost folder above `abs` still on its device: the volume's root. */
const volumeRoot = async (abs: string, env: TrashEnv): Promise<string> => {
  const dev = await env.dev(abs);
  let at = path.dirname(abs);
  for (;;) {
    const up = path.dirname(at);
    if (up === at || (await env.dev(up).catch(() => -1)) !== dev) return at;
    at = up;
  }
};

const macBin = async (abs: string, env: TrashEnv): Promise<Bin | null> => {
  const dev = await env.dev(abs);
  if ((await env.dev(env.home).catch(() => -1)) === dev) {
    return { kind: 'mac', dir: path.join(env.home, '.Trash') };
  }
  const theirs = path.join(await volumeRoot(abs, env), '.Trashes', String(env.uid));
  return (await isDir(theirs)) ? { kind: 'mac', dir: theirs } : null;
};

const freedesktopDir = (env: TrashEnv): string =>
  env.xdgDataHome && path.isAbsolute(env.xdgDataHome)
    ? path.join(env.xdgDataHome, 'Trash')
    : path.join(env.home, '.local', 'share', 'Trash');

const freedesktopBin = async (abs: string, env: TrashEnv): Promise<Bin | null> => {
  const dir = freedesktopDir(env);
  if (!(await isDir(dir))) return null;
  const [item, trash] = await Promise.all([env.dev(abs), env.dev(dir).catch(() => -1)]);
  return item === trash ? { kind: 'freedesktop', dir } : null;
};

const pad = (n: number): string => String(n).padStart(2, '0');
/** Local time, as the spec has it: `YYYY-MM-DDThh:mm:ss`. */
const deletionDate = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

const toFreedesktop = async (abs: string, dir: string, env: TrashEnv): Promise<void> => {
  const files = path.join(dir, 'files');
  const info = path.join(dir, 'info');
  await mkdir(files, { recursive: true, mode: 0o700 });
  await mkdir(info, { recursive: true, mode: 0o700 });
  const text = `[Trash Info]\nPath=${abs.split('/').map(encodeURIComponent).join('/')}\nDeletionDate=${deletionDate(env.now())}\n`;
  for (const name of candidates(path.basename(abs))) {
    const infoFile = path.join(info, `${name}.trashinfo`);
    // The info file, made exclusively, holds the name (the spec's way).
    let handle;
    try {
      handle = await open(infoFile, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    const target = path.join(files, name);
    try {
      if (await taken(target)) {
        await unlink(infoFile);
        continue;
      }
      await rename(abs, target);
      return;
    } catch (err) {
      await unlink(infoFile).catch(() => {});
      throw err;
    }
  }
  throw new Error('no free name in the trash');
};

const toMacTrash = async (abs: string, dir: string): Promise<void> => {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of candidates(path.basename(abs))) {
    const target = path.join(dir, name);
    if (await taken(target)) continue;
    await rename(abs, target);
    return;
  }
  throw new Error('no free name in the Trash');
};

// ── the bin for an item ────────────────────────────────────────────────────

const withDefaults = (env: Partial<TrashEnv>): TrashEnv => ({ ...defaultTrashEnv(), ...env });

/**
 * Where `abs` goes when deleted: a bin, or null when there is none for it
 * (deleted for good then). Throws `TRASH_FAILED` when a bin there couldn't be
 * asked (Windows).
 */
export const binFor = async (abs: string, given: Partial<TrashEnv> = {}): Promise<Bin | null> => {
  const env = withDefaults(given);
  if (env.platform === 'win32') {
    return windowsBin(WINDOWS_POWERSHELL(env.systemRoot), abs, abs, env);
  }
  if (env.platform === 'darwin') return macBin(abs, env);
  if (env.host === 'wsl' && /^\/mnt\/[A-Za-z]\//.test(abs)) {
    let r: RunResult;
    try {
      r = await env.run('wslpath', ['-w', abs], { timeoutMs: PROBE_TIMEOUT_MS });
    } catch (err) {
      throw failed(reason(err));
    }
    const winPath = r.stdout.trim();
    if (r.code !== 0 || !winPath) throw failed(r.stderr.trim() || "wslpath couldn't name it");
    return windowsBin(WSL_POWERSHELL, winPath, abs, env);
  }
  return freedesktopBin(abs, env);
};

/** Moves `abs` into `bin`; `TRASH_FAILED` when it couldn't (the item stays). */
export const moveToBin = async (
  abs: string,
  bin: Bin,
  given: Partial<TrashEnv> = {},
): Promise<void> => {
  const env = withDefaults(given);
  try {
    if (bin.kind === 'freedesktop') return await toFreedesktop(abs, bin.dir, env);
    if (bin.kind === 'mac') return await toMacTrash(abs, bin.dir);
    const r = await env.run(bin.exe, powershellArgs('recycle', bin.path, bin.size), {
      timeoutMs: RECYCLE_TIMEOUT_MS,
    });
    if (r.code !== 0) throw failed(psError(r));
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw failed(reason(err));
  }
};
