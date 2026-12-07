/**
 * An in-memory git repository answering the `git.*` methods the way the
 * service does, for the app's tests (the Git panel, the diff tabs, the Files
 * tree). It keeps HEAD's tree, the index and the worktree as maps of path to
 * text (with modes beside them), commits with their parents, local and
 * remote branches, stashes and a sequence in progress; statuses, diffs and
 * hunks are worked out from them as git does. Every error code can be had:
 * most come about by themselves (`STALE`, `DIRTY`, `DIVERGED`, `CONFLICT`,
 * `REJECTED`, `OUTSIDE_PROJECT`, `GIT_FAILED`), the rest through a switch
 * (`notARepo`, `needsLogin`, `locked`, `hookFails`, `binRefuses`) or `fail`.
 *
 * Three ways in:
 * - `stub.api`: an `Api` (requests, events) for the stores;
 * - `stub.client()`: `gitClient(stub.api, sessionId)`;
 * - `stub.serve(server)`: its handlers on a `FakeServer`, `git.changed` pushed there.
 *
 * Simplifications: renames are found only for identical text; Continue
 * finishes a whole rebase at once; a fetch prunes; stashes keep texts, not
 * modes; a pull's merge conflicts only on files both sides changed.
 */
import { createHash } from 'node:crypto';
import {
  FILES_ERRORS,
  GIT_DIFF_HUNKS_MAX,
  GIT_ERRORS,
  GIT_SHOW_FILES_MAX,
  GIT_STATUS_MAX,
  type GitBranch,
  type GitCommit,
  type GitCommitDetail,
  type GitCommitFile,
  type GitDiff,
  type GitEntry,
  type GitFileState,
  type GitHunk,
  type GitHunkId,
  type GitMethodName,
  type GitSequenceState,
  type GitStash,
  type GitStatus,
  type Params,
  type Result,
} from '@threadgarden/protocol';
import { gitClient, type GitClient } from '../../src/lib/git/git-client';
import { isInsideChat } from '../../src/lib/git/git-status.svelte';
import { RequestError } from '../../src/lib/service/client';
import type { Api } from '../../src/lib/state/api';
import { RpcFail, type FakeServer } from '../service/fake-ws';

/** A failure as the service sends it. */
export class GitStubError extends Error {
  constructor(
    readonly code: string,
    message: string = code,
  ) {
    super(message);
  }
}

/** How a conflicted file came about (porcelain's `UU`, `AA`, `DU`, `UD`). */
export type ConflictKind = 'both-modified' | 'both-added' | 'deleted-by-us' | 'deleted-by-them';
export type ConflictSpec = string | { path: string; kind: ConflictKind };

/** What each conflict kind looks like in status (the protocol's table). */
const CONFLICT_SIDES: Record<ConflictKind, [GitFileState, GitFileState]> = {
  'both-modified': ['modified', 'modified'],
  'both-added': ['added', 'added'],
  'deleted-by-us': ['deleted', 'modified'],
  'deleted-by-them': ['modified', 'deleted'],
};

type Tree = Map<string, string>;
/** Modes other than `100644`, by path. */
type Modes = Map<string, string>;
type Commit = {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  message: string;
  tree: Tree;
  modes: Modes;
};
type Branch = { sha: string | null; upstream: string | null };
type Stash = {
  sha: string;
  message: string;
  time: number;
  index: Tree;
  worktree: Tree;
  base: Tree;
};
type Snapshot = {
  branch: string | null;
  head: string | null;
  branches: Map<string, Branch>;
  index: Tree;
  worktree: Tree;
};

export type GitStubOptions = {
  /** The chat whose repository this is (its events name it). */
  sessionId?: string;
  repoRoot?: string;
  /** The chat's folder in the repository (`''`: its top). */
  chatPrefix?: string;
  /** HEAD's first commit's files; none: a repository with no commits yet. */
  files?: Record<string, string>;
  /** The branch (`main`). */
  branch?: string;
  /** An `origin` remote; with `files`, it has the first commit, the branch's upstream. */
  origin?: boolean;
};

const AUTHOR = { author: 'Wobble', email: 'wobble@example.com' };
const FILE_MODE = '100644';
const NO_NEWLINE = '\\ No newline at end of file';
const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');
const copy = <K, V>(t: Map<K, V>): Map<K, V> => new Map(t);
const summaryOf = (message: string): string => message.split('\n')[0] ?? '';
const list = (paths: string[]): string => paths.map((p) => `\t${p}`).join('\n');

/** A text's lines, each with its `\n` (the last without, when the text ends without one). */
const tokensOf = (text: string | undefined | null): string[] =>
  text ? (text.match(/[^\n]*\n|[^\n]+$/g) ?? []) : [];

type Step = { op: ' ' | '-' | '+'; token: string };

/** The edit script between two token lists (LCS; a removal before an addition on ties, as git). */
const editScript = (a: string[], b: string[]): Step[] => {
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: Step[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push({ op: ' ', token: a[i]! });
      i++;
      j++;
    } else if (i < n && (j === m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      out.push({ op: '-', token: a[i]! });
      i++;
    } else {
      out.push({ op: '+', token: b[j]! });
      j++;
    }
  }
  return out;
};

const range = (start: number, count: number): string =>
  count === 1 ? `${start}` : `${start},${count}`;

/** Git's default context. */
const CONTEXT = 3;

/**
 * The hunks between two texts, as `git diff` (`-U3`) cuts them, each with
 * its id (`GitHunkId`: ranges plus the sha1 of its lines). A last line
 * without a newline is followed by `\ No newline at end of file`.
 */
export const hunksOf = (oldText: string | null, newText: string | null): GitHunk[] => {
  const script = editScript(tokensOf(oldText), tokensOf(newText));
  const changed = script.flatMap((s, k) => (s.op === ' ' ? [] : [k]));
  if (changed.length === 0) return [];
  const groups: [number, number][] = [];
  for (const k of changed) {
    const last = groups.at(-1);
    if (last && k - last[1] <= 2 * CONTEXT + 1) last[1] = k;
    else groups.push([k, k]);
  }
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let o = 0;
  let nw = 0;
  for (const s of script) {
    oldAt.push(o);
    newAt.push(nw);
    if (s.op !== '+') o++;
    if (s.op !== '-') nw++;
  }
  return groups.map(([first, last]) => {
    const from = Math.max(0, first - CONTEXT);
    const to = Math.min(script.length - 1, last + CONTEXT);
    const part = script.slice(from, to + 1);
    const lines = part.flatMap((s) =>
      s.token.endsWith('\n')
        ? [`${s.op}${s.token.slice(0, -1)}`]
        : [`${s.op}${s.token}`, NO_NEWLINE],
    );
    const oldLines = part.filter((s) => s.op !== '+').length;
    const newLines = part.filter((s) => s.op !== '-').length;
    const oldStart = oldLines === 0 ? oldAt[from]! : oldAt[from]! + 1;
    const newStart = newLines === 0 ? newAt[from]! : newAt[from]! + 1;
    const id: GitHunkId = { oldStart, oldLines, newStart, newLines, hash: sha1(lines.join('\n')) };
    return {
      id,
      header: `@@ -${range(oldStart, oldLines)} +${range(newStart, newLines)} @@`,
      lines,
    };
  });
};

const sameHunk = (a: GitHunkId, b: GitHunkId): boolean =>
  a.oldStart === b.oldStart &&
  a.oldLines === b.oldLines &&
  a.newStart === b.newStart &&
  a.newLines === b.newLines &&
  a.hash === b.hash;

