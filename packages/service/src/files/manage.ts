/**
 * `files.rename`, `files.delete` and `files.mkdir` (the `files-manage`
 * capability): the Files tree's actions, inside the chat's folder only.
 *
 * Every path is relative to the chat's folder (`relSegments`). The item acted
 * on is the link itself for a link: its folder is resolved (symlinks too) and
 * must be inside the chat's folder, its own name never followed. The chat's
 * folder itself is never a target (`OUTSIDE_PROJECT`). A rename never
 * overwrites (`EXISTS`), except onto the very same item with another case of
 * its name (Windows, macOS): a file moves by a hard link that fails when the
 * name is taken. On a Windows disk a new name Windows wouldn't keep as typed
 * is refused (`names.ts`), and so is a delete through such a name.
 */
import { lstat, mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { checkWindowsNames } from './names.js';
import { linkMove } from './no-replace.js';
import { fsFailure, isInside, relSegments } from './project-path.js';
import { binFor, isWindowsItem, moveToBin, trashItem, type TrashEnv } from './trash.js';

/** Where the chat's machine is (tests: another platform). */
export type ManageOptions = {
  platform?: NodeJS.Platform;
  /** A worker in WSL (its `/mnt/<letter>/` folders are on Windows drives). */
  host?: 'wsl';
};

const outside = (): ServiceError =>
  new ServiceError(FILES_ERRORS.outsideProject, "That's outside this chat's folder");
const exists = (rel: string): ServiceError =>
  new ServiceError(FILES_ERRORS.exists, `${rel} already exists`);

const code = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/** The segments of `rel`; the chat's folder itself (none) is refused. */
const segmentsOf = (rel: string): string[] => {
  const segments = relSegments(rel);
  if (segments.length === 0) throw outside();
  return segments;
};

const rootOf = async (cwd: string): Promise<string> => {
  try {
    return await realpath(cwd);
  } catch (err) {
    throw fsFailure(err, "This chat's folder");
  }
};

/** An item to act on: its folder resolved and inside, its own name as given. */
type Item = { abs: string; rel: string; root: string };

const itemOf = async (cwd: string, rel: string): Promise<Item> => {
  const segments = segmentsOf(rel);
  const tidy = segments.join('/');
  const root = await rootOf(cwd);
  let parent: string;
  try {
    parent = await realpath(path.join(root, ...segments.slice(0, -1)));
  } catch (err) {
    throw fsFailure(err, tidy);
  }
  if (!isInside(root, parent)) throw outside();
  return { abs: path.join(parent, segments.at(-1)!), rel: tidy, root };
};

/** Bigint numbers: an inode past 2^53 (some filesystems) still compares exactly. */
const lstatOf = async (abs: string, rel: string) => {
  try {
    return await lstat(abs, { bigint: true });
  } catch (err) {
    throw fsFailure(err, rel);
  }
};

/**
 * The deepest folder along `segments` that is there (its real path, inside
 * `root`), and the parts after it, which aren't.
 */
const existingFolder = async (
  root: string,
  segments: readonly string[],
  rel: string,
): Promise<{ at: string; rest: string[] }> => {
  let at = root;
  let i = 0;
  for (; i < segments.length; i++) {
    const next = path.join(at, segments[i]!);
    try {
      await lstat(next);
    } catch (err) {
      if (code(err) === 'ENOENT') break;
      throw fsFailure(err, rel);
    }
    let real: string;
    try {
      real = await realpath(next);
    } catch (err) {
      throw fsFailure(err, rel);
    }
    if (!isInside(root, real)) throw outside();
    if (!(await stat(real)).isDirectory()) {
      throw new ServiceError(
        FILES_ERRORS.notAFolder,
        `${segments.slice(0, i + 1).join('/')} is not a folder`,
      );
    }
    at = real;
  }
  return { at, rest: segments.slice(i) };
};

/** Makes `rest` under `at` and answers its real path, checked to be inside `root`. */
const makeUnder = async (
  root: string,
  at: string,
  rest: string[],
  rel: string,
): Promise<string> => {
  if (rest.length === 0) return at;
  try {
    await mkdir(path.join(at, ...rest), { recursive: true });
    const real = await realpath(path.join(at, ...rest));
    if (!isInside(root, real)) throw outside();
    return real;
  } catch (err) {
    if (code(err) === 'EEXIST') throw exists(rel);
    throw fsFailure(err, rel);
  }
};

/** Whether `a` and `b` differ only in case. */
const caseOnly = (a: string, b: string): boolean => a !== b && a.toLowerCase() === b.toLowerCase();

/**
 * Renames or moves `from` to `to`, both relative to the chat's folder `cwd`;
 * the folders `to` needs are made. Never overwrites.
 */
export const renamePath = async (
  cwd: string,
  from: string,
  to: string,
  opts: ManageOptions = {},
): Promise<void> => {
  const toSegments = segmentsOf(to);
  // The old name may be one Windows drops (Node made it): renaming it away is how it's fixed.
  checkWindowsNames(toSegments, cwd, opts);
  const src = await itemOf(cwd, from);
  const toRel = toSegments.join('/');
  const before = await lstatOf(src.abs, src.rel);
  const { at, rest } = await existingFolder(src.root, toSegments.slice(0, -1), toRel);
  const name = toSegments.at(-1)!;
  const destParent = path.join(at, ...rest);
  // A folder can't go inside itself.
  if (before.isDirectory() && isInside(src.abs, destParent)) {
    throw new ServiceError(FILES_ERRORS.invalidName, `${src.rel} can't go inside itself`);
  }
  const parent = await makeUnder(src.root, at, rest, toRel);
  const dest = path.join(parent, name);
  const there = await lstat(dest, { bigint: true }).catch((err: unknown) => {
    if (code(err) === 'ENOENT') return null;
    throw fsFailure(err, toRel);
  });
  // Something is there: only the same item, its name in another case, may be renamed onto.
  const sameItem =
    there !== null &&
    there.dev === before.dev &&
    there.ino === before.ino &&
    caseOnly(src.abs, dest);
  if (there && !sameItem) throw exists(toRel);
  try {
    if (before.isFile() && !sameItem) {
      // A hard link fails when the name was taken meanwhile: nothing is overwritten.
      const r = await linkMove(src.abs, dest);
      if (r === 'moved') return;
      if (r === 'exists') throw exists(toRel);
      // No hard links here (another drive, FAT): the look above, then the rename.
    }
    await rename(src.abs, dest);
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    switch (code(err)) {
      case 'EEXIST':
      case 'ENOTEMPTY':
        throw exists(toRel);
      case 'EINVAL':
        throw new ServiceError(FILES_ERRORS.invalidName, `${src.rel} can't go inside itself`);
      case 'EXDEV':
        throw new ServiceError(
          FILES_ERRORS.permission,
          `${src.rel} can't move to ${toRel}: it's on another drive`,
        );
      default:
        throw fsFailure(err, src.rel);
    }
  }
};

export type DeleteOptions = {
  /** Only say where it would go. */
  dryRun?: boolean;
  /**
   * What the confirm promised: `true`, the bin (`TRASH_FAILED` when it can't
   * take the item now, never a delete for good); `false`, for good. Not given
   * (an older app): the bin when there is one, else for good.
   */
  trash?: boolean;
  /** A worker in WSL (a Windows drive's item goes to the Recycle Bin). */
  host?: 'wsl';
  /** Tests: the bin's environment. */
  env?: Partial<TrashEnv>;
};

/**
 * Deletes `rel` (a file, or a folder with its contents): to the bin, or for
 * good (see `trash`). A link goes as the link; on Windows it is removed
 * directly, since the shell's bin may follow a link to a folder. On a Windows
 * disk a path through a name Windows reads differently (`...`, `a.`) is
 * refused: the shell would act on another item.
 */
export const deletePath = async (
  cwd: string,
  rel: string,
  opts: DeleteOptions = {},
): Promise<{ trashed: boolean }> => {
  const env: Partial<TrashEnv> = { ...(opts.host ? { host: opts.host } : {}), ...opts.env };
  checkWindowsNames(segmentsOf(rel), cwd, {
    ...(env.platform ? { platform: env.platform } : {}),
    ...(env.host ? { host: env.host } : {}),
    then: 'Rename it first, then delete it.',
  });
  const item = await itemOf(cwd, rel);
  const st = await lstatOf(item.abs, item.rel);
  const windowsLink = st.isSymbolicLink() && isWindowsItem(item.abs, env);
  if (opts.dryRun) {
    if (windowsLink) return { trashed: false };
    return { trashed: (await binFor(item.abs, env)) !== null };
  }
  if (opts.trash === true) {
    if (windowsLink) {
      throw new ServiceError(
        FILES_ERRORS.trashFailed,
        "It couldn't go to the bin: a link can't go to the Recycle Bin",
      );
    }
    await trashItem(item.abs, env);
    return { trashed: true };
  }
  if (opts.trash === undefined && !windowsLink) {
    const bin = await binFor(item.abs, env);
    if (bin) {
      await moveToBin(item.abs, bin, env);
      return { trashed: true };
    }
  }
  try {
    // `rm` removes a link as the link, never what it points to.
    await rm(item.abs, { recursive: true, force: false, maxRetries: 3 });
  } catch (err) {
    throw fsFailure(err, item.rel);
  }
  return { trashed: false };
};

/** Makes the folder `rel` and its missing parents; `EXISTS` when anything is there. */
export const makeFolder = async (
  cwd: string,
  rel: string,
  opts: ManageOptions = {},
): Promise<void> => {
  const segments = segmentsOf(rel);
  checkWindowsNames(segments, cwd, opts);
  const tidy = segments.join('/');
  const root = await rootOf(cwd);
  const { at, rest } = await existingFolder(root, segments.slice(0, -1), tidy);
  if (rest.length === 0) {
    const there = await lstat(path.join(at, segments.at(-1)!)).catch(() => null);
    if (there) throw exists(tidy);
  }
  await makeUnder(root, at, [...rest, segments.at(-1)!], tidy);
};
