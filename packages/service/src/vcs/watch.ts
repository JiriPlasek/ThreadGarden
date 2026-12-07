/**
 * `git.changed`: tells the app a chat's repository changed, so it asks
 * `git.status` again. A repository is watched while its chats use the Git
 * panel or the Files tree's markers (every `git.*` call says so, and the app
 * asks for status at least every 10 s while one shows), and dropped after a
 * while without one.
 *
 * What is watched (no recursive watch of the work tree): the work tree's git
 * folder (HEAD, the index, MERGE_HEAD and the other sequence files), the
 * repository's shared folder (packed-refs; a linked worktree's differs from
 * its own) and its refs, wherever they are: a `.git` file's worktree, or a
 * top above the chat's folder. Changes are gathered for a moment, then each
 * chat on the repository is told once.
 */
import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { Repo } from './repo.js';

/** How long a repository stays watched after its last `git.*` call. */
export const GIT_WATCH_IDLE_MS = 5 * 60_000;
/** How long changes are gathered before the chats are told. */
export const GIT_WATCH_SETTLE_MS = 200;

/** A git folder's entries whose change matters: refs, HEAD, the index, a sequence. */
const MATTERS = new Set([
  'HEAD',
  'index',
  'packed-refs',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
]);

/** One work tree's git folder, and the chats on it. */
type Tree = {
  watchers: FSWatcher[];
  /** Each chat on it, with its last `git.*` call. */
  sessions: Map<string, number>;
  timer: NodeJS.Timeout | null;
  /** Its repository's shared folder (a key of `commons`). */
  common: string;
};

/** A repository's shared folder (refs, packed-refs), watched once for all its work trees. */
type Common = { watchers: FSWatcher[]; trees: Set<string> };

export type RepoWatchesOptions = {
  /** Sends `git.changed` for one chat. */
  emit(sessionId: string): void;
  idleMs?: number;
  settleMs?: number;
  now?: () => number;
  onError?: (err: unknown) => void;
};

type Name = string | Buffer | null;

/** A lock file comes and goes around every write: its rename onto the file is what counts. */
const lockFile = (n: string | null): boolean => n !== null && n.endsWith('.lock');

/**
 * Each work tree's git folder is watched on its own (a second linked
 * worktree has its own HEAD and index); the shared folder and its refs once
 * per repository, telling every work tree on it.
 */
export class RepoWatches {
  /** By git folder. */
  private readonly trees = new Map<string, Tree>();
  /** By shared folder. */
  private readonly commons = new Map<string, Common>();
  private readonly sweeper: NodeJS.Timeout;
  private readonly idleMs: number;
  private readonly settleMs: number;
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly o: RepoWatchesOptions) {
    this.idleMs = o.idleMs ?? GIT_WATCH_IDLE_MS;
    this.settleMs = o.settleMs ?? GIT_WATCH_SETTLE_MS;
    this.now = o.now ?? Date.now;
    this.sweeper = setInterval(() => this.sweep(), Math.min(this.idleMs, 60_000));
    this.sweeper.unref();
  }

  /** The chat uses its repository now: watch it (again), for a while. */
  note(sessionId: string, repo: Repo): void {
    if (this.closed) return;
    let t = this.trees.get(repo.gitDir);
    if (!t) {
      t = { watchers: [], sessions: new Map(), timer: null, common: repo.commonDir };
      this.trees.set(repo.gitDir, t);
      this.startTree(repo.gitDir, t);
      this.joinCommon(repo, repo.gitDir);
    }
    t.sessions.set(sessionId, this.now());
  }

  /** The service changed the repository itself: every chat on it (any work tree) hears at once. */
  changed(sessionId: string, repo: Repo): void {
    const ids = new Set([sessionId]);
    for (const gitDir of this.commons.get(repo.commonDir)?.trees ?? []) {
      for (const id of this.trees.get(gitDir)?.sessions.keys() ?? []) ids.add(id);
    }
    for (const id of ids) this.o.emit(id);
  }

  /** How many work trees are watched (tests). */
  get size(): number {
    return this.trees.size;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const gitDir of [...this.trees.keys()]) this.drop(gitDir);
  }

  /** A watcher on `dir`; `onError` when it fails. */
  private watcher(
    dir: string,
    recursive: boolean,
    cb: (name: string | null) => void,
    onError: () => void,
  ): FSWatcher | null {
    try {
      const w = watch(dir, { recursive, persistent: false }, (_e, name: Name) =>
        cb(name === null ? null : String(name)),
      );
      w.on('error', (err) => {
        this.o.onError?.(err);
        onError();
      });
      return w;
    } catch (err) {
      this.o.onError?.(err);
      return null;
    }
  }

  private startTree(gitDir: string, t: Tree): void {
    const w = this.watcher(
      gitDir,
      false,
      (n) => {
        if (lockFile(n)) return;
        if (n !== null && !MATTERS.has(n.split(/[\\/]/)[0]!)) return;
        this.soon(t);
      },
      () => this.drop(gitDir),
    );
    if (w) t.watchers.push(w);
  }

  private joinCommon(repo: Repo, gitDir: string): void {
    const key = repo.commonDir;
    const there = this.commons.get(key);
    if (there) {
      there.trees.add(gitDir);
      return;
    }
    const common: Common = { watchers: [], trees: new Set([gitDir]) };
    this.commons.set(key, common);
    const tell = (): void => {
      for (const g of common.trees) {
        const t = this.trees.get(g);
        if (t) this.soon(t);
      }
    };
    const fail = (): void => {
      for (const g of [...common.trees]) this.drop(g);
    };
    const add = (w: FSWatcher | null): void => {
      if (w) common.watchers.push(w);
    };
    // The main work tree's git folder is the shared one: its own watch sees packed-refs.
    if (key !== gitDir) {
      add(
        this.watcher(
          key,
          false,
          (n) => {
            if (!lockFile(n) && (n === null || n === 'packed-refs')) tell();
          },
          fail,
        ),
      );
    }
    add(
      this.watcher(
        path.join(key, 'refs'),
        true,
        (n) => {
          if (!lockFile(n)) tell();
        },
        fail,
      ),
    );
  }

  private soon(t: Tree): void {
    if (t.timer) return;
    t.timer = setTimeout(() => {
      t.timer = null;
      for (const id of t.sessions.keys()) this.o.emit(id);
    }, this.settleMs);
    t.timer.unref();
  }

  private drop(gitDir: string): void {
    const t = this.trees.get(gitDir);
    if (!t) return;
    this.trees.delete(gitDir);
    if (t.timer) clearTimeout(t.timer);
    for (const w of t.watchers) w.close();
    const c = this.commons.get(t.common);
    if (!c) return;
    c.trees.delete(gitDir);
    if (c.trees.size === 0) {
      this.commons.delete(t.common);
      for (const w of c.watchers) w.close();
    }
  }

  /** Forgets the chats that stopped asking, and the work trees none asks about. */
  private sweep(): void {
    const now = this.now();
    for (const [gitDir, t] of [...this.trees]) {
      for (const [id, at] of t.sessions) if (now - at >= this.idleMs) t.sessions.delete(id);
      if (t.sessions.size === 0) this.drop(gitDir);
    }
  }
}