/**
 * `text` with the hunk's range on one side replaced by its other side:
 * forward (old side to new: staging), or `reverse` (new side to old:
 * unstaging, discarding).
 */
const applyTo = (text: string | undefined, h: GitHunk, reverse: boolean): string => {
  const tokens = tokensOf(text);
  const start = reverse ? h.id.newStart : h.id.oldStart;
  const count = reverse ? h.id.newLines : h.id.oldLines;
  const drop = reverse ? '+' : '-';
  const put: string[] = [];
  h.lines.forEach((l, k) => {
    if (l === NO_NEWLINE || l[0] === drop) return;
    put.push(h.lines[k + 1] === NO_NEWLINE ? l.slice(1) : `${l.slice(1)}\n`);
  });
  tokens.splice(count === 0 ? start : start - 1, count, ...put);
  return tokens.join('');
};

/** A three-way merge of trees, by whole file; the paths both sides changed differently conflict. */
const merge3 = (base: Tree, ours: Tree, theirs: Tree): { tree: Tree; conflicts: string[] } => {
  const tree: Tree = new Map();
  const conflicts: string[] = [];
  for (const p of new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])) {
    const b = base.get(p);
    const o = ours.get(p);
    const t = theirs.get(p);
    const pick = o === t ? o : o === b ? t : t === b ? o : undefined;
    if (o !== t && o !== b && t !== b) {
      conflicts.push(p);
      if (o !== undefined) tree.set(p, o);
    } else if (pick !== undefined) tree.set(p, pick);
  }
  return { tree, conflicts: conflicts.sort() };
};

type Handler = (params: Record<string, unknown>) => unknown;

export class GitStub {
  readonly sessionId: string;
  repoRoot: string;
  chatPrefix: string;

  // ── switches for the error codes that don't come about by themselves ──────
  /** Every method answers `NOT_A_REPO`. */
  notARepo = false;
  /** Fetch, pull and push answer `AUTH`. */
  needsLogin = false;
  /** Every write answers `LOCKED` (a leftover `index.lock`). */
  locked = false;
  /** The next commit's hook fails with this output (`HOOK_FAILED`); null: hooks pass. */
  hookFails: string | null = null;
  /** The machine has a bin (`git.discard`'s `trashed`). */
  hasBin = true;
  /** The bin refuses (`TRASH_FAILED`, saying this). */
  binRefuses: string | null = null;
  /** `pull.rebase` / `pull.ff` as configured: unset makes a diverged pull `DIVERGED`. */
  pullStrategy: 'unset' | 'merge' | 'rebase' = 'unset';
  /** Files git sees as binary. */
  readonly binary = new Set<string>();
  /** Files too large to diff (`tooLarge`). */
  readonly tooLarge = new Set<string>();
  /** Most entries `git.status` lists, hunks `git.diff` gives, files `git.show` lists. */
  statusMax = GIT_STATUS_MAX;
  hunksMax = GIT_DIFF_HUNKS_MAX;
  showMax = GIT_SHOW_FILES_MAX;

  // ── the repository ─────────────────────────────────────────────────────────
  readonly commits = new Map<string, Commit>();
  /** Local branches. */
  readonly branches = new Map<string, Branch>();
  /** The remotes' names. */
  readonly remotes = new Set<string>();
  /** Remote-tracking refs as last fetched (`origin/main` → sha). */
  readonly tracking = new Map<string, string>();
  /** The remotes themselves (what a fetch would bring): `origin/main` → sha. */
  readonly remote = new Map<string, string>();
  /** The current branch; null on a detached HEAD (`detachedAt`). */
  branch: string | null;
  private detachedAt: string | null = null;
  index: Tree;
  worktree: Tree;
  indexModes: Modes = new Map();
  worktreeModes: Modes = new Map();
  /** Conflicted files, by how they came about. */
  readonly conflicts = new Map<string, ConflictKind>();
  state: GitSequenceState = 'none';
  rebaseStep: { done: number; total: number } | undefined;
  stateRef: string | undefined;
  mergeMessage: string | undefined;
  private mergeHead: string | null = null;
  private before: Snapshot | null = null;
  readonly stashes: Stash[] = [];

  // ── test plumbing ──────────────────────────────────────────────────────────
  /** Every request, in order. */
  readonly log: { method: string; params: Record<string, unknown> }[] = [];
  private readonly scripted = new Map<string, { code: string; message: string; times: number }[]>();
  private readonly gates = new Map<string, Promise<void>[]>();
  private readonly listeners = new Map<string, Set<(data: unknown) => void>>();
  private readonly openers = new Set<() => void>();
  private push: ((event: string, data: unknown) => void) | null = null;
  private clock = Date.UTC(2026, 11, 1);
  private counter = 0;

  constructor(o: GitStubOptions = {}) {
    this.sessionId = o.sessionId ?? 's1';
    this.repoRoot = o.repoRoot ?? '/home/wobble/app';
    this.chatPrefix = o.chatPrefix ?? '';
    this.branch = o.branch ?? 'main';
    this.index = new Map();
    this.worktree = new Map();
    this.branches.set(this.branch, { sha: null, upstream: null });
    if (o.origin) this.remotes.add('origin');
    if (o.files) {
      const tree = new Map(Object.entries(o.files));
      const sha = this.makeCommit(tree, new Map(), [], 'First commit');
      this.branches.set(this.branch, { sha, upstream: null });
      this.index = copy(tree);
      this.worktree = copy(tree);
      if (o.origin) {
        this.remote.set(`origin/${this.branch}`, sha);
        this.tracking.set(`origin/${this.branch}`, sha);
        this.branches.get(this.branch)!.upstream = `origin/${this.branch}`;
      }
    }
  }

  // ── helpers for tests ──────────────────────────────────────────────────────

  /** HEAD's sha (null: no commits yet). */
  get head(): string | null {
    return this.branch === null ? this.detachedAt : (this.branches.get(this.branch)?.sha ?? null);
  }

  private get headCommit(): Commit | null {
    const h = this.head;
    return h ? this.commits.get(h)! : null;
  }

  /** HEAD's tree. */
  get headTree(): Tree {
    return this.headCommit?.tree ?? new Map();
  }

  /** Writes a file in the worktree as Claude or an editor would (null: deletes it). No event. */
  write = (path: string, text: string | null): void => {
    if (text === null) {
      this.worktree.delete(path);
      this.worktreeModes.delete(path);
    } else this.worktree.set(path, text);
  };

  /** Changes a file's mode on disk (`100755`: executable). */
  chmod = (path: string, mode: string): void => {
    if (mode === FILE_MODE) this.worktreeModes.delete(path);
    else this.worktreeModes.set(path, mode);
  };

  /** Writes a file and stages it (`git add`); null: deletes and stages that. */
  stageText = (path: string, text: string | null): void => {
    this.write(path, text);
    this.stagePath(path);
  };

  /** Commits files straight away (their text staged and committed); returns the sha. */
  commitFiles = (files: Record<string, string | null>, message = 'Change'): string => {
    for (const [p, t] of Object.entries(files)) this.stageText(p, t);
    return this.commitIndex(message, false);
  };

  /**
   * Someone else pushed to `<remote>/<branch>`: a commit on top of the
   * remote's (or this branch's) tip there, seen after a fetch.
   */
  remoteCommit = (
    branch: string,
    files: Record<string, string | null>,
    message = 'Theirs',
    remote = 'origin',
  ): string => {
    this.remotes.add(remote);
    const ref = `${remote}/${branch}`;
    const base = this.remote.get(ref) ?? this.branches.get(branch)?.sha ?? null;
    const tree = base ? copy(this.commits.get(base)!.tree) : new Map<string, string>();
    for (const [p, t] of Object.entries(files)) {
      if (t === null) tree.delete(p);
      else tree.set(p, t);
    }
    const sha = this.makeCommit(tree, new Map(), base ? [base] : [], message);
    this.remote.set(ref, sha);
    return sha;
  };

