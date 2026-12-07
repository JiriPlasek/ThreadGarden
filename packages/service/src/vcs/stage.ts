/**
 * `git.stage`, `git.unstage`, `git.discard` and `git.applyHunk`: writes, one
 * at a time per repository. Paths go to git on stdin
 * (`--pathspec-from-file=- --pathspec-file-nul`), read literally.
 *
 * - Stage is `git add -A` (a deleted file's removal too); unstage is
 *   `git reset -q` of the paths (back to HEAD, or out of the index with no
 *   commits yet). A renamed entry's path brings its `orig` along.
 * - Discard puts a tracked file back to its staged version
 *   (`git restore --worktree`), and sends an untracked one where
 *   `files.delete` would (`deletePath`: the bin, `TRASH_FAILED`, or for good
 *   only when the confirm said so). Untracked files go first, so a bin that
 *   refuses leaves every file as it was. Only paths inside the chat's folder
 *   (`OUTSIDE_PROJECT`), and only ones status lists or git tracks.
 * - A hunk is applied from the service's own fresh diff (`git apply`, its
 *   bytes as git wrote them); no hunk with the id, or a patch that no longer
 *   applies, is `STALE`.
 */
import { GIT_ERRORS, type GitHunkId } from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { GitError, zFields } from '../files/git.js';
import { deletePath } from '../files/manage.js';
import type { TrashEnv } from '../files/trash.js';
import { freshDiff, pathInfo, type FreshDiff } from './diff.js';
import { failure, nulList, refuseOutside, type Repo } from './repo.js';
import { parsePorcelain } from './status.js';

const NUL_PATHS = ['--pathspec-from-file=-', '--pathspec-file-nul'];

/** The renamed (or copied) entries' earlier paths, for the paths given. */
const origsOf = async (repo: Repo, paths: readonly string[]): Promise<string[]> => {
  const out = await repo.git(['status', '--porcelain=v2', '-z', '--untracked-files=no']);
  const wanted = new Set(paths);
  return parsePorcelain(out)
    .entries.filter((e) => e.orig !== undefined && wanted.has(e.path))
    .map((e) => e.orig!);
};

/** Most characters of paths on one command line (Windows takes 32K in all). */
const ARGS_MAX = 24_000;

/** `paths` in groups short enough for one command line each. */
const chunks = (paths: readonly string[]): string[][] => {
  const out: string[][] = [];
  let group: string[] = [];
  let size = 0;
  for (const p of paths) {
    if (group.length > 0 && size + p.length > ARGS_MAX) {
      out.push(group);
      group = [];
      size = 0;
    }
    group.push(p);
    size += p.length + 1;
  }
  if (group.length > 0) out.push(group);
  return out;
};

/**
 * Of `paths`, the ones `git ls-files <args>` names exactly (not what's below
 * a folder; a nested repository's `sub/` is `sub`). `ls-files` takes no
 * pathspec file: the paths go after `--`, a command line at a time.
 */
const listed = async (
  repo: Repo,
  args: string[],
  paths: readonly string[],
): Promise<Set<string>> => {
  const wanted = new Set(paths);
  const found = new Set<string>();
  for (const group of chunks(paths)) {
    const out = await repo.git(['ls-files', '-z', ...args, '--', ...group]);
    for (const f of zFields(out)) {
      const p = f.endsWith('/') ? f.slice(0, -1) : f;
      if (wanted.has(p)) found.add(p);
    }
  }
  return found;
};

/** Of `paths`, the ones in the index. */
const inIndex = (repo: Repo, paths: readonly string[]): Promise<Set<string>> =>
  listed(repo, ['--cached'], paths);

/** Of `paths`, the untracked ones status lists (not ignored). */
const untrackedOf = (repo: Repo, paths: readonly string[]): Promise<Set<string>> =>
  listed(repo, ['--others', '--exclude-standard'], paths);

const unique = (paths: readonly string[]): string[] => [...new Set(paths)];

/** `git.stage`. */
export const stage = (repo: Repo, paths: readonly string[]): Promise<void> =>
  repo.write(async () => {
    try {
      // A rename git sees only on disk (`.R`): its earlier path is still in the index.
      const origs = [...(await inIndex(repo, await origsOf(repo, paths)))];
      await repo.git(['add', '-A', ...NUL_PATHS], {
        kind: 'paths',
        input: nulList(unique([...paths, ...origs])),
      });
    } catch (err) {
      throw failure(err);
    }
  });

/** `git.unstage`. */
export const unstage = (repo: Repo, paths: readonly string[]): Promise<void> =>
  repo.write(async () => {
    try {
      const origs = await origsOf(repo, paths);
      await repo.git(['reset', '-q', ...NUL_PATHS], {
        kind: 'paths',
        input: nulList(unique([...paths, ...origs])),
      });
    } catch (err) {
      throw failure(err);
    }
  });

export type DiscardOptions = {
  dryRun?: boolean;
  trash?: boolean;
  /** A worker in WSL. */
  host?: 'wsl';
  /** Tests: the bin's environment. */
  env?: Partial<TrashEnv>;
};

/** `p`, a repository path inside the chat's folder, relative to that folder. */
const chatRel = (repo: Repo, p: string): string =>
  repo.prefix === '' ? p : p.slice(repo.prefix.length + 1);

