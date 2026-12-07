/**
 * An in-memory git repository answering the `git.*` methods the way the
 * service does, for the app's tests (the Git panel, the diff tabs, the Files
 * tree). It keeps HEAD's tree, the index and the worktree as maps of path to
 * text, commits with their parents, local and remote branches, stashes and a
 * merge, rebase or cherry-pick in progress; statuses, diffs and hunks are
 * worked out from them. Every error code can be had: most come about
 * naturally (`STALE`, `DIRTY`, `DIVERGED`, `OUTSIDE_PROJECT`, `GIT_FAILED`),
 * the rest through a switch (`notARepo`, `needsLogin`, `locked`, `hookFails`,
 * `binRefuses`) or `fail`.
 *
 * Three ways in:
 * - `stub.api`: an `Api` (requests, events) for the stores;
 * - `stub.client()`: `gitClient(stub.api, sessionId)`;
 * - `stub.serve(server)`: its handlers on a `FakeServer`, `git.changed` pushed there.
 *
 * Simplifications: lines are split on `\n` (a file without a last newline
 * gets one), renames are found only for identical content, and Continue
 * finishes the whole rebase or cherry-pick at once.
 */
import { createHash } from 'node:crypto';
import {
  FILES_ERRORS,
  GIT_ERRORS,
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
  type GitSequenceState,
  type GitStash,
  type GitStatus,
  type Params,
  type Result,
  type GitMethodName,
} from '@threadgarden/protocol';
import { gitClient, type GitClient } from '../../src/lib/git/git-client';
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

type Tree = Map<string, string>;
type Commit = {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  message: string;
  tree: Tree;
};
type Branch = { sha: string | null; upstream: string | null };
type Stash = { message: string; time: number; index: Tree; worktree: Tree; base: Tree };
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
  /** With `files`: an `origin` that has the first commit, as the branch's upstream. */
  origin?: boolean;
};

const AUTHOR = { author: 'Wobble', email: 'wobble@example.com' };
const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');
const linesOf = (text: string | undefined | null): string[] => {
  if (!text) return [];
  const l = text.split('\n');
  if (l.at(-1) === '') l.pop();
  return l;
};
const textOf = (lines: string[]): string => (lines.length ? `${lines.join('\n')}\n` : '');
const copy = (t: Tree): Tree => new Map(t);
const sameTree = (a: Tree, b: Tree): boolean =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
const summaryOf = (message: string): string => message.split('\n')[0] ?? '';

/** The edit script between two line lists (LCS; files in tests are small). */
const editScript = (a: string[], b: string[]): { op: ' ' | '-' | '+'; line: string }[] => {
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: { op: ' ' | '-' | '+'; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push({ op: ' ', line: a[i]! });
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      out.push({ op: '+', line: b[j]! });
      j++;
    } else {
      out.push({ op: '-', line: a[i]! });
      i++;
    }
  }
  return out;
};

const range = (start: number, count: number): string =>
  count === 1 ? `${start}` : `${start},${count}`;

/**
 * The hunks between two texts, as `git diff -U<context>` cuts them, each
 * with its id (`GitHunkId`: ranges plus the sha1 of its lines).
 */
