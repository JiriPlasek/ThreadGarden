/**
 * What each thread changed, as far as this run of the service knows, and the
 * check behind `Coordinator.list` that keeps it current for threads at rest.
 */
import type { ChatThread } from '@threadgarden/protocol';
import type { ThreadRow, ThreadStore } from './store.js';
import type { Worktrees } from './worktrees.js';

export type Changes = NonNullable<ChatThread['changes']>;

/** How long a thread at rest is not checked again. */
const CHECK_EVERY_MS = 60_000;

type Deps = {
  store: ThreadStore;
  trees: Worktrees;
  now(): number;
  /** The thread's changes or state are not what they were. */
  changed(row: ThreadRow): void;
  onError(e: unknown, ctx: string): void;
};

const isSame = (a: Changes | undefined, b: Changes): boolean =>
  a?.files === b.files &&
  a.added === b.added &&
  a.removed === b.removed &&
  a.uncommitted === b.uncommitted;

export class ThreadChanges {
  private readonly known = new Map<string, Changes>();
  private readonly checkedAt = new Map<string, number>();
  /** The check under way for each thread; one that is no longer here is out of date. */
  private readonly checking = new Map<string, symbol>();

  constructor(private readonly deps: Deps) {}

  get(sessionId: string): Changes | undefined {
    return this.known.get(sessionId);
  }

  /** What a turn's end found; undefined when git couldn't tell. */
  set(sessionId: string, changes: Changes | undefined): void {
    if (changes) this.known.set(sessionId, changes);
    else this.known.delete(sessionId);
  }

  /** The thread is gone. */
  forget(sessionId: string): void {
    this.known.delete(sessionId);
    this.checkedAt.delete(sessionId);
    this.checking.delete(sessionId);
  }

  /** What the thread changed so far; undefined when git can't tell. */
  async measure(row: ThreadRow): Promise<Changes | undefined> {
    try {
      return await this.deps.trees.changes(row.dir, row.base);
    } catch (err) {
      this.deps.onError(err, `measuring the changes of thread ${row.sessionId}`);
      return undefined;
    }
  }

  /** A turn began: what a check finds now says nothing about where the thread rests. */
  turnBegan(sessionId: string): void {
    this.checking.delete(sessionId);
  }

  /** Starts a check of each thread at rest that had none for a while; never waits. */
  refresh(rows: ThreadRow[]): void {
    const now = this.deps.now();
    for (const row of rows) {
      if (row.state === 'queued' || row.state === 'working' || row.state === 'needsYou') continue;
      if (row.worktree === 'removed') continue;
      const last = this.checkedAt.get(row.sessionId);
      if (last !== undefined && now - last < CHECK_EVERY_MS) continue;
      this.checkedAt.set(row.sessionId, now);
      void this.check(row);
    }
  }

  /** Measures a thread at rest again; a ready one whose work was merged is done. Never rejects. */
  async check(row: ThreadRow): Promise<void> {
    const { store, trees, changed, onError } = this.deps;
    const { sessionId } = row;
    const mine = Symbol(sessionId);
    this.checking.set(sessionId, mine);
    try {
      const changes = await this.measure(row);
      const landed =
        row.state === 'ready' &&
        changes?.uncommitted === false &&
        (await trees.landed(row.repo, row.branch, row.base));
      if (!changes || this.checking.get(sessionId) !== mine) return;
      const isNew = !isSame(this.known.get(sessionId), changes);
      if (isNew) this.known.set(sessionId, changes);
      const isDone = landed && store.get(sessionId)?.state === 'ready';
      try {
        if (isDone) store.update(sessionId, { state: 'done' });
      } finally {
        if (isNew || isDone) changed(row);
      }
    } catch (err) {
      onError(err, `checking thread ${sessionId}`);
    } finally {
      if (this.checking.get(sessionId) === mine) this.checking.delete(sessionId);
    }
  }
}
