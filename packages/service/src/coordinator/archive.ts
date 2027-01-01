/**
 * What becomes of the folders of archived threads: `Worktrees.remove` takes one
 * that holds nothing unsaved, once nothing runs in it. It works behind the
 * answer to `chat.setBucket`; until it is over no turn starts in the thread
 * (`settled`). Anything unclear keeps the folder.
 */
import type { Timers } from '../chat/live-session.js';
import type { ThreadRow, ThreadStore } from './store.js';
import type { Worktrees } from './worktrees.js';

/** How long a thread's process may take to end before its folder is left alone. */
const END_WAIT_MS = 10_000;

export type ThreadArchiveDeps = {
  store: ThreadStore;
  trees: Pick<Worktrees, 'branchOf' | 'remove'>;
  /** The thread was put away; one that never got a chat is with its coordinator. */
  isArchived(row: ThreadRow): boolean;
  /** The folders in which agents run outside Threadgarden, asked now; null when that can't be told. */
  externalFolders(): Promise<string[] | null>;
  /** One of Threadgarden's chats or project processes, or one of `external`, runs in the folder. */
  inUse(dir: string, external: string[]): boolean;
  /** The thread's worktree is gone or stays. */
  changed(sessionIds: string[]): void;
  onError(e: unknown, ctx: string): void;
  timers: Pick<Timers, 'setTimeout' | 'clearTimeout'>;
};

export class ThreadArchive {
  private readonly removing = new Map<string, Promise<void>>();
  /** Processes of threads that were told to end. */
  private readonly ending = new Map<string, Promise<void>>();

  constructor(private readonly deps: ThreadArchiveDeps) {}

  /** A thread's process was told to end; `ended` resolves once it has. */
  ends(sessionId: string, ended: Promise<void>): void {
    if (this.ending.get(sessionId) === ended) return;
    this.ending.set(sessionId, ended);
    void ended.finally(() => {
      if (this.ending.get(sessionId) === ended) this.ending.delete(sessionId);
    });
  }

  /** Chats were archived: starts on the folders of the threads among them, and never waits. */
  archived(sessionIds: readonly string[]): void {
    const { store, onError } = this.deps;
    const rows = new Map<string, ThreadRow>();
    for (const id of sessionIds) {
      const row = store.get(id);
      // A coordinator's include those without a chat, and any an earlier try left.
      for (const r of row ? [row] : store.of(id)) rows.set(r.sessionId, r);
    }
    for (const row of rows.values()) {
      const { sessionId } = row;
      if (row.worktree === 'removed' || this.removing.has(sessionId)) continue;
      const removal = this.remove(row)
        .catch((err: unknown) => onError(err, `removing the folder of thread ${sessionId}`))
        .finally(() => this.removing.delete(sessionId));
      this.removing.set(sessionId, removal);
    }
  }

  /** Resolves once no removal of the thread's folder is under way. */
  async settled(sessionId: string): Promise<void> {
    await this.removing.get(sessionId);
  }

  async allSettled(): Promise<void> {
    await Promise.all(this.removing.values());
  }

  private async remove({ sessionId }: ThreadRow): Promise<void> {
    const { store, trees, isArchived, externalFolders, inUse, changed } = this.deps;
    await this.processEnded(sessionId);
    const repo = store.get(sessionId)?.repo;
    if (repo === undefined) return;
    const on = await trees.branchOf(repo);
    const external = await externalFolders();
    // Read again: during the waits it may have come back, or been deleted.
    const row = store.get(sessionId);
    if (!row || row.worktree === 'removed' || !isArchived(row)) return;
    if (external && !inUse(row.dir, external)) {
      // On no branch, only the thread's own start says what is merged: a commit
      // that is just checked out may be on no other branch.
      // Noted before the first file goes: nothing may start in what a service
      // that is killed meanwhile leaves of the folder.
      let began = false;
      const { worktree, branchKept } = await trees.remove(row, on ?? row.base, () => {
        // The repository's write lane and Git checks can take time. A restored
        // chat or a folder already claimed by a new thread must be left alone.
        const current = store.get(sessionId);
        if (
          !current ||
          current.worktree !== 'present' ||
          current.dir !== row.dir ||
          !isArchived(current) ||
          inUse(row.dir, external)
        )
          return false;
        store.update(sessionId, { worktree: 'removed' });
        began = true;
        return true;
      });
      // Only undo our own marker when Git kept the worktree.
      if (began || worktree === 'removed') {
        store.update(sessionId, {
          worktree,
          archiveBranch: began && worktree === 'removed' ? (branchKept ? 'kept' : 'removed') : null,
        });
      }
    }
    changed([row.coordinatorId, sessionId]);
  }

  /** Rejects when the process doesn't end: it could still write in the folder. */
  private async processEnded(sessionId: string): Promise<void> {
    const ended = this.ending.get(sessionId);
    if (!ended) return;
    const { timers } = this.deps;
    let timer: unknown;
    const late = new Promise<never>((_, reject) => {
      timer = timers.setTimeout(
        () => reject(new Error('Its process is still ending, so the folder stays.')),
        END_WAIT_MS,
      );
    });
    try {
      await Promise.race([ended, late]);
    } finally {
      timers.clearTimeout(timer);
    }
  }
}
