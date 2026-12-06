/**
 * `files.delete`: the system's bin, where the machine has one for the item.
 *
 * - **Windows** (and WSL for a Windows drive, `/mnt/<letter>/…`): the Recycle
 *   Bin, through Windows PowerShell by its full path. The path goes to it as
 *   an argument (PowerShell's own encoded argument list), never in the script,
 *   and a path Windows would read differently (`GetFullPath` changes it) is
 *   refused. The script deletes with `IFileOperation`, every dialog off and
 *   recycling asked for; a progress sink aborts the delete of any item the
 *   shell would not recycle, so nothing is ever deleted for good by it. The
 *   dry run first asks whether the bin would keep the item (a network drive,
 *   a bin turned off by its setting or a policy, an item larger than the bin
 *   holds have none; a drive whose bin can't be told is tried, the sink
 *   keeping it a recycle).
 * - **macOS:** the Trash, through `NSFileManager trashItemAtURL` in a JXA
 *   script run by `/usr/bin/osascript` (the path an argument of `run(argv)`):
 *   it puts the item in the right volume's Trash, with Put Back, and needs no
 *   access to `~/.Trash` itself (Full Disk Access). The dry run guesses: the
 *   home volume, or a volume with a `.Trashes/<uid>`.
 * - **Linux:** the freedesktop trash (`$XDG_DATA_HOME/Trash`), only when that
 *   folder is there already (a desktop made it) and on the item's filesystem,
 *   so a headless server never fills a bin nobody empties.
 *
 * A link never goes to a bin (macOS's Trash and Windows' shell may follow one
 * to a folder): `TRASH_FAILED`, the caller removes it as the link. A bin that
 * fails is `TRASH_FAILED`; the bin never deletes for good.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { POWERSHELL as WSL_POWERSHELL_EXE } from '../power/windows-host.js';
import { linkMove } from './no-replace.js';

export type RunResult = { code: number | null; stdout: string; stderr: string };
export type Run = (file: string, args: string[], o: { timeoutMs: number }) => Promise<RunResult>;

/** Windows PowerShell under `systemRoot` (`C:\Windows`). */
export const WINDOWS_POWERSHELL = (systemRoot: string): string =>
  path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
/** Windows PowerShell as WSL reaches it. */
export const WSL_POWERSHELL = WSL_POWERSHELL_EXE;
/** macOS's script runner, by its full path. */
export const OSASCRIPT = '/usr/bin/osascript';

/** Where a deleted item goes. */
export type Bin =
  | { kind: 'freedesktop'; dir: string }
  /** `dir`: the dry run's guess of the Trash; the system picks the real one. */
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

/** Why a link isn't sent to a bin: one may follow it to a folder outside. */
export const LINK = "a link can't go to the bin";

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isDir = async (p: string): Promise<boolean> =>
  (await stat(p).catch(() => null))?.isDirectory() === true;

