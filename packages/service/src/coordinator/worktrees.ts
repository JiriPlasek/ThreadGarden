/**
 * Where a coordinator's threads work: a git worktree and branch each, under the
 * service's data folder. Design:
 * docs/superpowers/specs/2026-12-30-coordinator-threads-design.md.
 *
 * Losing work is the worst failure here: a worktree is removed only when it is
 * clean and on a branch, a branch only when its commits are elsewhere too, and
 * any git error while checking keeps both.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CHAT_THREADS_ERRORS,
  FILES_ERRORS,
  GIT_ERRORS,
  type ChatThread,
  type ChatThreadDiff,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { GitError, zFields } from '../files/git.js';
import { isInside } from '../files/project-path.js';
import { DIFF } from '../vcs/diff.js';
import { failure, validPath, Vcs, type Repo } from '../vcs/repo.js';
import type { ThreadRow } from './store.js';

export type Origin = {
  repo: string;
  prefix: string;
  base: string;
  dirty: boolean;
  copies: string[];
};

/** Git-ignored files every thread gets, beside those `.worktreeinclude` names. */
const ALWAYS_COPIED = ['CLAUDE.local.md', '.claude/settings.local.json'];
const SLUG_MAX = 40;
/** Most ignored folders looked through for a repository; with more, the worktree stays. */
const FOLDERS_MAX = 20_000;
/** Names Windows won't give a folder. */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/;

/**
 * Set on every git call here: a thread may have edited the hooks or the shared
 * config, so no hook and no fsmonitor program runs.
 */
export const quietArgs = (platform: NodeJS.Platform): string[] => [
  '-c',
  `core.hooksPath=${platform === 'win32' ? 'NUL' : '/dev/null'}`,
  '-c',
  'core.fsmonitor=false',
  // The folder's own path comes before the project's: together they can pass 260 characters,
  // where git would stop a checkout, or a removal halfway.
  ...(platform === 'win32' ? ['-c', 'core.longpaths=true'] : []),
];
const QUIET = quietArgs(process.platform);

/** Status that sees all there is to lose, whatever the user's settings hide. */
const STATUS = ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'];

const slugOf = (title: string): string => {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, SLUG_MAX)
    .replace(/-$/, '');
  return slug === '' || RESERVED.test(slug) ? 'thread' : slug;
};

const noGit = (): ServiceError =>
  new ServiceError(
    CHAT_THREADS_ERRORS.noGit,
    'Threads need a git repository with at least one commit.',
  );

const outside = (p: string): ServiceError =>
  new ServiceError(FILES_ERRORS.outsideProject, `${p} is outside the thread's folder`);

const code = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

/** Whether nothing at all is at `p`. */
const isGone = (p: string): Promise<boolean> =>
  lstat(p).then(
    () => false,
    (err: unknown) => code(err) === 'ENOENT',
  );

/** Whether two real paths name one place (Windows folds case). */
const samePath = (a: string, b: string): boolean => path.relative(a, b) === '';

/** `p`'s real path, also when its last part is gone. */
const realOf = async (p: string): Promise<string> => {
  const abs = path.resolve(p);
  return realpath(abs).catch(async () =>
    path.join(await realpath(path.dirname(abs)).catch(() => path.dirname(abs)), path.basename(abs)),
  );
};

/** Whether `rel` (`/`-separated) is a regular file under `top`, through no link. */
const isPlainFile = async (top: string, rel: string): Promise<boolean> => {
  const parts = rel.split('/');
  let at = top;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    const st = await lstat(at).catch(() => null);
    if (!st || !(i === parts.length - 1 ? st.isFile() : st.isDirectory())) return false;
  }
  return true;
};

/** Makes the folders `parts` under `top`; false when a link or a file is in the way. */
const makeDirs = async (top: string, parts: string[]): Promise<boolean> => {
  let at = top;
  for (const part of parts) {
    at = path.join(at, part);
    await mkdir(at).catch((err: unknown) => {
      if (code(err) !== 'EEXIST') throw err;
    });
    if (!(await lstat(at)).isDirectory()) return false;
  }
  return true;
};

/** Which of `paths` git ignores in this work tree (tracked files never are). */
const ignored = async (repo: Repo, paths: string[]): Promise<string[]> => {
  if (paths.length === 0) return [];
  try {
    // check-ignore takes no literal pathspecs (hence the kind): `./` keeps a `:` name a name.
    const out = await repo.git(['check-ignore', '-z', '--stdin'], {
      kind: 'hooks',
      input: paths.map((p) => `./${p}\0`).join(''),
    });
    return zFields(out).map((p) => p.slice(2));
  } catch (err) {
    // Exit 1: none of them.
    if (err instanceof GitError && err.exitCode === 1) return [];
    throw err;
  }
};

