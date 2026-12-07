/**
 * `git.status`: the repository as the Git panel and the Files tree show it,
 * from `git status --porcelain=v2 -z --branch -uall` (every untracked file
 * its own entry), the remotes, whether HEAD is pushed
 * (`git branch -r --contains HEAD`), and the sequence in progress, read from
 * the git folder's own files as git's `status` reads them (a cherry-pick or
 * revert of several commits by its to-do list too, once its `*_HEAD` is gone).
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  GIT_DESCRIPTION_MAX,
  GIT_STATUS_MAX,
  type GitEntry,
  type GitFileState,
  type GitSequenceState,
  type GitStatus,
} from '@threadgarden/protocol';
import { zFields } from '../files/git.js';
import { failure, insideChat, validPath, type Repo } from './repo.js';

/** A side's state from porcelain's letter. */
const STATES: Record<string, GitFileState> = {
  '.': 'unmodified',
  M: 'modified',
  T: 'typechange',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
};

/** A conflicted file's sides, by porcelain's two letters (the protocol's table). */
const CONFLICTS: Record<string, [GitFileState, GitFileState]> = {
  UU: ['modified', 'modified'],
  AA: ['added', 'added'],
  DU: ['deleted', 'modified'],
  UD: ['modified', 'deleted'],
  AU: ['added', 'unmodified'],
  UA: ['unmodified', 'added'],
  DD: ['deleted', 'deleted'],
};

export type PorcelainStatus = {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** An upstream is set, and git gave no counts against it: its ref is gone. */
  upstreamGone: boolean;
  /** Every entry, by path (not yet sorted or cut). */
  entries: GitEntry[];
};

/** The part of a field after its first `n` space-separated parts (a path may hold spaces). */
const after = (field: string, n: number): string => {
  let at = 0;
  for (let i = 0; i < n; i++) at = field.indexOf(' ', at) + 1;
  return field.slice(at);
};

/** A path as the protocol carries it: a nested repository's `sub/` is `sub`. */
const tidy = (p: string): string => (p.endsWith('/') ? p.slice(0, -1) : p);

/** Parses `git status --porcelain=v2 -z --branch` output. */
export const parsePorcelain = (out: Buffer): PorcelainStatus => {
  const fields = zFields(out);
  const r: PorcelainStatus = {
    branch: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    upstreamGone: false,
    entries: [],
  };
  let counted = false;
  const byPath = new Map<string, GitEntry>();
  const untracked: string[] = [];
  const add = (e: GitEntry): void => {
    if (!validPath(e.path)) return;
    if (e.orig !== undefined && !validPath(e.orig)) delete e.orig;
    byPath.set(e.path, e);
  };
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const kind = f.slice(0, 2);
    if (kind === '# ') {
      const [key, ...rest] = f.slice(2).split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') r.head = value === '(initial)' ? null : value;
      else if (key === 'branch.head') r.branch = value === '(detached)' ? null : value;
      else if (key === 'branch.upstream') r.upstream = value;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          r.ahead = Number(m[1]);
          r.behind = Number(m[2]);
          counted = true;
        }
      }
    } else if (kind === '1 ') {
      const xy = f.slice(2, 4);
      add({
        path: tidy(after(f, 8)),
        index: STATES[xy[0]!] ?? 'modified',
        worktree: STATES[xy[1]!] ?? 'modified',
        conflicted: false,
      });
    } else if (kind === '2 ') {
      const xy = f.slice(2, 4);
      const orig = fields[++i] ?? '';
      add({
        path: tidy(after(f, 9)),
        orig: tidy(orig),
        index: STATES[xy[0]!] ?? 'modified',
        worktree: STATES[xy[1]!] ?? 'modified',
        conflicted: false,
      });
    } else if (kind === 'u ') {
      const [index, worktree] = CONFLICTS[f.slice(2, 4)] ?? ['modified', 'modified'];
      add({ path: tidy(after(f, 10)), index, worktree, conflicted: true });
    } else if (kind === '? ') {
      untracked.push(tidy(f.slice(2)));
    }
  }
  for (const p of untracked) {
    const there = byPath.get(p);
    // Deleted in the index but on disk again (`D.` and `?`): one entry.
    if (there && there.index === 'deleted' && there.worktree === 'unmodified') {
      there.worktree = 'untracked';
    } else if (!there) {
      add({ path: p, index: 'untracked', worktree: 'untracked', conflicted: false });
    }
  }
  if (r.upstream !== null && !counted) r.upstreamGone = true;
  r.entries = [...byPath.values()];
  return r;
};

/** By path, in code-unit order (the same on every platform). */
const byPathOrder = (a: GitEntry, b: GitEntry): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** The chat's folder first, then the rest of the repository, each by path. */
export const ordered = (prefix: string, entries: GitEntry[]): GitEntry[] => {
  const inside = (e: GitEntry): number => (insideChat(prefix, e.path) ? 0 : 1);
  return [...entries].sort((a, b) => inside(a) - inside(b) || byPathOrder(a, b));
};

/** `origin`, else the only remote; null otherwise. */
export const defaultRemoteOf = (remotes: readonly string[]): string | null =>
  remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0]! : null;

export const remotesOf = async (repo: Repo): Promise<string[]> =>
  (await repo.text(['remote']))
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== '');

const readText = (file: string): Promise<string | null> => readFile(file, 'utf8').catch(() => null);
const exists = async (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );

/** A count file's number (`msgnum`, `end`), 0 when it isn't there. */
const numberIn = async (file: string): Promise<number> => {
  const n = Number((await readText(file))?.trim());
  return Number.isInteger(n) && n >= 0 ? n : 0;
};