  /** The branch is deleted on the remote (gone once fetched: `upstreamGone`). */
  remoteDelete = (branch: string, remote = 'origin'): void => {
    this.remote.delete(`${remote}/${branch}`);
  };

  /** Leaves HEAD detached at `sha` (HEAD's own by default). */
  detach = (sha = this.head): void => {
    this.detachedAt = sha;
    this.branch = null;
  };

  /**
   * Puts a merge in progress: the files conflicted (`both-modified` unless
   * said, with conflict markers in the worktree), `MERGE_MSG` prepared.
   */
  startMerge = (o: { ref: string; conflicts: ConflictSpec[]; message?: string }): void => {
    this.begin('merging', o.ref, o.conflicts);
    this.mergeMessage = o.message ?? `Merge branch '${o.ref}'`;
    this.mergeHead = this.branches.get(o.ref)?.sha ?? this.tracking.get(o.ref) ?? null;
  };

  /** Puts a rebase in progress, stopped at step `done` of `total` on these conflicts. */
  startRebase = (o: {
    ref: string;
    done: number;
    total: number;
    conflicts: ConflictSpec[];
  }): void => {
    this.begin('rebasing', o.ref, o.conflicts);
    this.rebaseStep = { done: o.done, total: o.total };
  };

  /** Puts a cherry-pick in progress on these conflicts. */
  startCherryPick = (o: { ref: string; conflicts: ConflictSpec[]; message?: string }): void => {
    this.begin('cherry-picking', o.ref, o.conflicts);
    this.mergeMessage = o.message ?? 'Picked';
  };

  /** Puts a revert in progress on these conflicts. */
  startRevert = (o: { ref: string; conflicts: ConflictSpec[]; message?: string }): void => {
    this.begin('reverting', o.ref, o.conflicts);
    this.mergeMessage = o.message ?? `Revert "${o.ref}"`;
  };

  /** Puts a `git am` in progress, at patch `done` of `total`. */
  startApply = (o: { done: number; total: number; conflicts: ConflictSpec[] }): void => {
    this.begin('applying', 'mailbox', o.conflicts);
    this.rebaseStep = { done: o.done, total: o.total };
  };

  /** The next `times` calls of `method` fail with `code` (git's `message`). */
  fail = (method: GitMethodName, code: string, message: string = code, times = 1): void => {
    const l = this.scripted.get(method) ?? [];
    l.push({ code, message, times });
    this.scripted.set(method, l);
  };