const copiesOf = async (repo: Repo): Promise<string[]> => {
  const listed = (await isPlainFile(repo.top, '.worktreeinclude'))
    ? zFields(
        await repo.git([
          'ls-files',
          '-z',
          '--others',
          '--ignored',
          '--exclude-from=.worktreeinclude',
        ]),
      )
    : [];
  const files: string[] = [];
  for (const p of new Set([...ALWAYS_COPIED, ...listed])) {
    if (await isPlainFile(repo.top, p)) files.push(p);
  }
  return ignored(repo, files);
};

/**
 * Copies into the new worktree. A file its git would not ignore (the rule is
 * not committed yet) is taken back: the thread's commit would carry it.
 */
const copyInto = async (from: string, tree: Repo, copies: string[]): Promise<void> => {
  const copied: string[] = [];
  for (const rel of copies) {
    if (!(await isPlainFile(from, rel))) continue;
    const parts = rel.split('/');
    if (!(await makeDirs(tree.top, parts.slice(0, -1)))) continue;
    try {
      await copyFile(
        path.join(from, ...parts),
        path.join(tree.top, ...parts),
        constants.COPYFILE_EXCL,
      );
      copied.push(rel);
    } catch (err) {
      // The base commit has something there: that stays.
      if (code(err) !== 'EEXIST') throw err;
    }
  }
  const keep = new Set(await ignored(tree, copied));
  for (const rel of copied) {
    if (!keep.has(rel)) await rm(path.join(tree.top, ...rel.split('/')));
  }
};

/** The commit `ref` (a full ref name) points at, or null; rejects when git fails. */
const refSha = async (repo: Repo, ref: string): Promise<string | null> => {
  const out = await repo.text(['for-each-ref', '--format=%(objectname) %(refname)', ref]);
  for (const line of out.split('\n')) {
    const [sha, name] = line.split(' ');
    if (name === ref) return sha!;
  }
  return null;
};

/**
 * What a thread's branch name begins with. Git can't have a branch `threads`
 * beside `threads/x`, nor `Threads` where the file system folds case.
 */
const branchPrefix = async (repo: Repo): Promise<string> => {
  const refs = await repo.text(['for-each-ref', '--format=%(refname)', 'refs/heads']);
  const isTaken = refs.split('\n').some((r) => r.trim().toLowerCase() === 'refs/heads/threads');
  return isTaken ? 'threads-' : 'threads/';
};

/** Whether commit `sha` is in `into` (a branch's name before anything else of that name). */
const isIn = async (repo: Repo, sha: string, into: string): Promise<boolean> => {
  const to =
    (await refSha(repo, `refs/heads/${into}`)) ?? (await repo.revParse(`${into}^{commit}`));
  return to !== null && repo.ok(['merge-base', '--is-ancestor', sha, to]);
};

/** The repository's work trees: where each is and the branch it is on (none: detached). */
const worktreesOf = async (repo: Repo): Promise<{ dir: string; branch: string | null }[]> => {
  const trees: { dir: string; branch: string | null }[] = [];
  for (const line of (await repo.text(['worktree', 'list', '--porcelain'])).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) trees.push({ dir: line.slice(9), branch: null });
    else if (line.startsWith('branch ')) trees.at(-1)!.branch = line.slice(7);
  }
  return trees;
};

/**
 * Whether a file marked `skip-worktree` or `assume-unchanged` is there: status
 * would not tell of an edit to it. Sparse checkouts leave theirs absent.
 */
const hasHidden = async (tree: Repo): Promise<boolean> => {
  for (const f of zFields(await tree.git(['ls-files', '-z', '-v']))) {
    // `S` is skip-worktree, a lower-case letter assume-unchanged.
    if (/^[Sa-z] /.test(f) && !(await isGone(path.join(tree.top, f.slice(2))))) return true;
  }
  return false;
};

/**
 * Whether another worktree of the repository is inside `dir`. Status tells
 * nothing of one at an ignored path, and git would delete it with the rest.
 */
const holdsWorktree = async (repo: Repo, dir: string): Promise<boolean> => {
  for (const t of await worktreesOf(repo)) {
    const at = await realOf(t.dir);
    // An entry whose folder is gone holds nothing; any other counts, also a broken one.
    if (!samePath(at, dir) && isInside(dir, at) && !(await isGone(at))) return true;
  }
  return false;
};

