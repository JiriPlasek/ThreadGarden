/**
 * `files.list`: a folder of a chat's project, folders first, cut at
 * `FILE_LIST_MAX` entries. Names come from one directory read; only the
 * entries returned are looked at further (size, time, gitignore), so a
 * `node_modules` of 50,000 entries costs a sort, not 50,000 stats.
 */
import type { Dirent } from 'node:fs';
import { lstat, opendir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  FILES_ERRORS,
  FILE_LIST_MAX,
  type FileEntry,
  type FileListing,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { runGit, zFields, type GitRunner } from './git.js';
import { fsFailure, resolveInProject } from './project-path.js';

/** Names read from one folder at most; past it the listing is cut without sorting them all. */
const SCAN_MAX = 100_000;
/** Entries looked at (lstat) at once. */
const STAT_AT_ONCE = 64;
/** Always hidden unless "Show hidden", repository or not. */
const ALWAYS_IGNORED = new Set(['.git', 'node_modules']);

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const byName = (a: string, b: string): number =>
  collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

type Kind = FileEntry['kind'];
const kindOf = (d: Pick<Dirent, 'isSymbolicLink' | 'isDirectory'>): Kind =>
  d.isSymbolicLink() ? 'symlink' : d.isDirectory() ? 'folder' : 'file';

/** Runs `fn` over `items`, `limit` at a time. */
export const mapLimited = async <T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

/**
 * Which of `names` (entries of the folder `dir`) git ignores; none outside a
 * repository, when git is missing, or when it fails or takes too long. A
 * listing doesn't wait long for git: when the files methods' git is busy,
 * the entries come without it (only `.git` and `node_modules` marked).
 */
export const gitIgnored = async (
  dir: string,
  names: readonly string[],
  git: GitRunner = runGit,
): Promise<Set<string>> => {
  if (names.length === 0) return new Set();
  try {
    const out = await git(['check-ignore', '--stdin', '-z'], dir, {
      input: names.map((n) => `${n}\0`).join(''),
      timeoutMs: 5_000,
      waitMs: 500,
    });
    return new Set(zFields(out));
  } catch {
    // Exit 1: nothing ignored; 128: not a repository. Either way, none.
    return new Set();
  }
};

export const listFolder = async (
  cwd: string,
  rel: string,
  opts: { max?: number; git?: GitRunner } = {},
): Promise<FileListing> => {
  const max = opts.max ?? FILE_LIST_MAX;
  const at = await resolveInProject(cwd, rel);
  const info = await stat(at.abs).catch((err: unknown) => {
    throw fsFailure(err, at.rel || "This chat's folder");
  });
  if (!info.isDirectory()) {
    throw new ServiceError(FILES_ERRORS.notAFolder, `${at.rel} is not a folder`);
  }

  const found: { name: string; kind: Kind | null }[] = [];
  let scanTruncated = false;
  try {
    const dir = await opendir(at.abs, { bufferSize: 256 });
    for await (const d of dir) {
      if (found.length >= SCAN_MAX) {
        scanTruncated = true;
        break; // leaving the loop closes the folder
      }
      // Some file systems don't say what an entry is: looked at below.
      const known = d.isFile() || d.isDirectory() || d.isSymbolicLink();
      found.push({ name: d.name, kind: known ? kindOf(d) : null });
    }
  } catch (err) {
    throw fsFailure(err, at.rel || "This chat's folder");
  }
  const unknown = found.filter((f) => f.kind === null);
  await mapLimited(unknown, STAT_AT_ONCE, async (f) => {
    f.kind = await lstat(path.join(at.abs, f.name)).then(kindOf, () => 'file' as const);
  });

  found.sort((a, b) => {
    const fa = a.kind === 'folder' ? 0 : 1;
    const fb = b.kind === 'folder' ? 0 : 1;
    return fa - fb || byName(a.name, b.name);
  });
  const kept = found.slice(0, max);
  const truncated = scanTruncated || found.length > max;

  const entries = await mapLimited(kept, STAT_AT_ONCE, async (f) => {
    // Gone since the folder was read: left out.
    const s = await lstat(path.join(at.abs, f.name)).catch(() => null);
    if (!s) return null;
    const kind = f.kind ?? kindOf(s);
    const entry: FileEntry = {
      name: f.name,
      kind,
      ...(kind === 'file' ? { size: s.size } : {}),
      mtimeMs: s.mtimeMs,
      ignored: ALWAYS_IGNORED.has(f.name),
    };
    return entry;
  });
  const listed = entries.filter((e): e is FileEntry => e !== null);
  const ignored = await gitIgnored(
    at.abs,
    listed.filter((e) => !e.ignored).map((e) => e.name),
    opts.git,
  );
  for (const e of listed) if (ignored.has(e.name)) e.ignored = true;
  return { path: at.rel, entries: listed, truncated };
};