const short = (sha: string | null): string | undefined => {
  const s = sha?.trim();
  return s ? s.slice(0, 7) : undefined;
};

/** A prepared message without git's comment lines, for the commit box. */
const messageOf = (text: string | null): string | undefined => {
  if (text === null) return undefined;
  const kept = text
    .split(/\r?\n/)
    .filter((l) => !l.startsWith('#'))
    .join('\n')
    .trim();
  return kept ? kept.slice(0, GIT_DESCRIPTION_MAX) : undefined;
};

/** The branch a merge is of, from its message (`Merge branch 'x'`), else MERGE_HEAD's short sha. */
const mergeRef = (message: string | null, mergeHead: string | null): string | undefined => {
  const m = /^Merge (?:remote-tracking )?branch(?:es)? '([^']+)'/.exec(message ?? '');
  return m?.[1] ?? short(mergeHead);
};

export type Sequence = Pick<GitStatus, 'state' | 'rebaseStep' | 'stateRef' | 'mergeMessage'>;

/** The merge, rebase, cherry-pick, revert or `am` in progress, from the git folder. */
export const readSequence = async (repo: Repo): Promise<Sequence> => {
  const g = (name: string): string => path.join(repo.gitDir, name);
  const branchIn = async (file: string): Promise<string | undefined> => {
    const name = (await readText(file))?.trim();
    if (!name) return undefined;
    return name.startsWith('refs/heads/') ? name.slice('refs/heads/'.length) : undefined;
  };
  if (await exists(g('rebase-merge'))) {
    const ref =
      (await branchIn(g('rebase-merge/head-name'))) ??
      short(await readText(g('rebase-merge/orig-head')));
    return {
      state: 'rebasing',
      rebaseStep: {
        done: await numberIn(g('rebase-merge/msgnum')),
        total: await numberIn(g('rebase-merge/end')),
      },
      ...(ref ? { stateRef: ref } : {}),
    };
  }
  if (await exists(g('rebase-apply'))) {
    const applying = await exists(g('rebase-apply/applying'));
    const ref = applying
      ? undefined
      : ((await branchIn(g('rebase-apply/head-name'))) ??
        short(await readText(g('rebase-apply/orig-head'))));
    return {
      state: applying ? 'applying' : 'rebasing',
      rebaseStep: {
        done: await numberIn(g('rebase-apply/next')),
        total: await numberIn(g('rebase-apply/last')),
      },
      ...(ref ? { stateRef: ref } : {}),
    };
  }
  const prepared = async (
    state: GitSequenceState,
    headFile: string,
    refOf: (msg: string | null, sha: string | null) => string | undefined,
  ): Promise<Sequence | null> => {
    const sha = await readText(g(headFile));
    if (sha === null) return null;
    const raw = await readText(g('MERGE_MSG'));
    const ref = refOf(raw, sha);
    const mergeMessage = messageOf(raw);
    return {
      state,
      ...(ref ? { stateRef: ref } : {}),
      ...(mergeMessage ? { mergeMessage } : {}),
    };
  };
  return (
    (await prepared('merging', 'MERGE_HEAD', mergeRef)) ??
    (await prepared('cherry-picking', 'CHERRY_PICK_HEAD', (_m, sha) => short(sha))) ??
    (await prepared('reverting', 'REVERT_HEAD', (_m, sha) => short(sha))) ??
    (await sequencer(g('sequencer/todo'))) ?? { state: 'none' }
  );
};

/**
 * A cherry-pick or revert of several commits whose stopped step was
 * committed by hand: its `*_HEAD` is gone, but the sequencer's to-do list
 * still holds the rest (`pick <sha> …` or `revert <sha> …`).
 */
const sequencer = async (todo: string): Promise<Sequence | null> => {
  const first = (await readText(todo))
    ?.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== '' && !l.startsWith('#'));
  if (!first) return null;
  const [command, sha] = first.split(/\s+/);
  const ref = short(sha ?? null);
  const state: GitSequenceState =
    command === 'revert' || command === 'r' ? 'reverting' : 'cherry-picking';
  return { state, ...(ref ? { stateRef: ref } : {}) };
};

/** `git branch -r --contains HEAD` lists a ref: amending HEAD would need a force push. */
const pushed = async (repo: Repo, head: string | null, remotes: string[]): Promise<boolean> => {
  if (head === null || remotes.length === 0) return false;
  const out = await repo.text(['branch', '-r', '--contains', 'HEAD', '--format=%(refname)']);
  return out.trim() !== '';
};

/** `git.status` (a read: it waits for a running write). */
export const readStatus = (repo: Repo): Promise<GitStatus> =>
  repo.read(async () => {
    try {
      const out = await repo.git([
        'status',
        '--porcelain=v2',
        '-z',
        '--branch',
        '--untracked-files=all',
      ]);
      const p = parsePorcelain(out);
      const remotes = await remotesOf(repo);
      const [headPushed, sequence] = await Promise.all([
        pushed(repo, p.head, remotes),
        readSequence(repo),
      ]);
      const entries = ordered(repo.prefix, p.entries);
      return {
        repoRoot: repo.top,
        chatPrefix: repo.prefix,
        branch: p.branch,
        head: p.head,
        upstream: p.upstream,
        upstreamGone: p.upstreamGone,
        ahead: p.upstreamGone ? 0 : p.ahead,
        behind: p.upstreamGone ? 0 : p.behind,
        defaultRemote: defaultRemoteOf(remotes),
        headPushed,
        ...sequence,
        entries: entries.slice(0, GIT_STATUS_MAX),
        truncated: entries.length > GIT_STATUS_MAX,
      };
    } catch (err) {
      throw failure(err);
    }
  });