/**
 * Whether a repository of its own is in what git ignores under `tree`. Links are
 * not followed, as git's removal doesn't either. `node_modules` is not looked
 * through: its size is why, and packages come without their repository.
 */
const holdsRepository = async (tree: Repo): Promise<boolean> => {
  const ignored = zFields(
    await tree.git([
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
    ]),
  );
  const left = ignored.filter((p) => p.endsWith('/')).map((p) => path.join(tree.top, p));
  for (let n = 0; n < left.length; n++) {
    if (n >= FOLDERS_MAX)
      throw new Error(`Too many ignored folders to look through in ${tree.top}`);
    const dir = left[n]!;
    if (path.basename(dir) === 'node_modules') continue;
    const entries = await readdir(dir, { withFileTypes: true });
    const names = new Set(entries.map((e) => e.name));
    // The second is a bare one.
    if (names.has('.git') || ['HEAD', 'objects', 'refs'].every((f) => names.has(f))) return true;
    for (const e of entries) if (e.isDirectory()) left.push(path.join(dir, e.name));
  }
  return false;
};

/**
 * Removes a worktree that has nothing uncommitted and no commit only it holds.
 * `begins` is called once all is checked, before anything is deleted.
 */
const removeClean = async (repo: Repo, tree: Repo, begins: () => boolean): Promise<boolean> => {
  if (tree.commonDir !== repo.commonDir) return false;
  // Detached (a rebase under way, say): its commits may be on no branch.
  if (!(await tree.ok(['symbolic-ref', '-q', 'HEAD']))) return false;
  if ((await tree.text(STATUS)) !== '' || (await hasHidden(tree))) return false;
  if ((await holdsWorktree(repo, tree.top)) || (await holdsRepository(tree))) return false;
  if (!begins()) return false;
  // git looks again itself: it must see untracked files too.
  await repo.git(['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', tree.top], {
    kind: 'commit',
  });
  return true;
};

/** Forgets the entry of a folder that is gone, unless only it holds its commits. */
const forget = async (repo: Repo, dir: string): Promise<void> => {
  const real = await realOf(dir);
  for (const t of await worktreesOf(repo)) {
    if (t.branch !== null && samePath(await realOf(t.dir), real)) {
      await repo.git(['worktree', 'remove', t.dir], { kind: 'hooks' });
    }
  }
};

