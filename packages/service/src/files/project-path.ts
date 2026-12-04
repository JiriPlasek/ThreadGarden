/**
 * Files in a chat: paths relative to the chat's working folder, checked to
 * stay inside it. Every `files.*` path is `/`-separated with `''` for the
 * folder itself; it is resolved here, symlinks included (realpath), and
 * anything that ends up outside the folder is `OUTSIDE_PROJECT`.
 *
 * Paired devices already run agents on the machine, so this guards against
 * mistakes (a symlink to `~`, a `..` too many), not a new trust boundary.
 */
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';

type PathApi = typeof path.posix;

/** Windows paths: a drive letter (`C:\`, `c:/`) or a UNC share (`\\server\share`). */
const looksWindows = (p: string): boolean => /^[A-Za-z]:([\\/]|$)/.test(p) || /^\\\\/.test(p);

/** Whether paths compare without case where `platform` keeps them (Windows, macOS). */
const foldsCase = (platform: NodeJS.Platform): boolean =>
  platform === 'win32' || platform === 'darwin';

/**
 * Whether `target` is `root` or inside it. Both are absolute and already
 * resolved; on Windows either separator and any case match, on macOS any
 * case (its disks usually ignore case), elsewhere the exact path.
 */
export const isInside = (
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean => {
  const api: PathApi = platform === 'win32' ? path.win32 : path.posix;
  const fold = (p: string): string => {
    const n = api.normalize(p);
    return foldsCase(platform) ? n.toLowerCase() : n;
  };
  const r = fold(root);
  const t = fold(target);
  if (t === r) return true;
  return t.startsWith(r.endsWith(api.sep) ? r : r + api.sep);
};

/** A `ServiceError` for a failed file system call, by its code. */
export const fsFailure = (err: unknown, what: string): ServiceError => {
  if (err instanceof ServiceError) return err;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
    case 'ELOOP':
    case 'ENAMETOOLONG':
      return new ServiceError(FILES_ERRORS.notFound, `${what} doesn't exist`);
    case 'EACCES':
    case 'EPERM':
    case 'EBUSY':
      return new ServiceError(FILES_ERRORS.permission, `No permission for ${what}`);
    case 'EISDIR':
      return new ServiceError(FILES_ERRORS.notAFile, `${what} is a folder`);
    default:
      throw err;
  }
};

const outside = (): ServiceError =>
  new ServiceError(FILES_ERRORS.outsideProject, "That's outside this chat's folder");

/**
 * The segments of a relative `files.*` path, with `.` and `..` worked out.
 * Absolute paths, a NUL and a `..` that leaves the folder are refused. On
 * Windows a backslash separates too (it can't be part of a name there).
 */
export const relSegments = (
  rel: string,
  platform: NodeJS.Platform = process.platform,
): string[] => {
  if (rel.includes('\0')) throw outside();
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) throw outside();
  const parts = rel.split(platform === 'win32' ? /[\\/]/ : '/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) throw outside();
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out;
};

export type ProjectPath = {
  /** The real path (symlinks resolved): where reads and writes go. */
  abs: string;
  /** The path asked for, tidied: `/`-separated, relative to the folder. */
  rel: string;
  /** False only with `allowMissing`, for a file that isn't there (yet). */
  exists: boolean;
  /** The chat folder's real path. */
  root: string;
};

/**
 * Resolves `rel` inside the chat folder `cwd` (symlinks too). Throws
 * `OUTSIDE_PROJECT` when the result is outside the folder's real path,
 * `NOT_FOUND` when it doesn't exist (with `allowMissing`: when its folder
 * doesn't), `PERMISSION` when it can't be looked at.
 */
export const resolveInProject = async (
  cwd: string,
  rel: string,
  opts: { allowMissing?: boolean; platform?: NodeJS.Platform } = {},
): Promise<ProjectPath> => {
  const platform = opts.platform ?? process.platform;
  const segments = relSegments(rel, platform);
  const tidy = segments.join('/');
  let root: string;
  try {
    root = await realpath(cwd);
  } catch (err) {
    throw fsFailure(err, "This chat's folder");
  }
  if (segments.length === 0) return { abs: root, rel: '', exists: true, root };
  const lexical = path.join(root, ...segments);
  try {
    const real = await realpath(lexical);
    if (!isInside(root, real, platform)) throw outside();
    return { abs: real, rel: tidy, exists: true, root };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!opts.allowMissing || (code !== 'ENOENT' && code !== 'ENOTDIR')) {
      throw fsFailure(err, tidy);
    }
  }
  // Only the last part may be missing: its folder must be there, and inside.
  let parent: string;
  try {
    parent = await realpath(path.dirname(lexical));
  } catch (err) {
    throw fsFailure(err, tidy);
  }
  if (!isInside(root, parent, platform)) throw outside();
  const abs = path.join(parent, segments.at(-1)!);
  // A dangling symlink: replaced by a save (a rename never follows it), never followed.
  const link = await lstat(abs).catch(() => null);
  return { abs, rel: tidy, exists: link !== null && !link.isSymbolicLink(), root };
};

/**
 * The project-relative path (`/`-separated) of a path an agent recorded in
 * its transcript (`file_path`, a Codex patch's `path`), or null when it isn't
 * a file inside one of `roots` (the chat's folder by its several names: as
 * given, its real path, the folder its transcript recorded). Recorded paths
 * may be Windows or POSIX whatever this machine is (a moved chat).
 */
export const transcriptRel = (
  recorded: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | null => {
  if (!recorded || recorded.includes('\0')) return null;
  for (const root of roots) {
    if (!root) continue;
    const win = looksWindows(root);
    const api: PathApi = win ? path.win32 : path.posix;
    const absolute = looksWindows(recorded) || /^[\\/]/.test(recorded);
    // A path of the other kind (C:\… against /home/…) can't be inside this root.
    if (absolute && looksWindows(recorded) !== win) continue;
    const abs = api.normalize(absolute ? recorded : api.join(root, recorded));
    const cmp: NodeJS.Platform = win ? 'win32' : platform === 'win32' ? 'linux' : platform;
    const r = api.normalize(root);
    if (!isInside(r, abs, cmp)) continue;
    const rest = abs.slice(r.length).replace(win ? /^[\\/]+/ : /^\/+/, '');
    if (rest === '') return null;
    return win ? rest.split(/[\\/]/).join('/') : rest;
  }
  return null;
};