/** `git.discard`; `trashed`: the untracked files went (or would go) to the bin. */
export const discard = async (
  repo: Repo,
  paths: readonly string[],
  o: DiscardOptions = {},
): Promise<{ trashed: boolean }> => {
  refuseOutside(repo, paths);
  const run = async (): Promise<{ trashed: boolean }> => {
    const wanted = unique(paths);
    let tracked: Set<string>;
    let untracked: Set<string>;
    try {
      tracked = await inIndex(repo, wanted);
      untracked = await untrackedOf(
        repo,
        wanted.filter((p) => !tracked.has(p)),
      );
    } catch (err) {
      throw failure(err);
    }
    const unknown = wanted.find((p) => !tracked.has(p) && !untracked.has(p));
    if (unknown !== undefined) {
      throw new ServiceError(
        GIT_ERRORS.failed,
        `error: pathspec '${unknown}' did not match any file(s) known to git`,
      );
    }
    const where = {
      ...(o.trash === undefined ? {} : { trash: o.trash }),
      ...(o.host ? { host: o.host } : {}),
      ...(o.env ? { env: o.env } : {}),
    };
    if (o.dryRun) {
      if (untracked.size === 0) return { trashed: false };
      for (const p of untracked) {
        const r = await deletePath(repo.chatDir, chatRel(repo, p), { ...where, dryRun: true });
        if (!r.trashed) return { trashed: false };
      }
      return { trashed: true };
    }
    let trashed = untracked.size > 0;
    for (const p of untracked) {
      const r = await deletePath(repo.chatDir, chatRel(repo, p), where);
      trashed &&= r.trashed;
    }
    if (tracked.size > 0) {
      try {
        await repo.git(['restore', '--worktree', ...NUL_PATHS], {
          kind: 'paths',
          input: nulList([...tracked]),
        });
      } catch (err) {
        throw failure(err);
      }
    }
    return { trashed };
  };
  return o.dryRun ? repo.read(run) : repo.write(run);
};

const sameId = (a: GitHunkId, b: GitHunkId): boolean =>
  a.oldStart === b.oldStart &&
  a.oldLines === b.oldLines &&
  a.newStart === b.newStart &&
  a.newLines === b.newLines &&
  a.hash === b.hash;

/** What git quotes in a patch header's path: `"`, `\`, control characters. */
// eslint-disable-next-line no-control-regex -- control characters are what it finds
const QUOTED = /["\\\x00-\x1f\x7f]/g;

/** A path in a patch header, quoted as git quotes one when it must. */
const quoted = (p: string): string => {
  QUOTED.lastIndex = 0;
  if (!QUOTED.test(p)) return p;
  const map: Record<string, string> = {
    '"': '\\"',
    '\\': '\\\\',
    '\x07': '\\a',
    '\b': '\\b',
    '\t': '\\t',
    '\n': '\\n',
    '\v': '\\v',
    '\f': '\\f',
    '\r': '\\r',
  };
  const body = p.replace(
    QUOTED,
    (c) => map[c] ?? `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`,
  );
  return `"${body}"`;
};

/** A one-file patch holding one hunk: made, deleted or changed as the fresh diff says. */
const patchFor = (p: string, d: FreshDiff, raw: Buffer): Buffer => {
  const a = quoted(`a/${p}`);
  const b = quoted(`b/${p}`);
  let head = `diff --git ${a} ${b}\n`;
  if (d.kind === 'new')
    head += `new file mode ${d.diff.newMode ?? '100644'}\n--- /dev/null\n+++ ${b}\n`;
  else if (d.kind === 'deleted')
    head += `deleted file mode ${d.diff.oldMode ?? '100644'}\n--- ${a}\n+++ /dev/null\n`;
  else head += `--- ${a}\n+++ ${b}\n`;
  return Buffer.concat([Buffer.from(head), raw]);
};

const stale = (): ServiceError =>
  new ServiceError(GIT_ERRORS.stale, 'The file changed since. Look at its diff again.');

/** `git.applyHunk`. */
export const applyHunk = async (
  repo: Repo,
  p: string,
  hunk: GitHunkId,
  action: 'stage' | 'unstage' | 'discard',
): Promise<void> => {
  refuseOutside(repo, [p]);
  return repo.write(async () => {
    let conflicted: boolean;
    try {
      conflicted = (await pathInfo(repo, p)).unmerged !== null;
    } catch (err) {
      throw failure(err);
    }
    if (conflicted) {
      throw new ServiceError(
        GIT_ERRORS.failed,
        'This file has a conflict. Fix it in the file, then stage the whole file.',
      );
    }
    const d = await freshDiff(repo, p, { staged: action === 'unstage' });
    const h = d.hunks.find((x) => sameId(x.id, hunk));
    if (!h) throw stale();
    // Discarding a new file's only hunk would delete it for good: Discard sends it to the bin.
    if (action === 'discard' && d.untracked) {
      throw new ServiceError(
        GIT_ERRORS.failed,
        "A new file can't be discarded by hunk. Discard the file: it goes to the bin.",
      );
    }
    // A new file's one hunk is the whole file: `git add` it, so its line endings
    // go into the index as git's filters say (autocrlf, eol), not as on disk.
    if (action === 'stage' && d.untracked) {
      try {
        await repo.git(['add', ...NUL_PATHS], { kind: 'paths', input: nulList([p]) });
      } catch (err) {
        throw failure(err);
      }
      return;
    }
    const args =
      action === 'stage'
        ? ['apply', '--cached']
        : action === 'unstage'
          ? ['apply', '--cached', '-R']
          : ['apply', '-R'];
    try {
      await repo.git([...args, '--whitespace=nowarn', '-'], {
        kind: 'paths',
        input: patchFor(p, d, h.raw),
      });
    } catch (err) {
      // The file moved on between the diff and the apply.
      if (
        err instanceof GitError &&
        /patch does not apply|does not match index|does not exist in index|already exists/i.test(
          err.stderr,
        )
      ) {
        throw stale();
      }
      throw failure(err);
    }
  });
};