/** Deletes `branch` when its commits are in `base` or `into`; true when it is gone. */
const dropBranch = async (
  repo: Repo,
  branch: string,
  base: string,
  into: string,
): Promise<boolean> => {
  const ref = `refs/heads/${branch}`;
  const tip = await refSha(repo, ref);
  if (tip === null) return true;
  // `update-ref` would delete it from under a work tree that is on it.
  if ((await worktreesOf(repo)).some((t) => t.branch === ref)) return false;
  const elsewhere =
    (await isIn(repo, tip, base)) ||
    (into.replace(/^refs\/heads\//, '') !== branch && (await isIn(repo, tip, into)));
  if (!elsewhere) return false;
  // Fails when the branch has moved since `tip` was read, and the branch stays.
  await repo.git(['update-ref', '--no-deref', '-d', ref, tip], { kind: 'hooks' });
  return true;
};

export class Worktrees {
  private readonly snapshots = new Set<Promise<unknown>>();
  private readonly vcs: Vcs;
  private readonly root: string;
  private readonly onError: (e: unknown, ctx: string) => void;

  /** `root`: `<dataDir>/worktrees`. `onError`: failures `remove` answers with what is kept. */
  constructor(deps: { vcs: Vcs; root: string; onError?: (e: unknown, ctx: string) => void }) {
    const { run, lanes, writeMs, longMs } = deps.vcs;
    // The same lanes: writes still queue with the Git panel's.
    this.vcs = new Vcs({
      run: (args, cwd, opts) => run([...QUIET, ...args], cwd, opts),
      lanes,
      limits: { writeMs, longMs },
    });
    this.root = deps.root;
    this.onError = deps.onError ?? (() => {});
  }

  /** What threads of the chat in `cwd` start from. */
  async origin(cwd: string): Promise<Origin> {
    const repo = await this.vcs.open(cwd).catch((err: unknown) => {
      throw err instanceof ServiceError && err.code === GIT_ERRORS.notARepo ? noGit() : err;
    });
    try {
      return await repo.read(async () => {
        const base = await repo.revParse('HEAD^{commit}');
        if (!base) throw noGit();
        return {
          repo: repo.top,
          prefix: repo.prefix,
          base,
          dirty: (await repo.text(STATUS)) !== '',
          copies: await copiesOf(repo),
        };
      });
    } catch (err) {
      throw failure(err);
    }
  }

  /** A new worktree on a new branch at `o.base`, named after `title`. */
  async create(o: Origin, title: string): Promise<{ dir: string; cwd: string; branch: string }> {
    const repo = await this.vcs.open(o.repo);
    await mkdir(this.root, { recursive: true });
    const root = await realpath(this.root);
    try {
      return await repo.write(async () => {
        const { branch, dir } = await this.claim(repo, root, slugOf(title));
        try {
          await repo.git(['worktree', 'add', '--no-track', '-b', branch, dir, o.base], {
            kind: 'commit',
          });
          await copyInto(repo.top, await this.vcs.open(dir), o.copies);
          const sub = o.prefix.split('/').filter((s) => s !== '');
          if (!(await makeDirs(dir, sub))) {
            throw new ServiceError(GIT_ERRORS.failed, `${o.prefix} is not a folder in the commit`);
          }
          return { dir, cwd: path.join(dir, ...sub), branch };
        } catch (err) {
          // Only what was made just now (`claim` took a path no entry had), so
          // nothing has worked in it. git locks an entry during checkout, and a
          // killed one stays locked: that takes `--force` twice.
          await rm(dir, { recursive: true, force: true }).catch(() => {});
          await repo
            .git(['worktree', 'remove', '--force', '--force', dir], { kind: 'hooks' })
            .catch(() => {});
          await repo
            .git(['update-ref', '-d', `refs/heads/${branch}`, o.base], {
              kind: 'hooks',
            })
            .catch(() => {});
          throw err;
        }
      });
    } catch (err) {
      throw failure(err);
    }
  }

  /** How much the worktree differs from `base`, committed or not. */
  async changes(dir: string, base: string): Promise<NonNullable<ChatThread['changes']>> {
    const files = await this.files(dir, base);
    const tree = await this.at(dir);
    try {
      return {
        files: files.length,
        added: files.reduce((n, f) => n + f.added, 0),
        removed: files.reduce((n, f) => n + f.removed, 0),
        uncommitted: (await tree.read(() => tree.text(STATUS))) !== '',
      };
    } catch (err) {
      throw failure(err);
    }
  }

  /** The files that differ from `base`, untracked ones included. */
  files(dir: string, base: string): Promise<ChatThreadDiff['files']> {
    return this.snapshot(dir, (git) => this.numstat(git, base, []));
  }

  /** One file's change since `base` as a patch; `''` when `file` has none. */
  async diff(dir: string, base: string, file: string): Promise<string> {
    if (!validPath(file)) throw outside(file);
    return this.snapshot(dir, async (git) => {
      // A folder's name would give everything under it.
      const changed = await this.numstat(git, base, [file]);
      if (!changed.some((f) => f.path === file)) return '';
      return (await git([...DIFF, '--cached', '--no-renames', base, '--', file])).toString('utf8');
    });
  }

  /** Whether every commit of `branch` is in `into`; false when git can't tell. */
  async merged(repoDir: string, branch: string, into: string): Promise<boolean> {
    try {
      const repo = await this.vcs.open(repoDir);
      return await repo.read(async () => {
        const tip = await refSha(repo, `refs/heads/${branch}`);
        return tip !== null && isIn(repo, tip, into);
      });
    } catch {
      return false;
    }
  }

  /**
   * Whether `branch` has commits past `base` and all of them are in what
   * `repoDir` has checked out; false when git can't tell.
   */
  async landed(repoDir: string, branch: string, base: string): Promise<boolean> {
    try {
      const repo = await this.vcs.open(repoDir);
      return await repo.read(async () => {
        const tip = await refSha(repo, `refs/heads/${branch}`);
        if (tip === null) return false;
        const isIn = (into: string) => repo.ok(['merge-base', '--is-ancestor', tip, into]);
        return !(await isIn(base)) && (await isIn('HEAD'));
      });
    } catch {
      return false;
    }
  }

  /** The branch `repoDir` is on; null when it is on none. Rejects when git can't tell. */
  async branchOf(repoDir: string): Promise<string | null> {
    const repo = await this.vcs.open(repoDir);
    return repo.read(async () => {
      if (!(await repo.ok(['symbolic-ref', '-q', 'HEAD']))) return null;
      const ref = (await repo.text(['symbolic-ref', '-q', 'HEAD'])).trim();
      return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
    });
  }

  /** A coordinator may only put away a clean, finished thread on its own branch. */
  async requireArchivable(row: ThreadRow): Promise<void> {
    const tree = await this.at(row.dir);
    await tree.read(async () => {
      const on = (await tree.text(['symbolic-ref', '-q', 'HEAD']).catch(() => '')).trim();
      if (on !== `refs/heads/${row.branch}`)
        throw new ServiceError(GIT_ERRORS.conflict, 'The thread is no longer on its own branch.');
      if ((await tree.text(STATUS)) !== '' || (await hasHidden(tree)))
        throw new ServiceError(
          GIT_ERRORS.conflict,
          'This thread has uncommitted or hidden changes.',
        );
      // Done includes work the owner marked reviewed. Any commits still unique
      // to the branch are kept by dropBranch, just as for an owner archive.
      if (row.state === 'done') return;
      const tip = await tree.revParse('HEAD^{commit}');
      if (tip === row.base && row.state !== 'ready') return;
      const repo = await this.vcs.open(row.repo);
      if (
        !tip ||
        repo.commonDir !== tree.commonDir ||
        !(await repo.ok(['merge-base', '--is-ancestor', tip, 'HEAD']))
      )
        throw new ServiceError(
          GIT_ERRORS.conflict,
          'The owner must review this thread or its changes must be merged before archiving.',
        );
    });
  }

  /** Commits all that is uncommitted on `branch`; false when there is nothing. */
  async commit(dir: string, branch: string, message: string): Promise<boolean> {
    const tree = await this.at(dir);
    try {
      return await tree.write(async () => {
        const on = await tree.text(['symbolic-ref', '-q', 'HEAD']).catch(() => '');
        if (on.trim() !== `refs/heads/${branch}`) {
          throw new ServiceError(GIT_ERRORS.failed, `The thread's folder is not on ${branch}.`);
        }
        // `add -A` would take a conflict's markers for its resolution.
        if ((await tree.text(['ls-files', '-u'])) !== '') {
          throw new ServiceError(
            GIT_ERRORS.conflict,
            'This thread has an unfinished merge. Ask it to finish the merge first.',
          );
        }
        await tree.git(['add', '-A'], { kind: 'hooks' });
        if (await tree.ok(['diff', '--cached', '--quiet'])) return false;
        await tree.git(['commit', '-F', '-'], { kind: 'commit', input: message });
        return true;
      });
    } catch (err) {
      throw failure(err);
    }
  }

  /**
   * Removes the thread's worktree when it is clean, then its branch when that
   * has no commit of its own or all are in `into`. `begins` is called just
   * before the first file goes, and may return false to call it off.
   *
   * `removed` also when git gave up halfway: that folder is no work tree any
   * more, or not a whole one. What is left of it stays, since whatever stopped
   * git may have written there after it was found clean.
   */
  async remove(
    row: ThreadRow,
    into: string,
    begins: () => boolean = () => true,
  ): Promise<{ worktree: 'removed' | 'present'; branchKept: boolean }> {
    await this.inRoot(row.dir);
    const keep = async () => ({
      worktree: (await isGone(row.dir)) ? ('removed' as const) : ('present' as const),
      branchKept: true,
    });
    const repo = await this.vcs.open(row.repo).catch(() => null);
    if (!repo) return keep();
    return repo.write(async () => {
      if (await isGone(row.dir)) {
        if (!begins()) return keep();
        await forget(repo, row.dir).catch(() => {});
      } else {
        let begun = false;
        try {
          const removed = await removeClean(repo, await this.at(row.dir), () => {
            begun = begins();
            return begun;
          });
          if (!removed) return keep();
        } catch (err) {
          this.onError(err, `removing ${row.dir}`);
          if (await this.isUsable(repo, row.dir, begun ? err : undefined)) return keep();
        }
      }
      const dropped = await dropBranch(repo, row.branch, row.base, into).catch((err: unknown) => {
        this.onError(err, `deleting ${row.branch}`);
        return false;
      });
      return { worktree: 'removed' as const, branchKept: !dropped };
    });
  }

  /**
   * After a failure: whether the worktree is still a whole one. `failed` is what
   * stopped git's removal, undefined when that had not begun.
   */
  private async isUsable(repo: Repo, dir: string, failed: unknown): Promise<boolean> {
    try {
      const real = await realOf(dir);
      const entries = await Promise.all((await worktreesOf(repo)).map((t) => realOf(t.dir)));
      if (!entries.some((e) => samePath(e, real))) return false;
      if (failed === undefined) return true;
      // Stopped at its limit, git may still be deleting.
      if (failed instanceof GitError && failed.reason === 'timeout') return false;
      // It was clean, so a file missing now is one git deleted.
      const status = await (await this.at(dir)).text(STATUS);
      return !status.split('\n').some((line) => line.startsWith(' D'));
    } catch (err) {
      this.onError(err, `looking at ${dir} after a failed removal`);
      return failed === undefined;
    }
  }

  /** `dir`'s real path; refuses one that is not inside the root. */
  private async inRoot(dir: string): Promise<string> {
    const root = await realOf(this.root);
    const real = await realOf(dir);
    if (!isInside(root, real) || path.relative(root, real) === '') throw outside(dir);
    return real;
  }

  /** The work tree that is `dir` itself (never a repository around it). */
  private async at(dir: string): Promise<Repo> {
    const real = await this.inRoot(dir);
    const tree = await this.vcs.open(real);
    if (path.relative(tree.top, real) !== '') throw outside(dir);
    return tree;
  }

  /**
   * A free branch and folder for `slug`, the folder one no work tree entry
   * names (a gone folder's may still). It is made, so no one else takes it.
   */
  private async claim(
    repo: Repo,
    root: string,
    slug: string,
  ): Promise<{ branch: string; dir: string }> {
    const entries = await Promise.all((await worktreesOf(repo)).map((t) => realOf(t.dir)));
    const prefix = await branchPrefix(repo);
    for (let n = 1; ; n++) {
      const name = n === 1 ? slug : `${slug}-${n}`;
      const branch = `${prefix}${name}`;
      if ((await refSha(repo, `refs/heads/${branch}`)) !== null) continue;
      // Process grants, saved commands and other chats stay tied to a path
      // even after removal. Give each worktree a fresh path, keeping it short.
      const suffix = randomBytes(8).toString('hex');
      const stem = name.slice(0, SLUG_MAX - suffix.length - 1).replace(/-$/, '');
      const dir = path.join(root, `${stem}-${suffix}`);
      if (entries.some((e) => samePath(e, dir))) continue;
      try {
        await mkdir(dir);
      } catch (err) {
        if (code(err) === 'EEXIST') continue;
        throw err;
      }
      return { branch, dir };
    }
  }

  /** Background line counts can outlive the request that started them. */
  async snapshotsSettled(): Promise<void> {
    await Promise.allSettled(this.snapshots);
  }

  private async snapshot<T>(
    dir: string,
    fn: (git: (args: string[]) => Promise<Buffer>) => Promise<T>,
  ): Promise<T> {
    const work = this.withIndex(dir, fn);
    this.snapshots.add(work);
    try {
      return await work;
    } finally {
      this.snapshots.delete(work);
    }
  }

  /**
   * Runs `fn` with git on a throwaway copy of the index that holds the whole
   * worktree, so untracked files compare like the rest and the thread's own
   * index is left alone.
   */
  private async withIndex<T>(
    dir: string,
    fn: (git: (args: string[]) => Promise<Buffer>) => Promise<T>,
  ): Promise<T> {
    const tree = await this.at(dir);
    const tmp = await mkdtemp(path.join(tmpdir(), 'tg-index-'));
    try {
      return await tree.read(async () => {
        const index = path.join(tmp, 'index');
        const real = path.join(tree.gitDir, 'index');
        const { atime, mtime } = await stat(real);
        await copyFile(real, index);
        // git takes a file changed since the index's time for changed: keep that time.
        await utimes(index, atime, mtime);
        const git = (args: string[]): Promise<Buffer> =>
          this.vcs.run(args, tree.top, {
            env: { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: '1' },
            timeoutMs: this.vcs.writeMs,
            waitMs: this.vcs.writeMs,
          });
        await git(['add', '-A']);
        return fn(git);
      });
    } catch (err) {
      throw failure(err);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  private async numstat(
    git: (args: string[]) => Promise<Buffer>,
    base: string,
    paths: string[],
  ): Promise<ChatThreadDiff['files']> {
    const out = await git([
      'diff',
      '--cached',
      '--numstat',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--no-relative',
      base,
      '--',
      ...paths,
    ]);
    return zFields(out).map((f) => {
      const [added, removed, ...name] = f.split('\t');
      // A binary file has `-` for both.
      return { path: name.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 };
    });
  }
}