  /**
   * The next call of `method` waits until the returned function is called
   * (a request held in flight).
   */
  hold = (method: GitMethodName): (() => void) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const l = this.gates.get(method) ?? [];
    l.push(gate);
    this.gates.set(method, l);
    return release;
  };

  /** How many times `method` was asked, and with what. */
  calls = (method: GitMethodName): Record<string, unknown>[] =>
    this.log.filter((c) => c.method === method).map((c) => c.params);

  /** Sends an event to the stores listening (`git.changed`, `files.changed`, `chat.status`, …). */
  emit = (event: string, data: unknown): void => {
    for (const cb of this.listeners.get(event) ?? []) cb(data);
    this.push?.(event, data);
  };

  /** The repository changed: `git.changed` for its chat. */
  changed = (): void => this.emit('git.changed', { sessionId: this.sessionId });

  /** The connection opened again (the stores' `onOpen`). */
  reopen = (): void => {
    for (const cb of this.openers) cb();
  };

  // ── the transports ─────────────────────────────────────────────────────────

  /** Answers one request as the service would; rejects with `GitStubError`. */
  request = async (method: string, params: unknown): Promise<unknown> => {
    const p = (params ?? {}) as Record<string, unknown>;
    this.log.push({ method, params: p });
    const gate = this.gates.get(method)?.shift();
    if (gate) await gate;
    const h = this.handlers[method];
    if (!h) throw new GitStubError('METHOD_NOT_FOUND', `No method ${method}`);
    const scripted = this.scripted.get(method)?.[0];
    if (scripted) {
      if (--scripted.times <= 0) this.scripted.get(method)!.shift();
      throw new GitStubError(scripted.code, scripted.message);
    }
    if (this.notARepo) throw new GitStubError(GIT_ERRORS.notARepo, 'not a git repository');
    return h(p);
  };

  /** An `Api` on this repository: requests, and the events `emit` sends. */
  readonly api: Api = {
    status: 'open',
    request: (async (method: string, params: unknown) => {
      try {
        return await this.request(method, params);
      } catch (e) {
        if (e instanceof GitStubError) throw new RequestError(e.code, e.message);
        throw e;
      }
    }) as Api['request'],
    on: ((event: string, cb: (data: unknown) => void) => {
      let set = this.listeners.get(event);
      if (!set) this.listeners.set(event, (set = new Set()));
      set.add(cb);
      return () => set.delete(cb);
    }) as Api['on'],
    onOpen: (cb: () => void) => {
      this.openers.add(cb);
      return () => this.openers.delete(cb);
    },
    onReconnect: () => () => {},
    onStatus: () => () => {},
  } as unknown as Api;

  /** `gitClient` on this repository. */
  client = (sessionId = this.sessionId): GitClient => gitClient(this.api, sessionId);

  /** Serves the `git.*` methods on a fake service; `git.changed` goes out there. */
  serve = (server: FakeServer): void => {
    for (const method of Object.keys(this.handlers)) {
      server.handlers[method] = (params: unknown) =>
        this.request(method, params).catch((e: unknown) => {
          if (e instanceof GitStubError) throw new RpcFail(e.code, e.message);
          throw e;
        });
    }
    this.push = server.push;
  };

  // ── the methods ────────────────────────────────────────────────────────────

  readonly handlers: Record<string, Handler> = {
    'git.status': () => this.status(),
    'git.stage': (p) => this.writing(() => this.stage(p.paths as string[])),
    'git.unstage': (p) => this.writing(() => this.unstage(p.paths as string[])),
    'git.discard': (p) => this.discard(p as Params<'git.discard'>),
    'git.diff': (p) => this.diff(p as Params<'git.diff'>),
    'git.applyHunk': (p) => this.writing(() => this.applyHunk(p as Params<'git.applyHunk'>)),
    'git.commit': (p) => this.writing(() => this.commit(p as Params<'git.commit'>)),
    'git.branches': () => ({ branches: this.branchList() }),
    'git.checkout': (p) => this.writing(() => this.checkout(p as Params<'git.checkout'>)),
    'git.createBranch': (p) =>
      this.writing(() => this.createBranch(p as Params<'git.createBranch'>)),
    'git.deleteBranch': (p) => this.writing(() => this.deleteBranch(p.name as string)),
    'git.fetch': () => this.network(() => this.fetch()),
    'git.pull': () => this.network(() => this.pull()),
    'git.push': (p) => this.network(() => this.pushBranch(p.publish === true)),
    'git.log': (p) => this.logPage(p.skip as number, p.limit as number),
    'git.show': (p) => this.show(p.sha as string),
    'git.stash': (p) => this.writing(() => this.stash(p as Params<'git.stash'>)),
    'git.stashList': () => ({ stashes: this.stashList() }),
    'git.stashApply': (p) => this.writing(() => this.stashApply(p as Params<'git.stashApply'>)),
    'git.stashDrop': (p) => this.writing(() => this.stashDrop(p as Params<'git.stashDrop'>)),
    'git.continue': () => this.writing(() => this.continueSequence()),
    'git.abort': () => this.writing(() => this.abort()),
  };

  /**
   * A write: refused while locked; `git.changed` after it, and after one that
   * stopped on conflicts (`CONFLICT`: it changed the repository too).
   */
  private writing = <T>(run: () => T): T | Record<string, never> => {
    this.refuseLocked();
    let r: T;
    try {
      r = run();
    } catch (e) {
      if (e instanceof GitStubError && e.code === GIT_ERRORS.conflict) this.changed();
      throw e;
    }
    this.changed();
    return r ?? {};
  };

  private refuseLocked = (): void => {
    if (this.locked) {
      throw new GitStubError(
        GIT_ERRORS.locked,
        `fatal: Unable to create '${this.repoRoot}/.git/index.lock': File exists.`,
      );
    }
  };

  private network = <T>(run: () => T): T | Record<string, never> => {
    if (this.needsLogin) {
      throw new GitStubError(
        GIT_ERRORS.auth,
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      );
    }
    return this.writing(run);
  };

  private failed = (message: string): never => {
    throw new GitStubError(GIT_ERRORS.failed, message);
  };

  private refuseOutside = (path: string): void => {
    if (!isInsideChat(this.chatPrefix, path)) {
      throw new GitStubError(FILES_ERRORS.outsideProject, `${path} is outside the chat's folder`);
    }
  };

  /** Status lists it, or git tracks it (what `git.diff` and `git.discard` serve). */
  private known = (path: string): boolean =>
    this.headTree.has(path) ||
    this.index.has(path) ||
    this.status().entries.some((e) => e.path === path || e.orig === path);

  private refuseUnknown = (path: string): void => {
    if (!this.known(path)) {
      this.failed(`error: pathspec '${path}' did not match any file(s) known to git`);
    }
  };

  private modeOf = (modes: Modes, tree: Tree, path: string): string | null =>
    tree.has(path) ? (modes.get(path) ?? FILE_MODE) : null;

  status = (): GitStatus => {
    const head = this.headTree;
    const headModes = this.headCommit?.modes ?? new Map<string, string>();
    const all = [
      ...new Set([...head.keys(), ...this.index.keys(), ...this.worktree.keys()]),
    ].sort();
    let entries: GitEntry[] = [];
    for (const path of all) {
      const conflict = this.conflicts.get(path);
      if (conflict) {
        const [index, worktree] = CONFLICT_SIDES[conflict];
        entries.push({ path, index, worktree, conflicted: true });
        continue;
      }
      const h = head.get(path);
      const i = this.index.get(path);
      const w = this.worktree.get(path);
      const hm = this.modeOf(headModes, head, path);
      const im = this.modeOf(this.indexModes, this.index, path);
      const wm = this.modeOf(this.worktreeModes, this.worktree, path);
      if (i === undefined && h === undefined) {
        if (w !== undefined) {
          entries.push({ path, index: 'untracked', worktree: 'untracked', conflicted: false });
        }
        continue;
      }
      const index: GitFileState =
        h === undefined
          ? 'added'
          : i === undefined
            ? 'deleted'
            : h === i && hm === im
              ? 'unmodified'
              : 'modified';
      // Deleted in the index but on disk again (`D.` and `?`): one entry.
      const worktree: GitFileState =
        i === undefined
          ? w === undefined
            ? 'unmodified'
            : 'untracked'
          : w === undefined
            ? 'deleted'
            : w === i && wm === im
              ? 'unmodified'
              : 'modified';
      if (index !== 'unmodified' || worktree !== 'unmodified') {
        entries.push({ path, index, worktree, conflicted: false });
      }
    }
    entries = this.findRenames(entries, head);
    // The chat's folder first, so a cut falls elsewhere first.
    const inside = (e: GitEntry): number => (isInsideChat(this.chatPrefix, e.path) ? 0 : 1);
    entries.sort((a, b) => inside(a) - inside(b) || a.path.localeCompare(b.path));
    const branch = this.branch === null ? null : this.branches.get(this.branch);
    const upstream = branch?.upstream ?? null;
    const upstreamSha = upstream ? (this.tracking.get(upstream) ?? null) : null;
    const counts = this.aheadBehind(this.head, upstreamSha);
    return {
      repoRoot: this.repoRoot,
      chatPrefix: this.chatPrefix,
      branch: this.branch,
      head: this.head,
      upstream,
      upstreamGone: upstream !== null && upstreamSha === null,
      ahead: upstreamSha ? counts.ahead : 0,
      behind: upstreamSha ? counts.behind : 0,
      defaultRemote: this.defaultRemote(),
      headPushed: this.headPushed(),
      state: this.state,
      ...(this.rebaseStep ? { rebaseStep: { ...this.rebaseStep } } : {}),
      ...(this.stateRef !== undefined ? { stateRef: this.stateRef } : {}),
      ...(this.mergeMessage !== undefined ? { mergeMessage: this.mergeMessage } : {}),
      entries: entries.slice(0, this.statusMax),
      truncated: entries.length > this.statusMax,
    };
  };

  /** A staged delete and a staged add of the same text are a rename (gone from disk). */
  private findRenames = (entries: GitEntry[], head: Tree): GitEntry[] => {
    const deleted = entries.filter((e) => e.index === 'deleted' && e.worktree === 'unmodified');
    const used = new Set<string>();
    const out = entries.map((e) => {
      if (e.index !== 'added' || e.conflicted) return e;
      const text = this.index.get(e.path);
      const from = deleted.find((d) => !used.has(d.path) && head.get(d.path) === text);
      if (!from) return e;
      used.add(from.path);
      return { ...e, orig: from.path, index: 'renamed' as const };
    });
    return out.filter((e) => !(e.index === 'deleted' && used.has(e.path)));
  };

  /** The paths given, with a renamed entry's `orig` beside its path. */
  private withOrigs = (paths: string[]): string[] => {
    const origs = this.status()
      .entries.filter((e) => e.orig !== undefined && paths.includes(e.path))
      .map((e) => e.orig!);
    return [...new Set([...paths, ...origs])];
  };

  /** `git add` of one path, as it is on disk. */
  private stagePath = (p: string): void => {
    const w = this.worktree.get(p);
    if (w === undefined) {
      this.index.delete(p);
      this.indexModes.delete(p);
    } else {
      this.index.set(p, w);
      const mode = this.worktreeModes.get(p);
      if (mode) this.indexModes.set(p, mode);
      else this.indexModes.delete(p);
    }
    this.conflicts.delete(p);
  };

  private stage = (paths: string[]): void => {
    for (const p of this.withOrigs(paths)) this.stagePath(p);
  };

  private unstage = (paths: string[]): void => {
    const head = this.headTree;
    const headModes = this.headCommit?.modes ?? new Map<string, string>();
    for (const p of this.withOrigs(paths)) {
      const h = head.get(p);
      if (h === undefined) this.index.delete(p);
      else this.index.set(p, h);
      const mode = headModes.get(p);
      if (mode) this.indexModes.set(p, mode);
      else this.indexModes.delete(p);
    }
  };

  private discard = (p: Params<'git.discard'>): Result<'git.discard'> => {
    for (const path of p.paths) this.refuseOutside(path);
    for (const path of p.paths) this.refuseUnknown(path);
    const untracked = p.paths.filter((path) => !this.index.has(path) && this.worktree.has(path));
    const toBin = p.trash ?? this.hasBin;
    if (p.dryRun) return { trashed: this.hasBin };
    this.refuseLocked();
    if (untracked.length > 0 && toBin) {
      if (!this.hasBin) throw new GitStubError(FILES_ERRORS.trashFailed, 'There is no bin here.');
      if (this.binRefuses) throw new GitStubError(FILES_ERRORS.trashFailed, this.binRefuses);
    }
    for (const path of p.paths) {
      const i = this.index.get(path);
      if (i === undefined) this.write(path, null);
      else {
        this.worktree.set(path, i);
        const mode = this.indexModes.get(path);
        if (mode) this.worktreeModes.set(path, mode);
        else this.worktreeModes.delete(path);
      }
    }
    this.changed();
    return { trashed: untracked.length > 0 && toBin };
  };

  /** The two sides a diff compares, with their modes. */
  private sides = (p: Params<'git.diff'>) => {
    const path = p.path;
    if (p.commit !== undefined) {
      const c = this.commitOf(p.commit);
      const parent = c.parents[0] ? this.commits.get(c.parents[0])! : null;
      const ptree = parent?.tree ?? new Map<string, string>();
      const pmodes = parent?.modes ?? new Map<string, string>();
      const from = p.orig ?? path;
      return {
        old: ptree.get(from) ?? null,
        new: c.tree.get(path) ?? null,
        oldMode: this.modeOf(pmodes, ptree, from),
        newMode: this.modeOf(c.modes, c.tree, path),
        ...(p.orig ? { orig: p.orig } : {}),
      };
    }
    if (p.staged) {
      this.refuseUnknown(path);
      const entry = this.status().entries.find((e) => e.path === path);
      const orig = entry?.index === 'renamed' ? entry.orig : undefined;
      const head = this.headTree;
      const from = orig ?? path;
      return {
        old: head.get(from) ?? null,
        new: this.index.get(path) ?? null,
        oldMode: this.modeOf(this.headCommit?.modes ?? new Map(), head, from),
        newMode: this.modeOf(this.indexModes, this.index, path),
        ...(orig ? { orig } : {}),
      };
    }
    this.refuseUnknown(path);
    return {
      old: this.index.get(path) ?? null,
      new: this.worktree.get(path) ?? null,
      oldMode: this.modeOf(this.indexModes, this.index, path),
      newMode: this.modeOf(this.worktreeModes, this.worktree, path),
    };
  };

  diff = (p: Params<'git.diff'>): GitDiff => {
    const s = this.sides(p);
    const base = {
      path: p.path,
      ...(s.orig ? { orig: s.orig } : {}),
      oldMode: s.oldMode,
      newMode: s.newMode,
    };
    if (this.binary.has(p.path) || this.tooLarge.has(p.path)) {
      return {
        ...base,
        binary: this.binary.has(p.path),
        tooLarge: this.tooLarge.has(p.path),
        oldText: null,
        newText: null,
        hunks: [],
        hunksTruncated: false,
      };
    }
    const hunks = hunksOf(s.old, s.new);
    return {
      ...base,
      binary: false,
      tooLarge: false,
      oldText: s.old,
      newText: s.new,
      hunks: hunks.slice(0, this.hunksMax),
      hunksTruncated: hunks.length > this.hunksMax,
    };
  };

  private applyHunk = (p: Params<'git.applyHunk'>): void => {
    this.refuseOutside(p.path);
    const staged = p.action === 'unstage';
    // Its own fresh diff, never the lines a client saw.
    const now = this.known(p.path)
      ? this.diff({ sessionId: this.sessionId, path: p.path, staged })
      : null;
    const h = now?.hunks.find((x) => sameHunk(x.id, p.hunk));
    if (!h) throw new GitStubError(GIT_ERRORS.stale, 'The file changed since. Look again.');
    if (p.action === 'stage') this.index.set(p.path, applyTo(this.index.get(p.path), h, false));
    if (p.action === 'unstage') {
      const back = applyTo(this.index.get(p.path), h, true);
      if (back === '' && !this.headTree.has(p.path)) this.index.delete(p.path);
      else this.index.set(p.path, back);
    }
    if (p.action === 'discard') {
      this.worktree.set(p.path, applyTo(this.worktree.get(p.path), h, true));
    }
  };

  private commit = (p: Params<'git.commit'>): Result<'git.commit'> => {
    if (this.conflicts.size > 0) {
      this.failed(
        "error: Committing is not possible because you have unmerged files.\nhint: Fix them up in the work tree, and then use 'git add/rm <file>'\nhint: as appropriate to mark resolution and make a commit.\nfatal: Exiting because of an unresolved conflict.",
      );
    }
    const same =
      this.index.size === this.headTree.size &&
      [...this.index].every(([k, v]) => this.headTree.get(k) === v) &&
      this.status().entries.every((e) => e.index === 'unmodified' || e.index === 'untracked');
    if (same && !p.amend && this.state !== 'merging') {
      this.failed(
        `On branch ${this.branch ?? '(no branch)'}\nnothing to commit, working tree clean`,
      );
    }
    if (this.hookFails !== null) {
      const output = this.hookFails;
      this.hookFails = null;
      throw new GitStubError(GIT_ERRORS.hookFailed, output);
    }
    const message = p.description ? `${p.summary}\n\n${p.description}` : p.summary;
    return { sha: this.commitIndex(message, p.amend) };
  };

  private branchList = (): GitBranch[] => {
    const local: GitBranch[] = [...this.branches]
      .filter(([name, b]) => b.sha !== null || name === this.branch)
      .map(([name, b]) => {
        const up = b.upstream ? (this.tracking.get(b.upstream) ?? null) : null;
        const c = this.aheadBehind(b.sha, up);
        return {
          name,
          remote: null,
          upstream: b.upstream,
          ahead: up ? c.ahead : 0,
          behind: up ? c.behind : 0,
          current: name === this.branch,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const remoteOnly: GitBranch[] = [...this.tracking.keys()]
      .map((ref) => {
        const slash = ref.indexOf('/');
        return { remote: ref.slice(0, slash), name: ref.slice(slash + 1) };
      })
      .filter((r) => r.name !== 'HEAD' && !this.branches.has(r.name))
      .map((r) => ({ ...r, upstream: null, ahead: 0, behind: 0, current: false }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.remote.localeCompare(b.remote));
    return [...local, ...remoteOnly];
  };

  /** Tracked files with changes, staged or not. */
  private changedPaths = (): string[] =>
    this.status()
      .entries.filter((e) => e.index !== 'untracked')
      .map((e) => e.path);

  /** Untracked files that the tree `to` would overwrite. */
  private untrackedInTheWay = (to: Tree): string[] =>
    this.status()
      .entries.filter(
        (e) =>
          e.index === 'untracked' && to.has(e.path) && to.get(e.path) !== this.worktree.get(e.path),
      )
      .map((e) => e.path);

  /**
   * Refuses a move to `to` that would overwrite local changes or untracked
   * files: `DIRTY` for a checkout, git's own refusal (`GIT_FAILED`) for a pull.
   */
  private refuseDirty = (to: Tree, action: 'checkout' | 'merge'): void => {
    const code = action === 'checkout' ? GIT_ERRORS.dirty : GIT_ERRORS.failed;
    const from = this.headTree;
    const blocked = this.changedPaths().filter((p) => from.get(p) !== to.get(p));
    if (blocked.length > 0) {
      throw new GitStubError(
        code,
        `error: Your local changes to the following files would be overwritten by ${action}:\n${list(blocked)}\nPlease commit your changes or stash them before you ${action === 'checkout' ? 'switch branches' : 'merge'}.\nAborting`,
      );
    }
    const untracked = this.untrackedInTheWay(to);
    if (untracked.length > 0) {
      throw new GitStubError(
        code,
        `error: The following untracked working tree files would be overwritten by ${action}:\n${list(untracked)}\nPlease move or remove them before you ${action === 'checkout' ? 'switch branches' : 'merge'}.\nAborting`,
      );
    }
  };

  private checkout = (p: Params<'git.checkout'>): void => {
    const name = p.branch;
    let target = this.branches.get(name);
    if (p.remote !== undefined) {
      if (target) this.failed(`fatal: a branch named '${name}' already exists`);
      const ref = `${p.remote}/${name}`;
      const sha = this.tracking.get(ref);
      if (!sha) this.failed(`fatal: invalid reference: ${ref}`);
      target = { sha: sha!, upstream: ref };
    }
    if (!target) {
      // `git switch`'s guess: the one remote that has it.
      const refs = [...this.tracking.keys()].filter((r) => r.slice(r.indexOf('/') + 1) === name);
      if (refs.length !== 1) this.failed(`fatal: invalid reference: ${name}`);
      target = { sha: this.tracking.get(refs[0]!)!, upstream: refs[0]! };
    }
    const to = target.sha ? this.commits.get(target.sha)! : null;
    this.refuseDirty(to?.tree ?? new Map(), 'checkout');
    if (!this.branches.has(name)) this.branches.set(name, target);
    this.follow(to);
    this.branch = name;
    this.detachedAt = null;
  };

  /** Unchanged files follow commit `to`; changed ones stay as they are. */
  private follow = (to: Commit | null): void => {
    const kept = new Set(this.changedPaths());
    const from = this.headTree;
    const tree = to?.tree ?? new Map<string, string>();
    for (const p of new Set([...from.keys(), ...tree.keys()])) {
      if (kept.has(p)) continue;
      const t = tree.get(p);
      const mode = to?.modes.get(p);
      for (const [side, modes] of [
        [this.index, this.indexModes],
        [this.worktree, this.worktreeModes],
      ] as const) {
        if (t === undefined) side.delete(p);
        else side.set(p, t);
        if (mode) modes.set(p, mode);
        else modes.delete(p);
      }
    }
  };

  private resolve = (ref: string): string => {
    const sha =
      this.branches.get(ref)?.sha ??
      this.tracking.get(ref) ??
      [...this.commits.keys()].find((s) => s.startsWith(ref));
    if (!sha) return this.failed(`fatal: not a valid object name: '${ref}'`);
    return sha;
  };

  private createBranch = (p: Params<'git.createBranch'>): void => {
    if (this.branches.has(p.name)) this.failed(`fatal: a branch named '${p.name}' already exists`);
    const sha = p.from !== undefined ? this.resolve(p.from) : this.head;
    if (!sha) this.failed(`fatal: not a valid object name: '${this.branch ?? 'HEAD'}'`);
    this.branches.set(p.name, { sha, upstream: null });
    if (p.checkout) this.checkout({ sessionId: this.sessionId, branch: p.name });
  };

  private deleteBranch = (name: string): void => {
    const b = this.branches.get(name);
    if (!b) this.failed(`error: branch '${name}' not found`);
    if (name === this.branch) {
      this.failed(`error: cannot delete branch '${name}' used by worktree at '${this.repoRoot}'`);
    }
    const up = b!.upstream ? this.tracking.get(b!.upstream) : undefined;
    const into = up ?? this.head;
    if (b!.sha && !(into && this.ancestors(into).has(b!.sha))) {
      this.failed(
        `error: the branch '${name}' is not fully merged\nhint: If you are sure you want to delete it, run 'git branch -D ${name}'`,
      );
    }
    this.branches.delete(name);
  };

  /** Brings every remote's branches (and prunes the ones gone). */
  private fetch = (): void => {
    this.tracking.clear();
    for (const [ref, sha] of this.remote) this.tracking.set(ref, sha);
  };

  private pull = (): void => {
    this.fetch();
    const b = this.branch === null ? null : this.branches.get(this.branch);
    if (!b) return this.failed('You are not currently on a branch.');
    if (!b.upstream) return this.failed('There is no tracking information for the current branch.');
    const theirs = this.tracking.get(b.upstream);
    if (!theirs) {
      return this.failed(
        `Your configuration specifies to merge with the ref 'refs/heads/${this.branch}'\nfrom the remote, but no such ref was fetched.`,
      );
    }
    if (theirs === b.sha || (b.sha && this.ancestors(b.sha).has(theirs))) return;
    const theirCommit = this.commits.get(theirs)!;
    if (!b.sha || this.ancestors(theirs).has(b.sha)) {
      // Fast-forward.
      this.refuseDirty(theirCommit.tree, 'merge');
      this.follow(theirCommit);
      b.sha = theirs;
      return;
    }
    if (this.pullStrategy === 'unset') {
      throw new GitStubError(
        GIT_ERRORS.diverged,
        'hint: You have divergent branches and need to specify how to reconcile them.\nfatal: Need to specify how to reconcile divergent branches.',
      );
    }
    this.refuseDirty(theirCommit.tree, 'merge');
    const base = this.mergeBase(b.sha, theirs);
    const merged = merge3(base?.tree ?? new Map(), this.headTree, theirCommit.tree);
    if (merged.conflicts.length > 0) {
      if (this.pullStrategy === 'merge') {
        this.startMerge({ ref: b.upstream, conflicts: merged.conflicts });
        this.mergeHead = theirs;
      } else {
        this.startRebase({ ref: b.upstream, done: 1, total: 1, conflicts: merged.conflicts });
      }
      for (const [p, t] of merged.tree) {
        if (merged.conflicts.includes(p)) continue;
        this.index.set(p, t);
        this.worktree.set(p, t);
      }
      throw new GitStubError(
        GIT_ERRORS.conflict,
        `${merged.conflicts.map((p) => `CONFLICT (content): Merge conflict in ${p}`).join('\n')}\nAutomatic merge failed; fix conflicts and then commit the result.`,
      );
    }
    const ours = this.headCommit!;
    const sha = this.makeCommit(
      merged.tree,
      new Map(),
      this.pullStrategy === 'merge' ? [b.sha, theirs] : [theirs],
      this.pullStrategy === 'merge' ? `Merge branch '${b.upstream}'` : ours.message,
    );
    this.follow(this.commits.get(sha)!);
    b.sha = sha;
  };

  private pushBranch = (publish: boolean): void => {
    if (this.branch === null) this.failed('fatal: You are not currently on a branch.');
    const name = this.branch!;
    const b = this.branches.get(name)!;
    if (!b.sha) this.failed(`error: src refspec ${name} does not match any`);
    if (!b.upstream && !publish) {
      this.failed(
        `fatal: The current branch ${name} has no upstream branch.\nTo push the current branch and set the remote as upstream, use\n\n    git push --set-upstream origin ${name}\n`,
      );
    }
    const remote = this.defaultRemote();
    if (!b.upstream && !remote) this.failed('fatal: No configured push destination.');
    const ref = b.upstream ?? `${remote}/${name}`;
    const there = this.remote.get(ref);
    if (there && !this.ancestors(b.sha!).has(there)) {
      throw new GitStubError(
        GIT_ERRORS.rejected,
        ` ! [rejected]        ${name} -> ${name} (fetch first)\nerror: failed to push some refs`,
      );
    }
    this.remote.set(ref, b.sha!);
    this.tracking.set(ref, b.sha!);
    if (publish && !b.upstream) b.upstream = ref;
  };

  /** Commits reachable from HEAD in `--topo-order`: a merge, its second parent's line, then its first's. */
  private history = (): string[] => {
    const post: string[] = [];
    const seen = new Set<string>();
    const visit = (sha: string): void => {
      if (seen.has(sha)) return;
      seen.add(sha);
      for (const p of this.commits.get(sha)!.parents) visit(p);
      post.push(sha);
    };
    if (this.head) visit(this.head);
    return post.reverse();
  };

  private logPage = (skip: number, limit: number): Result<'git.log'> => {
    const all = this.history();
    return {
      commits: all.slice(skip, skip + limit).map((sha) => this.commitInfo(sha)),
      more: all.length > skip + limit,
    };
  };

  private show = (sha: string): GitCommitDetail => {
    const c = this.commitOf(sha);
    const parent = c.parents[0] ? this.commits.get(c.parents[0])!.tree : new Map<string, string>();
    let files: GitCommitFile[] = [];
    for (const p of [...new Set([...parent.keys(), ...c.tree.keys()])].sort()) {
      const a = parent.get(p);
      const b = c.tree.get(p);
      if (a === b) continue;
      files.push({
        path: p,
        state: a === undefined ? 'added' : b === undefined ? 'deleted' : 'modified',
      });
    }
    // Renames: a delete and an add of the same text.
    const used = new Set<string>();
    files = files
      .map((f) => {
        if (f.state !== 'added') return f;
        const from = files.find(
          (d) =>
            d.state === 'deleted' && !used.has(d.path) && parent.get(d.path) === c.tree.get(f.path),
        );
        if (!from) return f;
        used.add(from.path);
        return { path: f.path, orig: from.path, state: 'renamed' as const };
      })
      .filter((f) => !(f.state === 'deleted' && used.has(f.path)));
    return {
      ...this.commitInfo(c.sha),
      message: c.message,
      files: files.slice(0, this.showMax),
      truncated: files.length > this.showMax,
    };
  };

  private stash = (p: Params<'git.stash'>): Result<'git.stash'> => {
    const head = this.headTree;
    const untracked = [...this.worktree.keys()].filter((k) => !this.index.has(k) && !head.has(k));
    const tracked = this.changedPaths();
    if (tracked.length === 0 && !(p.includeUntracked && untracked.length > 0)) {
      return { stashed: false };
    }
    if (!this.head) this.failed('You do not have the initial commit yet');
    const worktree = copy(this.worktree);
    if (!p.includeUntracked) for (const k of untracked) worktree.delete(k);
    const short = this.head!.slice(0, 7);
    const where = this.branch ?? '(no branch)';
    const sha = sha1(`stash ${++this.counter}`);
    this.stashes.unshift({
      sha,
      message: p.message
        ? `On ${where}: ${p.message}`
        : `WIP on ${where}: ${short} ${summaryOf(this.headCommit!.message)}`,
      time: this.tick(),
      index: copy(this.index),
      worktree,
      base: copy(head),
    });
    const next = copy(head);
    if (!p.includeUntracked) for (const k of untracked) next.set(k, this.worktree.get(k)!);
    this.index = copy(head);
    this.worktree = next;
    this.indexModes = copy(this.headCommit!.modes);
    this.worktreeModes = copy(this.headCommit!.modes);
    return { stashed: true, sha };
  };

  private stashList = (): GitStash[] =>
    this.stashes.map((s, index) => ({
      index,
      name: `stash@{${index}}`,
      sha: s.sha,
      message: s.message,
      time: s.time,
    }));

  /** The stash at `index`, which must still be `expect` (`STALE`). */
  private stashAt = (index: number, expect: string): Stash => {
    const s = this.stashes[index];
    if (!s) this.failed(`error: stash@{${index}} is not a valid reference`);
    if (s!.sha !== expect) {
      throw new GitStubError(GIT_ERRORS.stale, `stash@{${index}} is another stash now.`);
    }
    return s!;
  };

  private stashApply = (p: Params<'git.stashApply'>): void => {
    const s = this.stashAt(p.index, p.expect);
    const touched = [...new Set([...s.worktree.keys(), ...s.base.keys()])].filter(
      (path) => s.worktree.get(path) !== s.base.get(path),
    );
    const mine = new Set(this.status().entries.map((e) => e.path));
    const blocked = touched.filter((path) => mine.has(path));
    if (blocked.length > 0) {
      this.failed(
        `error: Your local changes to the following files would be overwritten by merge:\n${list(blocked)}\nPlease commit your changes or stash them before you merge.\nAborting`,
      );
    }
    const head = this.headTree;
    const conflicts: string[] = [];
    for (const path of touched) {
      const t = s.worktree.get(path);
      const h = head.get(path);
      if (h !== s.base.get(path) && h !== t) {
        // HEAD moved on that file since the stash: both changed it.
        conflicts.push(path);
        this.conflicts.set(path, 'both-modified');
        this.worktree.set(
          path,
          `<<<<<<< Updated upstream\n${h ?? ''}=======\n${t ?? ''}>>>>>>> Stashed changes\n`,
        );
        continue;
      }
      if (t === undefined) this.worktree.delete(path);
      else this.worktree.set(path, t);
    }
    if (conflicts.length > 0) {
      throw new GitStubError(
        GIT_ERRORS.conflict,
        `${conflicts.map((c) => `CONFLICT (content): Merge conflict in ${c}`).join('\n')}\nThe stash entry is kept in case you need it again.`,
      );
    }
    if (p.pop) this.stashes.splice(p.index, 1);
  };

  private stashDrop = (p: Params<'git.stashDrop'>): void => {
    this.stashAt(p.index, p.expect);
    this.stashes.splice(p.index, 1);
  };

  private continueSequence = (): void => {
    if (this.state === 'none') this.failed('fatal: No rebase in progress?');
    if (this.conflicts.size > 0) {
      this.failed(
        'error: you must edit all merge conflicts and then\nmark them as resolved using git add',
      );
    }
    const message = this.mergeMessage ?? this.headCommit?.message ?? 'Continued';
    this.commitIndex(message, false);
    this.end();
  };

  private abort = (): void => {
    if (this.state === 'none' || !this.before) {
      this.failed('fatal: There is no merge to abort (MERGE_HEAD missing).');
    }
    const b = this.before!;
    this.branch = b.branch;
    this.detachedAt = b.branch === null ? b.head : null;
    this.branches.clear();
    for (const [k, v] of b.branches) this.branches.set(k, { ...v });
    this.index = copy(b.index);
    this.worktree = copy(b.worktree);
    this.end();
  };

  // ── internals ──────────────────────────────────────────────────────────────

  private tick = (): number => (this.clock += 60_000);

  private makeCommit = (tree: Tree, modes: Modes, parents: string[], message: string): string => {
    const time = this.tick();
    const sha = sha1(`${++this.counter}\n${message}\n${parents.join(',')}`);
    this.commits.set(sha, {
      sha,
      parents,
      ...AUTHOR,
      time,
      message,
      tree: copy(tree),
      modes: copy(modes),
    });
    return sha;
  };

  /**
   * Commits the index on HEAD (amending replaces it); returns the sha. A
   * merge, cherry-pick or revert in progress is concluded by it (as git does);
   * a rebase or `am` goes on.
   */
  private commitIndex = (message: string, amend: boolean): string => {
    const head = this.head;
    const parents = amend
      ? head
        ? this.commits.get(head)!.parents
        : []
      : [
          ...(head ? [head] : []),
          ...(this.state === 'merging' && this.mergeHead ? [this.mergeHead] : []),
        ];
    const sha = this.makeCommit(this.index, this.indexModes, parents, message);
    if (this.branch === null) this.detachedAt = sha;
    else this.branches.get(this.branch)!.sha = sha;
    if (['merging', 'cherry-picking', 'reverting'].includes(this.state)) this.end();
    return sha;
  };

  private begin = (state: GitSequenceState, ref: string, conflicts: ConflictSpec[]): void => {
    this.before = {
      branch: this.branch,
      head: this.head,
      branches: new Map([...this.branches].map(([k, v]) => [k, { ...v }])),
      index: copy(this.index),
      worktree: copy(this.worktree),
    };
    this.state = state;
    this.stateRef = ref;
    for (const c of conflicts) {
      const { path, kind } =
        typeof c === 'string' ? { path: c, kind: 'both-modified' as const } : c;
      this.conflicts.set(path, kind);
      const ours = this.worktree.get(path) ?? '';
      if (kind === 'deleted-by-us') this.worktree.set(path, 'theirs\n');
      else if (kind === 'deleted-by-them') this.worktree.set(path, ours);
      else this.worktree.set(path, `<<<<<<< HEAD\n${ours}=======\ntheirs\n>>>>>>> ${ref}\n`);
    }
  };

  private end = (): void => {
    this.state = 'none';
    this.rebaseStep = undefined;
    this.stateRef = undefined;
    this.mergeMessage = undefined;
    this.mergeHead = null;
    this.before = null;
    this.conflicts.clear();
  };

  private commitOf = (sha: string): Commit => {
    const full = [...this.commits.keys()].find((s) => s === sha || s.startsWith(sha));
    if (!full) return this.failed(`fatal: bad object ${sha}`);
    return this.commits.get(full)!;
  };

  private commitInfo = (sha: string): GitCommit => {
    const c = this.commits.get(sha)!;
    return {
      sha: c.sha,
      parents: [...c.parents],
      author: c.author,
      email: c.email,
      time: c.time,
      summary: summaryOf(c.message),
    };
  };

  private ancestors = (sha: string): Set<string> => {
    const seen = new Set<string>();
    const stack = [sha];
    while (stack.length) {
      const s = stack.pop()!;
      if (seen.has(s)) continue;
      seen.add(s);
      stack.push(...(this.commits.get(s)?.parents ?? []));
    }
    return seen;
  };

  /** The newest commit both reach. */
  private mergeBase = (a: string, b: string): Commit | null => {
    const theirs = this.ancestors(b);
    const common = [...this.ancestors(a)].filter((s) => theirs.has(s));
    return common.map((s) => this.commits.get(s)!).sort((x, y) => y.time - x.time)[0] ?? null;
  };

  private aheadBehind = (
    ours: string | null,
    theirs: string | null,
  ): { ahead: number; behind: number } => {
    const a = ours ? this.ancestors(ours) : new Set<string>();
    const b = theirs ? this.ancestors(theirs) : new Set<string>();
    return {
      ahead: [...a].filter((x) => !b.has(x)).length,
      behind: [...b].filter((x) => !a.has(x)).length,
    };
  };

  /** `origin`, else the only remote. */
  private defaultRemote = (): string | null => {
    if (this.remotes.has('origin')) return 'origin';
    return this.remotes.size === 1 ? [...this.remotes][0]! : null;
  };

  /** HEAD is reachable from a remote-tracking ref (`git branch -r --contains HEAD`). */
  private headPushed = (): boolean => {
    const head = this.head;
    return !!head && [...this.tracking.values()].some((sha) => this.ancestors(sha).has(head));
  };
}

/**
 * A repository showing every kind of entry, for list and marker tests: the
 * chat in `packages/a` of a monorepo, two files staged in `packages/b`
 * (elsewhere), and a merge of `feature/x` in progress (unless `merging: false`).
 *
 * - `packages/a/modified.ts`: modified, unstaged (M);
 * - `packages/a/staged.ts`: modified, staged (M);
 * - `packages/a/both.ts`: staged, then modified again;
 * - `packages/a/added.ts`: added (A);
 * - `packages/a/deleted.ts`: deleted, unstaged (D);
 * - `packages/a/new-name.ts`: renamed from `packages/a/old-name.ts` (R);
 * - `packages/a/untracked.ts`: untracked (U);
 * - `packages/a/back.ts`: deleted in the index, on disk again (`deleted`/`untracked`);
 * - `packages/a/run.sh`: only its mode changed (M);
 * - merging: `packages/a/conflict.ts` both modified, `packages/a/both-added.ts`
 *   both added, `packages/a/gone.ts` deleted by us;
 * - `packages/b/one.ts`, `packages/b/two.ts`: staged, outside the chat's folder.
 *
 * `copied`, `typechange` and `ignored` never come from the stub's own model:
 * `withRareStates` adds one entry of each.
 */
export const everyState = (o: { merging?: boolean } = {}): GitStub => {
  const stub = new GitStub({
    chatPrefix: 'packages/a',
    origin: true,
    files: {
      'packages/a/modified.ts': 'a\n',
      'packages/a/staged.ts': 'a\n',
      'packages/a/both.ts': 'a\n',
      'packages/a/deleted.ts': 'a\n',
      'packages/a/old-name.ts': 'moved\n',
      'packages/a/back.ts': 'back\n',
      'packages/a/run.sh': 'echo hi\n',
      'packages/a/conflict.ts': 'ours\n',
      'packages/a/gone.ts': 'gone\n',
      'packages/b/one.ts': '1\n',
      'packages/b/two.ts': '2\n',
      'README.md': '# app\n',
    },
  });
  stub.write('packages/a/modified.ts', 'a\nb\n');
  stub.stageText('packages/a/staged.ts', 'a\nstaged\n');
  stub.stageText('packages/a/both.ts', 'a\nstaged\n');
  stub.write('packages/a/both.ts', 'a\nstaged\nthen more\n');
  stub.stageText('packages/a/added.ts', 'new\n');
  stub.write('packages/a/deleted.ts', null);
  stub.stageText('packages/a/old-name.ts', null);
  stub.stageText('packages/a/new-name.ts', 'moved\n');
  stub.write('packages/a/untracked.ts', 'mine\n');
  stub.stageText('packages/a/back.ts', null);
  stub.write('packages/a/back.ts', 'back again\n');
  stub.chmod('packages/a/run.sh', '100755');
  stub.stageText('packages/b/one.ts', '1\nmore\n');
  stub.stageText('packages/b/two.ts', '2\nmore\n');
  if (o.merging !== false) {
    stub.startMerge({
      ref: 'feature/x',
      conflicts: [
        'packages/a/conflict.ts',
        { path: 'packages/a/both-added.ts', kind: 'both-added' },
        { path: 'packages/a/gone.ts', kind: 'deleted-by-us' },
      ],
    });
  }
  return stub;
};

/** `status` with one `copied`, one `typechange` and one `ignored` entry added. */
export const withRareStates = (status: GitStatus): GitStatus => ({
  ...status,
  entries: [
    ...status.entries,
    {
      path: 'packages/a/copy.ts',
      orig: 'packages/a/modified.ts',
      index: 'copied',
      worktree: 'unmodified',
      conflicted: false,
    },
    { path: 'packages/a/link', index: 'typechange', worktree: 'unmodified', conflicted: false },
    { path: 'packages/a/dist/out.js', index: 'ignored', worktree: 'ignored', conflicted: false },
  ] satisfies GitEntry[],
});