const gone = async (p: string): Promise<boolean> =>
  lstat(p).then(
    () => false,
    (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT',
  );

// ── Windows ────────────────────────────────────────────────────────────────

/**
 * The helper the script compiles. `Why`: why the bin wouldn't keep an item,
 * empty when it would; a bin that can't be read counts as none. `Recycle`:
 * `IFileOperation` with FOFX_RECYCLEONDELETE | FOF_ALLOWUNDO, no UI at all
 * (FOF_NO_UI) and FOF_NO_CONNECTED_ELEMENTS, its progress sink aborting the
 * delete of any item the shell isn't recycling (`PreDeleteItem` without
 * TSF_DELETE_RECYCLE_IF_POSSIBLE). 0: recycled; 1: the bin wouldn't take it;
 * 2: failed (`Detail` says how).
 */
const RECYCLER_CS = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;

[ComImport, Guid("947aab5f-0a5c-4c13-b4d6-4bf7836fc9f8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ITgFileOperation {
  [PreserveSig] int Advise(ITgProgressSink sink, out uint cookie);
  [PreserveSig] int Unadvise(uint cookie);
  [PreserveSig] int SetOperationFlags(uint flags);
  [PreserveSig] int SetProgressMessage([MarshalAs(UnmanagedType.LPWStr)] string message);
  [PreserveSig] int SetProgressDialog(IntPtr dialog);
  [PreserveSig] int SetProperties(IntPtr properties);
  [PreserveSig] int SetOwnerWindow(IntPtr hwnd);
  [PreserveSig] int ApplyPropertiesToItem(IntPtr item);
  [PreserveSig] int ApplyPropertiesToItems(IntPtr items);
  [PreserveSig] int RenameItem(IntPtr item, [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr sink);
  [PreserveSig] int RenameItems(IntPtr items, [MarshalAs(UnmanagedType.LPWStr)] string name);
  [PreserveSig] int MoveItem(IntPtr item, IntPtr folder, [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr sink);
  [PreserveSig] int MoveItems(IntPtr items, IntPtr folder);
  [PreserveSig] int CopyItem(IntPtr item, IntPtr folder, [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr sink);
  [PreserveSig] int CopyItems(IntPtr items, IntPtr folder);
  [PreserveSig] int DeleteItem(IntPtr item, IntPtr sink);
  [PreserveSig] int DeleteItems(IntPtr items);
  [PreserveSig] int NewItem(IntPtr folder, uint attributes, [MarshalAs(UnmanagedType.LPWStr)] string name, [MarshalAs(UnmanagedType.LPWStr)] string template, IntPtr sink);
  [PreserveSig] int PerformOperations();
  [PreserveSig] int GetAnyOperationsAborted([MarshalAs(UnmanagedType.Bool)] out bool aborted);
}

[ComImport, Guid("04b0f1a7-9490-44bc-96e1-4296a31252e2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ITgProgressSink {
  [PreserveSig] int StartOperations();
  [PreserveSig] int FinishOperations(int hr);
  [PreserveSig] int PreRenameItem(uint flags, IntPtr item, IntPtr name);
  [PreserveSig] int PostRenameItem(uint flags, IntPtr item, IntPtr name, int hr, IntPtr created);
  [PreserveSig] int PreMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name);
  [PreserveSig] int PostMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int hr, IntPtr created);
  [PreserveSig] int PreCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name);
  [PreserveSig] int PostCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int hr, IntPtr created);
  [PreserveSig] int PreDeleteItem(uint flags, IntPtr item);
  [PreserveSig] int PostDeleteItem(uint flags, IntPtr item, int hr, IntPtr created);
  [PreserveSig] int PreNewItem(uint flags, IntPtr folder, IntPtr name);
  [PreserveSig] int PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attributes, int hr, IntPtr created);
  [PreserveSig] int UpdateProgress(uint total, uint done);
  [PreserveSig] int ResetTimer();
  [PreserveSig] int PauseTimer();
  [PreserveSig] int ResumeTimer();
}

[ComVisible(true)]
public class TgRecycleOnly : ITgProgressSink {
  public bool Refused;
  public int Failed;
  const int E_ABORT = unchecked((int)0x80004004);
  const uint TSF_DELETE_RECYCLE_IF_POSSIBLE = 0x80;
  public int PreDeleteItem(uint flags, IntPtr item) {
    if ((flags & TSF_DELETE_RECYCLE_IF_POSSIBLE) != 0) return 0;
    Refused = true;
    return E_ABORT;
  }
  public int PostDeleteItem(uint flags, IntPtr item, int hr, IntPtr created) {
    if (hr < 0 && Failed == 0) Failed = hr;
    return 0;
  }
  public int StartOperations() { return 0; }
  public int FinishOperations(int hr) { return 0; }
  public int PreRenameItem(uint flags, IntPtr item, IntPtr name) { return 0; }
  public int PostRenameItem(uint flags, IntPtr item, IntPtr name, int hr, IntPtr created) { return 0; }
  public int PreMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name) { return 0; }
  public int PostMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int hr, IntPtr created) { return 0; }
  public int PreCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name) { return 0; }
  public int PostCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int hr, IntPtr created) { return 0; }
  public int PreNewItem(uint flags, IntPtr folder, IntPtr name) { return 0; }
  public int PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attributes, int hr, IntPtr created) { return 0; }
  public int UpdateProgress(uint total, uint done) { return 0; }
  public int ResetTimer() { return 0; }
  public int PauseTimer() { return 0; }
  public int ResumeTimer() { return 0; }
}

