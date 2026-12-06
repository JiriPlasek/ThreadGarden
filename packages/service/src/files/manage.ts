/**
 * `files.rename`, `files.delete` and `files.mkdir` (the `files-manage`
 * capability): the Files tree's actions, inside the chat's folder only.
 *
 * Every path is relative to the chat's folder (`relSegments`). The item acted
 * on is the link itself for a link: its folder is resolved (symlinks too) and
 * must be inside the chat's folder, its own name never followed. The chat's
 * folder itself is never a target (`OUTSIDE_PROJECT`). A rename never
 * overwrites (`EXISTS`), except onto the very same item with another case of
 * its name (Windows, macOS).
 */
import { lstat, mkdir, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { fsFailure, isInside, relSegments } from './project-path.js';
import { binFor, moveToBin, type TrashEnv } from './trash.js';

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

const lstatOf = async (abs: string, rel: string) => {
  try {
    return await lstat(abs);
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
export const renamePath = async (cwd: string, from: string, to: string): Promise<void> => {
  const src = await itemOf(cwd, from);
  const toSegments = segmentsOf(to);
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
  const there = await lstat(dest).catch((err: unknown) => {
    if (code(err) === 'ENOENT') return null;
    throw fsFailure(err, toRel);
  });
  // Something is there: only the same item, its name in another case, may be renamed onto.
  if (there && !(there.dev === before.dev && there.ino === before.ino && caseOnly(src.abs, dest))) {
    throw exists(toRel);
  }
  try {
    await rename(src.abs, dest);
  } catch (err) {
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
  /** A worker in WSL (a Windows drive's item goes to the Recycle Bin). */
  host?: 'wsl';
  /** Tests: the bin's environment. */
  env?: Partial<TrashEnv>;
};

/**
 * Deletes `rel` (a file, or a folder with its contents): to the bin where the
 * machine has one for it (`trashed: true`), else for good. A link goes as the
 * link; on Windows it is removed directly, since the shell's bin may follow a
 * link to a folder.
 */
export const deletePath = async (
  cwd: string,
  rel: string,
  opts: DeleteOptions = {},
): Promise<{ trashed: boolean }> => {
  const item = await itemOf(cwd, rel);
  const st = await lstatOf(item.abs, item.rel);
  const env: Partial<TrashEnv> = { ...(opts.host ? { host: opts.host } : {}), ...opts.env };
  let bin = await binFor(item.abs, env);
  if (bin?.kind === 'windows' && st.isSymbolicLink()) bin = null;
  if (opts.dryRun) return { trashed: bin !== null };
  if (bin) {
    await moveToBin(item.abs, bin, env);
    return { trashed: true };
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
export const makeFolder = async (cwd: string, rel: string): Promise<void> => {
  const segments = segmentsOf(rel);
  const tidy = segments.join('/');
  const root = await rootOf(cwd);
  const { at, rest } = await existingFolder(root, segments.slice(0, -1), tidy);
  if (rest.length === 0) {
    const there = await lstat(path.join(at, segments.at(-1)!)).catch(() => null);
    if (there) throw exists(tidy);
  }
  await makeUnder(root, at, [...rest, segments.at(-1)!], tidy);
};
