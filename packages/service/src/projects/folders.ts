import { mkdir, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { ProjectNameSchema, type FolderEntry, type FolderListing } from '@threadgarden/protocol';
import { ServiceError } from '../server/router.js';

const MAX_COMPLETIONS = 50;

/** `~` and `~/x` become absolute; anything else is returned unchanged. */
export const expandHome = (p: string, home: string = homedir()): string => {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
};

/** Windows device names: `nul` or `con.txt` there is the device, not a folder. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Why `name` can't be a folder Threadgarden makes, null when it can: the protocol's name rule,
 * and on Windows no device names. `platform` is a seam for tests.
 */
export const nameRefusal = (
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | null => {
  if (!ProjectNameSchema.safeParse(name).success) {
    return 'Use letters, digits, dots, dashes and underscores only';
  }
  if (platform === 'win32' && WINDOWS_DEVICE.test(name)) return `${name} is reserved on Windows`;
  return null;
};

export const validName = (name: string, platform: NodeJS.Platform = process.platform): boolean =>
  nameRefusal(name, platform) === null;

const absolute = (p: string, home?: string): string => {
  const expanded = expandHome(p, home);
  if (!path.isAbsolute(expanded)) {
    throw new ServiceError('NOT_FOUND', 'Type a full path, or start with ~');
  }
  return expanded;
};

/** A disk error as a short plain sentence (what the folder browser shows). */
export const fsError = (err: unknown): ServiceError => {
  const code = (err as NodeJS.ErrnoException).code;
  switch (code) {
    case 'ENOENT':
      return new ServiceError('NOT_FOUND', 'No such folder');
    case 'ENOTDIR':
      return new ServiceError('NOT_A_FOLDER', 'Not a folder');
    case 'EACCES':
    case 'EPERM':
      return new ServiceError('PERMISSION', 'Permission denied');
    case 'ELOOP':
      return new ServiceError('NOT_FOUND', 'That path links back to itself');
    case 'ENAMETOOLONG':
      return new ServiceError('NOT_FOUND', 'That path is too long');
    case 'ENOSPC':
      return new ServiceError('NOT_FOUND', 'The disk is full');
    case 'EROFS':
      return new ServiceError('PERMISSION', 'The disk is read-only');
    case 'EIO':
      return new ServiceError('NOT_FOUND', 'The disk could not be read');
    case 'EMFILE':
    case 'ENFILE':
      return new ServiceError('NOT_FOUND', 'Too many files are open on that machine');
    default:
      return new ServiceError('NOT_FOUND', 'That folder could not be opened');
  }
};

const exists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

/** Sub-folders of `dir` (hidden ones only on request), sorted by name. */
const childFolders = async (dir: string, withHidden: boolean): Promise<FolderEntry[]> => {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    throw fsError(err);
  }
  const visible = entries.filter((e) => withHidden || !e.name.startsWith('.'));
  // A link counts when it points at a folder (stat follows it); broken and looping ones don't.
  // Each listing is one level, so a link back up the tree never loops.
  const isFolder = async (e: (typeof entries)[number]): Promise<boolean> => {
    if (e.isDirectory()) return true;
    if (!e.isSymbolicLink()) return false;
    try {
      return (await stat(path.join(dir, e.name))).isDirectory();
    } catch {
      return false;
    }
  };
  const kept = await Promise.all(visible.map(isFolder));
  const dirs = visible.filter((_, i) => kept[i]).sort((a, b) => a.name.localeCompare(b.name));
  return Promise.all(
    dirs.map(async (e) => {
      const full = path.join(dir, e.name);
      return { name: e.name, path: full, git: await exists(path.join(full, '.git')) };
    }),
  );
};

export const listFolders = async (p: string, home?: string): Promise<FolderListing> => {
  const dir = path.resolve(absolute(p, home));
  const folders = await childFolders(dir, false);
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? null : parent, folders };
};

export const completeFolder = async (partial: string, home?: string): Promise<string[]> => {
  // Decided on what was typed: expanding `~/` drops its separator.
  const endsWithSep = partial.endsWith('/') || (path.sep === '\\' && partial.endsWith('\\'));
  const resolved = path.resolve(absolute(partial, home));
  const dir = endsWithSep ? resolved : path.dirname(resolved);
  const prefix = endsWithSep ? '' : path.basename(resolved);
  const fold = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
  const folders = await childFolders(dir, prefix.startsWith('.'));
  return folders
    .filter((f) => fold(f.name).startsWith(fold(prefix)))
    .slice(0, MAX_COMPLETIONS)
    .map((f) => f.path);
};

export const makeFolder = async (parent: string, name: string, home?: string): Promise<string> => {
  const refused = nameRefusal(name);
  if (refused) throw new ServiceError('INVALID_NAME', refused);
  const target = path.join(absolute(parent, home), name);
  try {
    await mkdir(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ServiceError('EXISTS', 'A folder with that name already exists');
    }
    throw fsError(err);
  }
  return target;
};

/** `p` is `dir` or inside it (case-insensitive on Windows, as `path.relative` is there). */
const isInside = (dir: string, p: string): boolean => {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  // `..foo` is a folder inside `dir`; only `..` and `../…` step out of it.
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  return !outside;
};

const isFolder = (p: string): Promise<boolean> =>
  stat(p).then(
    (s) => s.isDirectory(),
    () => false,
  );

/**
 * Why a chat moved here can't live in `cwd` (it throws): a path that isn't
 * full, or one in Claude Code's own config dir (`claudeConfigDir`).
 */
export const refuseChatFolder = (cwd: string, claudeConfigDir: string): void => {
  if (!path.isAbsolute(cwd)) {
    throw new ServiceError('INVALID_PARAMS', 'The folder must be a full path');
  }
  if (isInside(claudeConfigDir, cwd)) {
    throw new ServiceError('INVALID_PARAMS', "A chat can't live in Claude Code's own folder");
  }
};

/**
 * A chat moved here into `cwd`: makes that folder, empty, when it is missing
 * (with its missing parents). Claude Code starts in it, so it must exist;
 * Claude then clones the repo into it. An existing folder is never touched;
 * a file there is refused (`NOT_A_FOLDER`). Nothing is ever made in Claude
 * Code's own config dir (`refuseChatFolder`). `folderExists` is a seam: the
 * mock service's folders are not on disk.
 */
export const makeChatFolder = async (
  cwd: string,
  claudeConfigDir: string,
  folderExists: (p: string) => Promise<boolean> = isFolder,
): Promise<void> => {
  refuseChatFolder(cwd, claudeConfigDir);
  if (await folderExists(cwd)) return;
  try {
    await mkdir(cwd, { recursive: true });
  } catch (err) {
    // `mkdir` finds something that is not a folder there: a file.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ServiceError('NOT_A_FOLDER', `${cwd} is a file, not a folder`);
    }
    throw fsError(err);
  }
};