public static class TgRecycler {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumePathNameW(string path, StringBuilder root, int size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetVolumeNameForVolumeMountPointW(string root, StringBuilder name, int size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern uint GetDriveTypeW(string root);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHCreateItemFromParsingName(string path, IntPtr bc, ref Guid riid, out IntPtr item);

  public static string Detail = "";

  static bool PolicyOff() {
    foreach (var hive in new[] { Registry.CurrentUser, Registry.LocalMachine }) {
      using (var k = hive.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer")) {
        if (k == null) continue;
        var v = k.GetValue("NoRecycleFiles");
        if (v is int && (int)v != 0) return true;
      }
    }
    return false;
  }

  public static string Why(string path, long size) {
    if (PolicyOff()) return "the Recycle Bin is turned off by a policy";
    var root = new StringBuilder(1024);
    if (!GetVolumePathNameW(path, root, root.Capacity)) return "its drive wasn't found";
    if (GetDriveTypeW(root.ToString()) != 3) return "its drive has no Recycle Bin";
    // Can't tell (no volume name, no key for it): the bin is tried, and the sink keeps it a recycle.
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
    var shellItem = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
    IntPtr item;
    int hr = SHCreateItemFromParsingName(path, IntPtr.Zero, ref shellItem, out item);
    if (hr < 0) { Detail = "Windows couldn't find it (0x" + hr.ToString("X8") + ")"; return 2; }
    try {
      var op = (ITgFileOperation)Activator.CreateInstance(
        Type.GetTypeFromCLSID(new Guid("3ad05575-8857-4850-9277-11b85bdb8e09")));
      var sink = new TgRecycleOnly();
      uint cookie;
      hr = op.Advise(sink, out cookie);
      if (hr < 0) { Detail = "Windows answered 0x" + hr.ToString("X8"); return 2; }
      // FOF_ALLOWUNDO | FOF_NO_UI | FOF_NO_CONNECTED_ELEMENTS | FOFX_RECYCLEONDELETE
      hr = op.SetOperationFlags(0x40 | 0x614 | 0x2000 | 0x80000);
      if (hr >= 0) hr = op.DeleteItem(item, IntPtr.Zero);
      if (hr >= 0) hr = op.PerformOperations();
      op.Unadvise(cookie);
      if (sink.Refused) { Detail = "the Recycle Bin can't take it"; return 1; }
      if (hr >= 0 && sink.Failed < 0) hr = sink.Failed;
      bool aborted;
      if (hr >= 0 && op.GetAnyOperationsAborted(out aborted) >= 0 && aborted) {
        Detail = "Windows stopped it"; return 2;
      }
      if (hr < 0) { Detail = "Windows answered 0x" + hr.ToString("X8"); return 2; }
      return 0;
    } finally {
      Marshal.Release(item);
    }
  }
}
`;

/**
 * Takes `mode` (`probe` or `recycle`), the item's Windows path and its size as
 * its arguments (`$args`). `probe` writes `bin`, or `none:<why>` for an item
 * the bin wouldn't keep; `recycle` checks the same, then recycles. Exit 3:
 * the bin wouldn't keep it (or Windows would read the path as another
 * item); 4: Windows refused; 1: the script failed.
 */
export const RECYCLER_PS = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $mode = [string]$args[0]; $item = [string]$args[1]; $size = [long]$args[2]
  if ([IO.Path]::GetFullPath($item) -cne $item) {
    [Console]::Error.Write("Windows would read its name as another item's"); exit 3
  }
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
  if ($r -eq 1) { [Console]::Error.Write([TgRecycler]::Detail); exit 3 }
  if ($r -ne 0) { [Console]::Error.Write([TgRecycler]::Detail); exit 4 }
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
 * PowerShell's arguments for the recycler: no profile, no prompts, one
 * apartment thread (the shell's COM objects need it), the script and its
 * arguments each encoded (`-EncodedArguments` is the serialized list
 * PowerShell itself passes to a child; it becomes `$args`). `script`: tests.
 */
export const powershellArgs = (
  mode: 'probe' | 'recycle',
  item: string,
  size: number,
  script = RECYCLER_PS,
): string[] => {
  const list = [mode, item, String(size)].map((a) => `<S>${clixmlString(a)}</S>`).join('');
  const clixml = `<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj RefId="0"><TN RefId="0"><T>System.Collections.ArrayList</T><T>System.Object</T></TN><LST>${list}</LST></Obj></Objs>`;
  return [
    '-NoProfile',
    '-NonInteractive',
    '-NoLogo',
    '-Sta',
    '-OutputFormat',
    'Text',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
    '-EncodedArguments',
    Buffer.from(clixml, 'utf16le').toString('base64'),
  ];
};

/**
 * The readable part of PowerShell's error output, without the CLIXML it may
 * wrap around it (`#< CLIXML`, then `<Objs …>` records such as progress).
 */
export const psError = (r: RunResult): string =>
  r.stderr
    .replace(/#< CLIXML/g, '')
    .replace(/<Objs[\s\S]*?<\/Objs>/g, '')
    .replace(/\s+/g, ' ')
    .trim() || (r.code === null ? 'PowerShell was stopped' : `PowerShell exited with ${r.code}`);

/** Whether `abs` goes to the Windows Recycle Bin (Windows, or WSL on a Windows drive). */
export const isWindowsItem = (abs: string, given: Partial<TrashEnv> = {}): boolean => {
  const env = withDefaults(given);
  return env.platform === 'win32' || (env.host === 'wsl' && /^\/mnt\/[A-Za-z]\//.test(abs));
};

/** The Recycle Bin's call for `abs`: PowerShell, the item as Windows names it, its size. */
const windowsTarget = async (
  abs: string,
  env: TrashEnv,
): Promise<{ kind: 'windows'; exe: string; path: string; size: number }> => {
  let exe = WINDOWS_POWERSHELL(env.systemRoot);
  let winPath = abs;
  if (env.platform !== 'win32') {
    let r: RunResult;
    try {
      r = await env.run('wslpath', ['-w', abs], { timeoutMs: PROBE_TIMEOUT_MS });
    } catch (err) {
      throw failed(reason(err));
    }
    winPath = r.stdout.trim();
    if (r.code !== 0 || !winPath) throw failed(r.stderr.trim() || "wslpath couldn't name it");
    exe = WSL_POWERSHELL;
  }
  const size = await env.sizeOf(abs).catch(() => 0);
  return { kind: 'windows', exe, path: winPath, size };
};

const windowsBin = async (abs: string, env: TrashEnv): Promise<Bin | null> => {
  const target = await windowsTarget(abs, env);
  // A network share (UNC) has no bin: the shell would delete for good.
  if (target.path.startsWith('\\\\')) return null;
  let r: RunResult;
  try {
    r = await env.run(target.exe, powershellArgs('probe', target.path, target.size), {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch (err) {
    throw failed(reason(err));
  }
  if (r.code !== 0) throw failed(psError(r));
  const out = r.stdout.trim();
  if (out === 'bin') return target;
  if (out.startsWith('none:')) return null;
  throw failed(`PowerShell answered "${out.slice(0, 200)}"`);
};

const toRecycleBin = async (
  bin: { exe: string; path: string; size: number },
  env: TrashEnv,
): Promise<void> => {
  if (bin.path.startsWith('\\\\')) throw failed('its drive has no Recycle Bin');
  const r = await env.run(bin.exe, powershellArgs('recycle', bin.path, bin.size), {
    timeoutMs: RECYCLE_TIMEOUT_MS,
  });
  if (r.code !== 0) throw failed(psError(r));
};

// ── macOS ──────────────────────────────────────────────────────────────────

/**
 * `run(argv)`: the item's path is `argv[0]`, never in the script's text;
 * `argv[1]` says whether it's a folder, so nothing is guessed from the disk.
 */
const MAC_TRASH_JS = `ObjC.import('Foundation');
function run(argv) {
  var url = $.NSURL.fileURLWithPathIsDirectory(argv[0], argv[1] === 'folder');
  var moved = Ref();
  var error = Ref();
  var ok = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, moved, error);
  if (!ok) {
    var e = error[0];
    throw new Error(e && e.localizedDescription ? e.localizedDescription.js : 'the Trash refused it');
  }
  return 'ok';
}`;

/** osascript's arguments: the JXA script, then the item's path and kind for `run(argv)`. */
export const osascriptArgs = (abs: string, folder: boolean): string[] => [
  '-l',
  'JavaScript',
  '-e',
  MAC_TRASH_JS,
  abs,
  folder ? 'folder' : 'file',
];

/** The readable part of osascript's error (`…: execution error: Error: <why> (-2700)`). */
const osaError = (r: RunResult): string => {
  const text = r.stderr.replace(/\s+/g, ' ').trim();
  const m = /execution error: (?:Error: )?(.*?)(?: \(-?\d+\))?$/.exec(text);
  return (
    m?.[1] ||
    text ||
    (r.code === null ? 'osascript was stopped' : `osascript exited with ${r.code}`)
  );
};

const toMacTrash = async (abs: string, env: TrashEnv, folder: boolean): Promise<void> => {
  const r = await env.run(OSASCRIPT, osascriptArgs(abs, folder), {
    timeoutMs: RECYCLE_TIMEOUT_MS,
  });
  if (r.code !== 0) throw failed(osaError(r));
  if (!(await gone(abs))) throw failed('it is still there');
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

// ── freedesktop ────────────────────────────────────────────────────────────

/** `name`, then `name 2`, `name 3`… (before the extension). */
const candidates = function* (name: string): Generator<string> {
  yield name;
  const ext = path.extname(name);
  const stem = ext && ext !== name ? name.slice(0, -ext.length) : name;
  const tail = stem === name ? '' : ext;
  for (let n = 2; n < 10_000; n++) yield `${stem} ${n}${tail}`;
};

const taken = async (p: string): Promise<boolean> => !(await gone(p));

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

/** Moves `abs` to `target`, never over an item there: `false` when the name is taken. */
const moveInto = async (abs: string, target: string): Promise<boolean> => {
  if ((await lstat(abs)).isFile()) {
    const r = await linkMove(abs, target);
    if (r === 'moved') return true;
    if (r === 'exists') return false;
  }
  // A folder, a link, or no hard links here: look, then move.
  if (await taken(target)) return false;
  await rename(abs, target);
  return true;
};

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
    } catch (err) {
      // Half written: it would name an item that isn't in the trash.
      await handle.close().catch(() => {});
      await unlink(infoFile).catch(() => {});
      throw err;
    }
    await handle.close();
    try {
      if (await moveInto(abs, path.join(files, name))) return;
      await unlink(infoFile);
    } catch (err) {
      await unlink(infoFile).catch(() => {});
      throw err;
    }
  }
  throw new Error('no free name in the trash');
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
  if (isWindowsItem(abs, env)) return windowsBin(abs, env);
  if (env.platform === 'darwin') return macBin(abs, env);
  return freedesktopBin(abs, env);
};

/** Moves `abs` into `bin`; `TRASH_FAILED` when it couldn't (the item stays). */
export const moveToBin = async (
  abs: string,
  bin: Bin,
  given: Partial<TrashEnv> = {},
): Promise<void> => {
  const env = withDefaults(given);
  // The item itself, never followed (a fake path in tests: none).
  const st = await lstat(abs).catch(() => null);
  if (st?.isSymbolicLink()) throw failed(LINK);
  try {
    if (bin.kind === 'freedesktop') return await toFreedesktop(abs, bin.dir, env);
    if (bin.kind === 'mac') return await toMacTrash(abs, env, st?.isDirectory() === true);
    return await toRecycleBin(bin, env);
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw failed(reason(err));
  }
};

/**
 * Moves `abs` to the bin, which must take it: `TRASH_FAILED` when there is
 * none for it now, or it refuses. On Windows the recycle checks the bin
 * itself, so no separate check runs first.
 */
export const trashItem = async (abs: string, given: Partial<TrashEnv> = {}): Promise<void> => {
  const env = withDefaults(given);
  if ((await lstat(abs).catch(() => null))?.isSymbolicLink()) throw failed(LINK);
  if (isWindowsItem(abs, env)) return moveToBin(abs, await windowsTarget(abs, env), env);
  const bin = await binFor(abs, env);
  if (!bin) throw failed('this machine has no bin for it now');
  return moveToBin(abs, bin, env);
};