export const hunksOf = (oldText: string | null, newText: string | null, context = 3): GitHunk[] => {
  const script = editScript(linesOf(oldText), linesOf(newText));
  const changed = script.flatMap((s, k) => (s.op === ' ' ? [] : [k]));
  if (changed.length === 0) return [];
  // Groups of changes whose context touches or overlaps.
  const groups: [number, number][] = [];
  for (const k of changed) {
    const last = groups.at(-1);
    if (last && k - last[1] <= 2 * context + 1) last[1] = k;
    else groups.push([k, k]);
  }
  // Line numbers before each script step.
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
    const from = Math.max(0, first - context);
    const to = Math.min(script.length - 1, last + context);
    const part = script.slice(from, to + 1);
    const lines = part.map((s) => `${s.op}${s.line}`);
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

/** `text` with the hunk's range on one side replaced by its other side. */
const applyTo = (text: string | undefined, h: GitHunk, reverse: boolean): string => {
  const lines = linesOf(text);
  const start = reverse ? h.id.newStart : h.id.oldStart;
  const count = reverse ? h.id.newLines : h.id.oldLines;
  const keep = reverse ? '+' : '-';
  const put = h.lines.filter((l) => l[0] !== keep && l[0] !== '\\').map((l) => l.slice(1));
  lines.splice(count === 0 ? start : start - 1, count, ...put);
  return textOf(lines);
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
  /** Most entries `git.status` lists. */
  statusMax = GIT_STATUS_MAX;

  // ── the repository ─────────────────────────────────────────────────────────
  readonly commits = new Map<string, Commit>();
  /** Local branches. */
  readonly branches = new Map<string, Branch>();
  /** Remote-tracking refs as last fetched (`origin/main` → sha). */
  readonly tracking = new Map<string, string>();
  /** The remote itself (what a fetch would bring): `origin/main` → sha. */
  readonly remote = new Map<string, string>();
  /** The current branch; null on a detached HEAD (`detachedAt`). */
  branch: string | null;
  private detachedAt: string | null = null;
  index: Tree;
  worktree: Tree;
  readonly conflicts = new Set<string>();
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
    if (o.files) {
      const tree = new Map(Object.entries(o.files));
      const sha = this.makeCommit(tree, [], 'First commit');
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

  /** HEAD's tree. */
  get headTree(): Tree {
    const h = this.head;
    return h ? this.commits.get(h)!.tree : new Map();
  }

  /** Writes a file in the worktree as Claude or an editor would (null: deletes it). No event. */
  write = (path: string, text: string | null): void => {
    if (text === null) this.worktree.delete(path);
    else this.worktree.set(path, text);
  };

  /** Writes files and stages them (`git add`). */
  stageText = (path: string, text: string | null): void => {
    this.write(path, text);
    if (text === null) this.index.delete(path);
    else this.index.set(path, text);
  };

  /** Commits files straight away (their text staged and committed); returns the sha. */
  commitFiles = (files: Record<string, string | null>, message = 'Change'): string => {
    for (const [p, t] of Object.entries(files)) this.stageText(p, t);
    return this.commitIndex(message, false);
  };

  /**
   * Someone else pushed to `origin/<branch>`: a commit on top of the remote's
   * (or this branch's) tip there, seen after a fetch.
   */
  remoteCommit = (
    branch: string,
    files: Record<string, string | null>,
    message = 'Theirs',
  ): string => {
    const ref = `origin/${branch}`;
    const base = this.remote.get(ref) ?? this.branches.get(branch)?.sha ?? null;
    const tree = base ? copy(this.commits.get(base)!.tree) : new Map<string, string>();
    for (const [p, t] of Object.entries(files)) {
      if (t === null) tree.delete(p);
      else tree.set(p, t);
    }
    const sha = this.makeCommit(tree, base ? [base] : [], message);
    this.remote.set(ref, sha);
    return sha;
  };

  /** Leaves HEAD detached at `sha` (HEAD's own by default). */
  detach = (sha = this.head): void => {
    this.detachedAt = sha;
    this.branch = null;
  };

  /**
   * Puts a merge in progress: `path`s conflicted (their text with conflict
   * markers in the worktree), the message prepared as `MERGE_MSG`.
   */
  startMerge = (o: { ref: string; conflicts: string[]; message?: string }): void => {
    this.begin('merging', o.ref, o.conflicts);
    this.mergeMessage = o.message ?? `Merge branch '${o.ref}'`;
    this.mergeHead = this.branches.get(o.ref)?.sha ?? this.tracking.get(o.ref) ?? null;
  };

  /** Puts a rebase in progress, stopped at step `done` of `total` on these conflicts. */
  startRebase = (o: { ref: string; done: number; total: number; conflicts: string[] }): void => {
    this.begin('rebasing', o.ref, o.conflicts);
    this.rebaseStep = { done: o.done, total: o.total };
  };

  /** Puts a cherry-pick in progress on these conflicts. */
  startCherryPick = (o: { ref: string; conflicts: string[]; message?: string }): void => {
    this.begin('cherry-picking', o.ref, o.conflicts);
    this.mergeMessage = o.message ?? 'Picked';
  };

  /** The next `times` calls of `method` fail with `code` (git's `message`). */
  fail = (method: GitMethodName, code: string, message: string = code, times = 1): void => {
    const list = this.scripted.get(method) ?? [];
    list.push({ code, message, times });
    this.scripted.set(method, list);
  };

  /**
   * The next call of `method` waits until the returned function is called
   * (a request held in flight).
   */
  hold = (method: GitMethodName): (() => void) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const list = this.gates.get(method) ?? [];
    list.push(gate);
    this.gates.set(method, list);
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
    'git.stage': (p) => this.write_(() => this.stage(p.paths as string[])),
    'git.unstage': (p) => this.write_(() => this.unstage(p.paths as string[])),
    'git.discard': (p) => this.discard(p as Params<'git.discard'>),
    'git.diff': (p) => this.diff(p as Params<'git.diff'>),
    'git.applyHunk': (p) => this.write_(() => this.applyHunk(p as Params<'git.applyHunk'>)),
    'git.commit': (p) => this.write_(() => this.commit(p as Params<'git.commit'>)),
    'git.branches': () => ({ branches: this.branchList() }),
    'git.checkout': (p) => this.write_(() => this.checkout(p.branch as string)),
    'git.createBranch': (p) =>
      this.write_(() => this.createBranch(p as Params<'git.createBranch'>)),
    'git.deleteBranch': (p) => this.write_(() => this.deleteBranch(p.name as string)),
    'git.fetch': () => this.network(() => this.fetch()),
    'git.pull': () => this.network(() => this.pull()),
    'git.push': (p) => this.network(() => this.pushBranch(p.publish === true)),
    'git.log': (p) => this.logPage(p.skip as number, p.limit as number),
    'git.show': (p) => this.show(p.sha as string),
    'git.stash': (p) => this.write_(() => this.stash(p as Params<'git.stash'>)),
    'git.stashList': () => ({ stashes: this.stashList() }),
    'git.stashApply': (p) =>
      this.write_(() => this.stashApply(p.index as number, p.pop as boolean)),
    'git.stashDrop': (p) => this.write_(() => this.stashDrop(p.index as number)),
    'git.continue': () => this.write_(() => this.continueSequence()),
    'git.abort': () => this.write_(() => this.abort()),
  };

  /** A write: refused while locked; `git.changed` after it. */
  private write_ = <T>(run: () => T): T | Record<string, never> => {
    this.refuseLocked();
    const r = run();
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
    return this.write_(run);
  };

  private failed = (message: string): never => {
    throw new GitStubError(GIT_ERRORS.failed, message);
  };

  private inside = (path: string): boolean =>
    this.chatPrefix === '' || path === this.chatPrefix || path.startsWith(`${this.chatPrefix}/`);

  private refuseOutside = (path: string): void => {
    if (!this.inside(path)) {
      throw new GitStubError(FILES_ERRORS.outsideProject, `${path} is outside the chat's folder`);
    }
  };

  status = (): GitStatus => {
    const head = this.headTree;
    const all = [
      ...new Set([...head.keys(), ...this.index.keys(), ...this.worktree.keys()]),
    ].sort();
    let entries: GitEntry[] = [];
    for (const path of all) {
      const h = head.get(path);
      const i = this.index.get(path);
      const w = this.worktree.get(path);
      if (this.conflicts.has(path)) {
        entries.push({ path, index: 'modified', worktree: 'modified', conflicted: true });
        continue;
      }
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
            : h === i
              ? 'unmodified'
              : 'modified';
      const worktree: GitFileState =
        i === undefined
          ? 'unmodified'
          : w === undefined
            ? 'deleted'
            : w === i
              ? 'unmodified'
              : 'modified';
      if (index !== 'unmodified' || worktree !== 'unmodified') {
        entries.push({ path, index, worktree, conflicted: false });
      }
    }
    entries = this.findRenames(entries, head);
    const truncated = entries.length > this.statusMax;
    const branch = this.branch === null ? null : this.branches.get(this.branch);
    const upstream = branch?.upstream ?? null;
    const counts = this.aheadBehind(
      this.head,
      upstream ? (this.tracking.get(upstream) ?? null) : null,
    );
    return {
      repoRoot: this.repoRoot,
      chatPrefix: this.chatPrefix,
      branch: this.branch,
      head: this.head,
      upstream,
      ahead: upstream ? counts.ahead : 0,
      behind: upstream ? counts.behind : 0,
      headPushed: this.headPushed(),
      state: this.state,
      ...(this.rebaseStep ? { rebaseStep: { ...this.rebaseStep } } : {}),
      ...(this.stateRef !== undefined ? { stateRef: this.stateRef } : {}),
      ...(this.mergeMessage !== undefined ? { mergeMessage: this.mergeMessage } : {}),
      entries: entries.slice(0, this.statusMax),
      truncated,
    };
  };

  /** A staged delete and a staged add of the same text are a rename. */
  private findRenames = (entries: GitEntry[], head: Tree): GitEntry[] => {
    const deleted = entries.filter((e) => e.index === 'deleted');
    const out: GitEntry[] = [];
    const used = new Set<string>();
    for (const e of entries) {
      if (e.index !== 'added') {
        out.push(e);
        continue;
      }
      const text = this.index.get(e.path);
      const from = deleted.find((d) => !used.has(d.path) && head.get(d.path) === text);
      if (from) {
        used.add(from.path);
        out.push({ ...e, orig: from.path, index: 'renamed' });
      } else out.push(e);
    }
    return out.filter(
      (e) => !(e.index === 'deleted' && used.has(e.path) && e.worktree === 'unmodified'),
    );
  };

  private stage = (paths: string[]): void => {
    for (const p of paths) {
      const w = this.worktree.get(p);
      if (w === undefined) this.index.delete(p);
      else this.index.set(p, w);
      this.conflicts.delete(p);
    }
  };

  private unstage = (paths: string[]): void => {
    const head = this.headTree;
    for (const p of paths) {
      const h = head.get(p);
      if (h === undefined) this.index.delete(p);
      else this.index.set(p, h);
    }
  };

  private discard = (p: Params<'git.discard'>): Result<'git.discard'> => {
    for (const path of p.paths) this.refuseOutside(path);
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
      if (i === undefined) this.worktree.delete(path);
      else this.worktree.set(path, i);
    }
    this.changed();
    return { trashed: untracked.length > 0 && toBin };
  };

  /** The two sides a diff compares. */
  private sides = (
    p: Params<'git.diff'>,
  ): { old: string | null; new: string | null; orig?: string } => {
    const path = p.path;
    if (p.commit !== undefined) {
      const c = this.commitOf(p.commit);
      const parent = c.parents[0]
        ? this.commits.get(c.parents[0])!.tree
        : new Map<string, string>();
      return { old: parent.get(path) ?? null, new: c.tree.get(path) ?? null };
    }
    if (p.staged) {
      const status = this.status().entries.find((e) => e.path === path);
      const orig = status?.index === 'renamed' ? status.orig : undefined;
      return {
        old: this.headTree.get(orig ?? path) ?? null,
        new: this.index.get(path) ?? null,
        ...(orig ? { orig } : {}),
      };
    }
    return { old: this.index.get(path) ?? null, new: this.worktree.get(path) ?? null };
  };

  diff = (p: Params<'git.diff'>): GitDiff => {
    const s = this.sides(p);
    const base = { path: p.path, ...(s.orig ? { orig: s.orig } : {}) };
    if (this.binary.has(p.path)) {
      return { ...base, binary: true, oldText: null, newText: null, hunks: [] };
    }
    return {
      ...base,
      binary: false,
      oldText: s.old,
      newText: s.new,
      hunks: hunksOf(s.old, s.new, p.context ?? 3),
    };
  };

  private applyHunk = (p: Params<'git.applyHunk'>): void => {
    this.refuseOutside(p.path);
    const staged = p.action === 'unstage';
    const now = this.diff({ sessionId: this.sessionId, path: p.path, staged });
    const h = now.hunks.find((x) => sameHunk(x.id, p.hunk));
    if (!h) throw new GitStubError(GIT_ERRORS.stale, 'The file changed since. Look again.');
    if (p.action === 'stage') this.index.set(p.path, applyTo(this.index.get(p.path), h, false));
    if (p.action === 'unstage') {
      const back = applyTo(this.index.get(p.path), h, true);
      if (back === '' && !this.headTree.has(p.path)) this.index.delete(p.path);
      else this.index.set(p.path, back);
    }
    if (p.action === 'discard')
      this.worktree.set(p.path, applyTo(this.worktree.get(p.path), h, true));
  };

  private commit = (p: Params<'git.commit'>): Result<'git.commit'> => {
    if (this.conflicts.size > 0) {
      this.failed(
        "error: Committing is not possible because you have unmerged files.\nhint: Fix them up in the work tree, and then use 'git add/rm <file>'",
      );
    }
    if (this.state === 'rebasing' || this.state === 'cherry-picking') {
      this.failed(
        `error: a ${this.state === 'rebasing' ? 'rebase' : 'cherry-pick'} is in progress`,
      );
    }
    const nothing = sameTree(this.index, this.headTree);
    if (nothing && !p.amend && this.state !== 'merging') {
      this.failed('nothing to commit, working tree clean');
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
      .filter(([, b]) => b.sha !== null || this.branch !== null)
      .map(([name, b]) => {
        const up = b.upstream ? (this.tracking.get(b.upstream) ?? null) : null;
        const c = this.aheadBehind(b.sha, up);
        return {
          name,
          remote: null,
          upstream: b.upstream,
          ahead: b.upstream ? c.ahead : 0,
          behind: b.upstream ? c.behind : 0,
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
      .sort((a, b) => a.name.localeCompare(b.name));
    return [...local, ...remoteOnly];
  };

  /** Tracked files with changes, staged or not. */
  private changedPaths = (): string[] =>
    this.status()
      .entries.filter((e) => e.index !== 'untracked')
      .map((e) => e.path);

  private checkout = (name: string): void => {
    let target = this.branches.get(name);
    if (!target) {
      const ref = `origin/${name}`;
      const sha = this.tracking.get(ref);
      if (!sha) this.failed(`error: pathspec '${name}' did not match any file(s) known to git`);
      target = { sha: sha!, upstream: ref };
      // Made only once the switch succeeds (below).
    }
    const to = target.sha ? this.commits.get(target.sha)!.tree : new Map<string, string>();
    const from = this.headTree;
    const blocked = this.changedPaths().filter((p) => from.get(p) !== to.get(p));
    if (blocked.length > 0) {
      throw new GitStubError(
        GIT_ERRORS.dirty,
        `error: Your local changes to the following files would be overwritten by checkout:\n${blocked
          .map((p) => `\t${p}`)
          .join(
            '\n',
          )}\nPlease commit your changes or stash them before you switch branches.\nAborting`,
      );
    }
    if (!this.branches.has(name)) this.branches.set(name, target);
    // Unchanged files follow the branch; changed ones stay as they are.
    const kept = new Set(this.changedPaths());
    for (const p of new Set([...from.keys(), ...to.keys()])) {
      if (kept.has(p)) continue;
      const t = to.get(p);
      if (t === undefined) {
        this.index.delete(p);
        this.worktree.delete(p);
      } else {
        this.index.set(p, t);
        this.worktree.set(p, t);
      }
    }
    this.branch = name;
    this.detachedAt = null;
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
    if (p.checkout) this.checkout(p.name);
  };

  private deleteBranch = (name: string): void => {
    const b = this.branches.get(name);
    if (!b) this.failed(`error: branch '${name}' not found`);
    if (name === this.branch) {
      this.failed(`error: cannot delete branch '${name}' used by worktree at '${this.repoRoot}'`);
    }
    const into = b!.upstream ? (this.tracking.get(b!.upstream) ?? this.head) : this.head;
    if (b!.sha && !(into && this.ancestors(into).has(b!.sha))) {
      this.failed(
        `error: the branch '${name}' is not fully merged.\nhint: If you are sure you want to delete it, run 'git branch -D ${name}'`,
      );
    }
    this.branches.delete(name);
  };

  private fetch = (): void => {
    for (const [ref, sha] of this.remote) this.tracking.set(ref, sha);
  };

  private pull = (): void => {
    this.fetch();
    const b = this.branch === null ? null : this.branches.get(this.branch);
    if (!b) return this.failed('You are not currently on a branch.');
    if (!b.upstream) {
      return this.failed('There is no tracking information for the current branch.');
    }
    const theirs = this.tracking.get(b.upstream);
    if (!theirs || theirs === b.sha) return;
    if (b.sha && this.ancestors(b.sha).has(theirs)) return;
    if (!b.sha || this.ancestors(theirs).has(b.sha)) {
      // Fast-forward: local changes that the pull would overwrite refuse it.
      const to = this.commits.get(theirs)!.tree;
      const blocked = this.changedPaths().filter((p) => this.headTree.get(p) !== to.get(p));
      if (blocked.length > 0) {
        return this.failed(
          `error: Your local changes to the following files would be overwritten by merge:\n${blocked
            .map((p) => `\t${p}`)
            .join('\n')}\nPlease commit your changes or stash them before you merge.\nAborting`,
        );
      }
      this.moveHead(theirs);
      return;
    }
    if (this.pullStrategy === 'unset') {
      throw new GitStubError(GIT_ERRORS.diverged, 'fatal: Not possible to fast-forward, aborting.');
    }
    // Merge or rebase: theirs, with ours on top (the stub's merges never conflict).
    const tree = copy(this.commits.get(theirs)!.tree);
    for (const [p, t] of this.headTree)
      if (this.commits.get(theirs)!.tree.get(p) !== t) tree.set(p, t);
    const parents = this.pullStrategy === 'merge' ? [b.sha, theirs] : [theirs];
    const sha = this.makeCommit(
      tree,
      parents,
      this.pullStrategy === 'merge'
        ? `Merge branch '${b.upstream}'`
        : summaryOf(this.commits.get(b.sha)!.message),
    );
    this.moveHead(sha);
  };

  private pushBranch = (publish: boolean): void => {
    if (this.branch === null) this.failed('fatal: You are not currently on a branch.');
    const b = this.branches.get(this.branch!)!;
    if (!b.sha) this.failed('error: src refspec main does not match any');
    if (!b.upstream && !publish) {
      this.failed(`fatal: The current branch ${this.branch} has no upstream branch.`);
    }
    const ref = b.upstream ?? `origin/${this.branch}`;
    const there = this.remote.get(ref);
    if (there && !this.ancestors(b.sha!).has(there)) {
      this.failed(
        `! [rejected]        ${this.branch} -> ${this.branch} (fetch first)\nerror: failed to push some refs`,
      );
    }
    this.remote.set(ref, b.sha!);
    this.tracking.set(ref, b.sha!);
    if (publish) b.upstream = ref;
  };

  /** Commits reachable from HEAD, newest first (each once). */
  private history = (): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const queue = this.head ? [this.head] : [];
    while (queue.length) {
      queue.sort((a, b) => this.commits.get(b)!.time - this.commits.get(a)!.time);
      const sha = queue.shift()!;
      if (seen.has(sha)) continue;
      seen.add(sha);
      out.push(sha);
      queue.push(...this.commits.get(sha)!.parents.filter((x) => !seen.has(x)));
    }
    return out;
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
    const files: GitCommitFile[] = [];
    for (const p of [...new Set([...parent.keys(), ...c.tree.keys()])].sort()) {
      const a = parent.get(p);
      const b = c.tree.get(p);
      if (a === b) continue;
      files.push({
        path: p,
        state: a === undefined ? 'added' : b === undefined ? 'deleted' : 'modified',
      });
    }
    return { ...this.commitInfo(c.sha), message: c.message, files };
  };

  private stash = (p: Params<'git.stash'>): void => {
    const head = this.headTree;
    const untracked = [...this.worktree.keys()].filter((k) => !this.index.has(k) && !head.has(k));
    const tracked = this.changedPaths();
    if (tracked.length === 0 && !(p.includeUntracked && untracked.length > 0)) {
      this.failed('No local changes to save');
    }
    const worktree = copy(this.worktree);
    if (!p.includeUntracked) for (const k of untracked) worktree.delete(k);
    const short = (this.head ?? '').slice(0, 7);
    const where = this.branch ?? '(no branch)';
    this.stashes.unshift({
      message: p.message
        ? `On ${where}: ${p.message}`
        : `WIP on ${where}: ${short} ${summaryOf(this.head ? this.commits.get(this.head)!.message : '')}`,
      time: this.tick(),
      index: copy(this.index),
      worktree,
      base: copy(head),
    });
    this.index = copy(head);
    const keep = p.includeUntracked ? [] : untracked;
    const next = copy(head);
    for (const k of keep) next.set(k, this.worktree.get(k)!);
    this.worktree = next;
  };

  private stashList = (): GitStash[] =>
    this.stashes.map((s, index) => ({
      index,
      name: `stash@{${index}}`,
      message: s.message,
      time: s.time,
    }));

  private stashApply = (index: number, pop: boolean): void => {
    const s = this.stashes[index];
    if (!s) this.failed(`error: stash@{${index}} is not a valid reference`);
    const touched = [...new Set([...s!.worktree.keys(), ...s!.base.keys()])].filter(
      (p) => s!.worktree.get(p) !== s!.base.get(p),
    );
    const mine = new Set(this.status().entries.map((e) => e.path));
    const blocked = touched.filter((p) => mine.has(p));
    if (blocked.length > 0) {
      this.failed(
        `error: Your local changes to the following files would be overwritten by merge:\n${blocked
          .map((p) => `\t${p}`)
          .join('\n')}\nPlease commit your changes or stash them before you merge.\nAborting`,
      );
    }
    for (const p of touched) {
      const t = s!.worktree.get(p);
      if (t === undefined) this.worktree.delete(p);
      else this.worktree.set(p, t);
    }
    if (pop) this.stashes.splice(index, 1);
  };

  private stashDrop = (index: number): void => {
    if (!this.stashes[index]) this.failed(`error: stash@{${index}} is not a valid reference`);
    this.stashes.splice(index, 1);
  };

  private continueSequence = (): void => {
    if (this.state === 'none' || this.state === 'merging') {
      this.failed(
        this.state === 'merging'
          ? 'fatal: There is no merge to continue; commit to conclude it.'
          : 'fatal: No rebase in progress?',
      );
    }
    if (this.conflicts.size > 0) {
      this.failed(
        'error: you must edit all merge conflicts and then\nmark them as resolved using git add',
      );
    }
    this.commitIndex(this.mergeMessage ?? `Rebased onto ${this.stateRef ?? 'upstream'}`, false);
    this.end();
  };

  private abort = (): void => {
    if (this.state === 'none' || !this.before) this.failed('fatal: There is no merge to abort.');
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

  private makeCommit = (tree: Tree, parents: string[], message: string): string => {
    const time = this.tick();
    const sha = sha1(`${++this.counter}\n${message}\n${parents.join(',')}`);
    this.commits.set(sha, { sha, parents, ...AUTHOR, time, message, tree: copy(tree) });
    return sha;
  };

  /** Commits the index on HEAD (amending replaces it); returns the sha. */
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
    const sha = this.makeCommit(this.index, parents, message);
    if (this.branch === null) this.detachedAt = sha;
    else this.branches.get(this.branch)!.sha = sha;
    if (this.state === 'merging') this.end();
    return sha;
  };

  /** The branch (or detached HEAD) to `sha`, its tree into the index and worktree. */
  private moveHead = (sha: string): void => {
    const kept = new Set(this.changedPaths());
    const from = this.headTree;
    const to = this.commits.get(sha)!.tree;
    for (const p of new Set([...from.keys(), ...to.keys()])) {
      if (kept.has(p)) continue;
      const t = to.get(p);
      if (t === undefined) {
        this.index.delete(p);
        this.worktree.delete(p);
      } else {
        this.index.set(p, t);
        this.worktree.set(p, t);
      }
    }
    if (this.branch === null) this.detachedAt = sha;
    else this.branches.get(this.branch)!.sha = sha;
  };

  private begin = (state: GitSequenceState, ref: string, conflicts: string[]): void => {
    this.before = {
      branch: this.branch,
      head: this.head,
      branches: new Map([...this.branches].map(([k, v]) => [k, { ...v }])),
      index: copy(this.index),
      worktree: copy(this.worktree),
    };
    this.state = state;
    this.stateRef = ref;
    for (const p of conflicts) {
      this.conflicts.add(p);
      const ours = this.worktree.get(p) ?? '';
      this.worktree.set(p, `<<<<<<< HEAD\n${ours}=======\ntheirs\n>>>>>>> ${ref}\n`);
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

  private headPushed = (): boolean => {
    const head = this.head;
    const b = this.branch === null ? null : this.branches.get(this.branch);
    const up = b?.upstream ? this.tracking.get(b.upstream) : undefined;
    return !!head && !!up && this.ancestors(up).has(head);
  };
}

/**
 * A repository showing every kind of entry, for list and marker tests: in
 * the chat's folder `packages/a` (of a monorepo), and two files staged in
 * `packages/b` (elsewhere).
 *
 * - `packages/a/modified.ts`: modified, unstaged (M);
 * - `packages/a/staged.ts`: modified, staged (M);
 * - `packages/a/both.ts`: staged, then modified again;
 * - `packages/a/added.ts`: added (A);
 * - `packages/a/deleted.ts`: deleted, unstaged (D);
 * - `packages/a/new-name.ts`: renamed from `packages/a/old-name.ts` (R);
 * - `packages/a/untracked.ts`: untracked (U);
 * - `packages/a/conflict.ts`: conflicted, in a merge of `feature/x`;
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
      'packages/a/conflict.ts': 'ours\n',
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
  stub.stageText('packages/b/one.ts', '1\nmore\n');
  stub.stageText('packages/b/two.ts', '2\nmore\n');
  if (o.merging !== false)
    stub.startMerge({ ref: 'feature/x', conflicts: ['packages/a/conflict.ts'] });
  return stub;
};

/** `status` with one `copied`, one `typechange` and one `ignored` entry added (sorted in). */
export const withRareStates = (status: GitStatus): GitStatus => ({
  ...status,
  entries: (
    [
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
    ] satisfies GitEntry[]
  ).sort((a, b) => a.path.localeCompare(b.path)),
});
