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

type Watched = {
  watchers: FSWatcher[];
  /** Each chat on it, with its last `git.*` call. */
  sessions: Map<string, number>;
  timer: NodeJS.Timeout | null;
};

export type RepoWatchesOptions = {
  /** Sends `git.changed` for one chat. */
  emit(sessionId: string): void;
  idleMs?: number;
  settleMs?: number;
  now?: () => number;
  onError?: (err: unknown) => void;
};

export class RepoWatches {
  private readonly repos = new Map<string, Watched>();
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
    let w = this.repos.get(repo.key);
    if (!w) {
      w = { watchers: [], sessions: new Map(), timer: null };
      this.repos.set(repo.key, w);
      this.start(repo, w);
    }
    w.sessions.set(sessionId, this.now());
  }

  /** The service changed the repository itself: every chat on it hears at once. */
  changed(sessionId: string, repo: Repo): void {
    const w = this.repos.get(repo.key);
    const ids = new Set([sessionId, ...(w ? w.sessions.keys() : [])]);
    for (const id of ids) this.o.emit(id);
  }

  /** How many repositories are watched (tests). */
  get size(): number {
    return this.repos.size;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const key of [...this.repos.keys()]) this.drop(key);
  }

  private start(repo: Repo, w: Watched): void {
    const changed = (name: string | Buffer | null): void => {
      const n = name === null ? null : String(name);
      // A lock file comes and goes around every write: its rename onto the file is what counts.
      if (n !== null && n.endsWith('.lock')) return;
      if (n !== null && !MATTERS.has(n.split(/[\\/]/)[0]!)) return;
      this.soon(w);
    };
    const refsChanged = (name: string | Buffer | null): void => {
      const n = name === null ? null : String(name);
      if (n !== null && n.endsWith('.lock')) return;
      this.soon(w);
    };
    const add = (
      dir: string,
      recursive: boolean,
      cb: (name: string | Buffer | null) => void,
    ): void => {
      try {
        const watcher = watch(dir, { recursive, persistent: false }, (_e, name) => cb(name));
        watcher.on('error', (err) => {
          this.o.onError?.(err);
          this.drop(repo.key);
        });
        w.watchers.push(watcher);
      } catch (err) {
        this.o.onError?.(err);
      }
    };
    add(repo.gitDir, false, changed);
    if (repo.commonDir !== repo.gitDir) add(repo.commonDir, false, changed);
    add(path.join(repo.commonDir, 'refs'), true, refsChanged);
  }

  private soon(w: Watched): void {
    if (w.timer) return;
    w.timer = setTimeout(() => {
      w.timer = null;
      for (const id of w.sessions.keys()) this.o.emit(id);
    }, this.settleMs);
    w.timer.unref();
  }

  private drop(key: string): void {
    const w = this.repos.get(key);
    if (!w) return;
    this.repos.delete(key);
    if (w.timer) clearTimeout(w.timer);
    for (const watcher of w.watchers) watcher.close();
  }

  /** Forgets the chats that stopped asking, and the repositories none asks about. */
  private sweep(): void {
    const now = this.now();
    for (const [key, w] of this.repos) {
      for (const [id, at] of w.sessions) if (now - at >= this.idleMs) w.sessions.delete(id);
      if (w.sessions.size === 0) this.drop(key);
    }
  }
}
