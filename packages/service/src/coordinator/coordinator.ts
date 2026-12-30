/**
 * Coordinator threads: starts the threads of an approved plan, a few at a time,
 * and keeps each one's state. Design:
 * docs/superpowers/specs/2026-12-30-coordinator-threads-design.md.
 *
 * The store is written synchronously, so each step here is read and written in
 * one go; what is awaited in between is checked again afterwards.
 */
import {
  THREAD_MESSAGES_MAX,
  type ChatPermissionMode,
  type ChatStatus,
  type ChatThread,
  type ThreadAgent,
  type ThreadPlan,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { reportText, taskMessage } from './report.js';
import type { ThreadRow, ThreadStore } from './store.js';
import type { Worktrees } from './worktrees.js';

/** What a coordinator needs of the service's chats. */
export type Chats = {
  /** Resolves once the chat exists and its first turn began, not when that turn ends. */
  create(p: {
    sessionId: string;
    cwd: string;
    text: string;
    permissionMode: ChatPermissionMode;
  }): Promise<void>;
  send(sessionId: string, text: string, wanted: () => boolean): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  /** Undefined: no process and never started. */
  status(sessionId: string): ChatStatus | undefined;
  lastReply(sessionId: string): string;
  /** The chat's recent messages, at most 12,000 characters. */
  recent(sessionId: string): Promise<string>;
  cwd(sessionId: string): string | undefined;
  /** An id of the shape `create` accepts. */
  newId(agent: ThreadAgent): string;
};

type Deps = {
  store: ThreadStore;
  trees: Worktrees;
  chats: Chats;
  /** How many threads of one coordinator work at once. */
  atOnce(): number;
  projectOf(cwd: string): string;
  /** The coordinator and those of its threads whose stored state changed. */
  changed(ids: string[]): void;
  onError(e: unknown, ctx: string): void;
};

type Changes = NonNullable<ChatThread['changes']>;

/** The states that hold one of the coordinator's places, and the statuses that lead to them. */
const isRunning = (s: ChatThread['state'] | ChatStatus | undefined): s is 'working' | 'needsYou' =>
  s === 'working' || s === 'needsYou';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class Coordinator {
  /** The last `start` of each coordinator: a plan's positions follow the one before. */
  private readonly starts = new Map<string, Promise<unknown>>();
  /** Plans that have no rows yet, for `stopAll`. */
  private readonly unstored = new Set<{ coordinatorId: string; stopped: boolean }>();
  /** Threads whose `chats.create` has not settled. */
  private readonly creating = new Set<string>();
  /** Stopped threads whose turn may still run: what it tells is not a new turn. */
  private readonly stopping = new Set<string>();
  /** The turn end each thread's changes are being measured for. */
  private readonly ending = new Map<string, symbol>();
  /** Each thread's changes when its last turn ended, as far as this run knows. */
  private readonly changes = new Map<string, Changes>();

  constructor(private readonly deps: Deps) {}

  /**
   * Starts an approved plan. Resolves once every worktree is made and the first
   * threads were begun; a chat that then can't be made shows in its state.
   */
  async start(coordinatorId: string, plan: ThreadPlan): Promise<ChatThread[]> {
    const { chats, trees } = this.deps;
    const cwd = chats.cwd(coordinatorId);
    if (cwd === undefined) throw new ServiceError('NOT_FOUND', "The chat's folder is not known.");
    // Read now, not after the plan before: the threads start from the commit
    // the folder was on when the owner approved.
    const origin = trees.origin(cwd);
    origin.catch(() => {}); // awaited below, maybe much later
    const token = { coordinatorId, stopped: false };
    this.unstored.add(token);

    const run = async (): Promise<ChatThread[]> => {
      const { repo, base } = await origin;
      const first = (this.deps.store.of(coordinatorId).at(-1)?.position ?? -1) + 1;
      const projectId = this.deps.projectOf(cwd);
      const rows: ThreadRow[] = [];
      for (const [i, item] of plan.threads.entries()) {
        const row: ThreadRow = {
          ...item,
          sessionId: chats.newId(item.agent),
          coordinatorId,
          position: first + i,
          permissionMode: plan.permissionMode,
          state: 'queued',
          branch: '',
          base,
          repo,
          dir: '',
          cwd: '',
          projectId,
          worktree: 'removed',
          messagesLeft: THREAD_MESSAGES_MAX,
          ownerStopped: false,
          error: null,
          nextMessage: null,
          turnBy: null,
        };
        rows.push(row);
        if (token.stopped) continue;
        try {
          Object.assign(row, await trees.create(await origin, item.title), { worktree: 'present' });
        } catch (err) {
          this.deps.onError(err, `making the worktree of thread ${row.sessionId}`);
          Object.assign(row, { state: 'failed', error: messageOf(err) });
        }
      }
      if (token.stopped) {
        for (const row of rows) {
          if (row.state === 'queued') Object.assign(row, { state: 'stopped', ownerStopped: true });
        }
      }
      this.deps.store.add(rows);
      const ids = new Set(rows.map((r) => r.sessionId));
      this.tell([coordinatorId, ...ids]);
      this.fill(coordinatorId);
      return this.list(coordinatorId).filter((t) => ids.has(t.sessionId));
    };

    const before = this.starts.get(coordinatorId) ?? Promise.resolve();
    const mine = before.then(run, run);
    this.starts.set(coordinatorId, mine);
    try {
      return await mine;
    } finally {
      this.unstored.delete(token);
      if (this.starts.get(coordinatorId) === mine) this.starts.delete(coordinatorId);
    }
  }

  /** A coordinator's threads in plan order. */
  list(coordinatorId: string): ChatThread[] {
    return this.deps.store.of(coordinatorId).map((row) => {
      const changes = this.changes.get(row.sessionId);
      return {
        sessionId: row.sessionId,
        coordinatorId,
        title: row.title,
        agent: row.agent,
        state: row.state,
        branch: row.branch,
        base: row.base,
        position: row.position,
        worktree: row.worktree,
        ...(changes && { changes }),
        ...(row.error !== null && { error: row.error }),
      };
    });
  }

  coordinatorOf(sessionId: string): string | undefined {
    return this.deps.store.get(sessionId)?.coordinatorId;
  }

  isCoordinator(sessionId: string): boolean {
    return this.deps.store.of(sessionId).length > 0;
  }

  /**
   * A chat's status changed. It never ends a turn (`turnEnded` does), but it
   * tells that the owner began one in a thread that had none.
   */
  statusChanged(sessionId: string, status: ChatStatus): void {
    const row = this.deps.store.get(sessionId);
    if (!row) return;
    if (this.stopping.has(sessionId)) {
      // A chat still being made may be idle before its first turn.
      if (!isRunning(status) && !this.creating.has(sessionId)) this.stopping.delete(sessionId);
      return;
    }
    if (!isRunning(status) || row.state === 'queued') return;
    // A turn whose changes are being measured is over, so this is the next one.
    const sameTurn = isRunning(row.state) && !this.ending.delete(sessionId);
    if (!sameTurn) this.set(row, { state: status, turnBy: 'owner', error: null });
    else if (row.state !== status) this.set(row, { state: status });
  }

  /** A chat's turn is over and none of its agents work on: its place goes to the next. */
  async turnEnded(sessionId: string, ok: boolean): Promise<void> {
    const row = this.deps.store.get(sessionId);
    if (!row) return;
    // A stopped chat still being made is interrupted once it exists, whatever it told before.
    if (!this.creating.has(sessionId)) this.stopping.delete(sessionId);
    if (!isRunning(row.state)) return;
    const end = Symbol(sessionId);
    this.ending.set(sessionId, end);
    const changes = await this.measure(row);
    // Meanwhile it was stopped, or the owner began the next turn.
    if (this.ending.get(sessionId) !== end) return;
    if (changes) this.changes.set(sessionId, changes);
    else this.changes.delete(sessionId);
    const nothing = changes?.files === 0 && !changes.uncommitted;
    try {
      this.set(row, { state: !ok ? 'failed' : nothing ? 'done' : 'ready', turnBy: null });
      this.ending.delete(sessionId);
    } catch (err) {
      // It keeps its place and its `ending`: it can end again, be stopped or be continued.
      this.deps.onError(err, `storing the end of a turn of thread ${sessionId}`);
    }
    this.fill(row.coordinatorId);
  }

  /** Stops one thread; one that neither runs nor waits for a place stays as it is. */
  async stop(sessionId: string, by: 'owner' | 'coordinator'): Promise<void> {
    const row = this.deps.store.get(sessionId);
    if (!row) return;
    const stopped = this.stopRows([row], by);
    this.fill(row.coordinatorId);
    await stopped;
  }

  /** The owner's Stop all: the queued threads too, and plans still being started. */
  async stopAll(coordinatorId: string): Promise<void> {
    for (const plan of this.unstored) {
      if (plan.coordinatorId === coordinatorId) plan.stopped = true;
    }
    const rows = this.deps.store.of(coordinatorId);
    // The queued ones first, so none takes a place that comes free.
    const queued = rows.filter((r) => r.state === 'queued');
    const others = rows.filter((r) => r.state !== 'queued');
    await this.stopRows([...queued, ...others], 'owner');
  }

  /**
   * Once, at service start: what ran was cut off with the service. Nothing goes
   * on by itself until the owner writes to the coordinator.
   */
  recover(): void {
    const rows = this.deps.store.all();
    for (const coordinatorId of new Set(rows.map((r) => r.coordinatorId))) {
      try {
        this.recoverThreads(
          coordinatorId,
          rows.filter((r) => r.coordinatorId === coordinatorId),
        );
      } catch (err) {
        this.deps.onError(err, `recovering the threads of ${coordinatorId}`);
      }
    }
  }

  private recoverThreads(coordinatorId: string, rows: ThreadRow[]): void {
    const { store, chats } = this.deps;
    const cut = rows.filter((r) => isRunning(r.state));
    if (cut.length === 0 && !rows.some((r) => r.state === 'queued')) return;
    store.setHeld(coordinatorId, true);
    // Neither a status nor a folder: the chat was deleted, and nobody would read a report.
    const gone =
      chats.status(coordinatorId) === undefined && chats.cwd(coordinatorId) === undefined;
    const stored: string[] = [];
    try {
      for (const row of cut) {
        // The report first: cut off in between, the next start makes it again.
        if (!gone) this.reportInterrupted(row);
        store.update(row.sessionId, { state: 'interrupted', turnBy: null });
        stored.push(row.sessionId);
      }
    } finally {
      if (stored.length > 0) this.tell([coordinatorId, ...stored]);
    }
  }

  /**
   * Lets queued threads take the free places, in plan order. Synchronous, so
   * two calls can't give one place, or start one thread, twice.
   */
  private fill(coordinatorId: string): void {
    const { store, onError } = this.deps;
    try {
      while (!store.held(coordinatorId)) {
        const rows = store.of(coordinatorId);
        const next = rows.find((r) => r.state === 'queued');
        if (!next || rows.filter((r) => isRunning(r.state)).length >= this.deps.atOnce()) return;
        const { sessionId } = next;
        // Before the place is told: a stop then waits for the chat to exist.
        this.creating.add(sessionId);
        try {
          this.set(next, { state: 'working', turnBy: 'coordinator' });
        } catch (err) {
          this.creating.delete(sessionId);
          throw err;
        }
        this.begin(next).catch((err: unknown) => onError(err, `starting thread ${sessionId}`));
      }
    } catch (err) {
      // No second try here: the thread is still queued, so it would never end.
      onError(err, `starting the queued threads of ${coordinatorId}`);
    }
  }

  /** Makes the chat of a thread that has its place and is in `creating`. */
  private async begin(row: ThreadRow): Promise<void> {
    const { store, chats } = this.deps;
    const { sessionId, cwd, permissionMode } = row;
    try {
      await chats.create({ sessionId, cwd, permissionMode, text: taskMessage(row, row.branch) });
    } catch (err) {
      this.creating.delete(sessionId);
      this.stopping.delete(sessionId);
      this.deps.onError(err, `starting thread ${sessionId}`);
      const now = store.get(sessionId);
      // Not when it was stopped meanwhile, or had its turn after all.
      if (!now || !isRunning(now.state) || now.turnBy !== 'coordinator') return;
      this.ending.delete(sessionId);
      this.set(now, { state: 'failed', error: messageOf(err), turnBy: null });
      this.fill(now.coordinatorId);
      return;
    }
    this.creating.delete(sessionId);
    if (this.stopping.has(sessionId)) await this.interrupt(sessionId);
  }

  /** Marks all of `rows` that can be stopped, in order, before it interrupts any. */
  private async stopRows(rows: ThreadRow[], by: 'owner' | 'coordinator'): Promise<void> {
    const toInterrupt: string[] = [];
    for (const row of rows) {
      const { sessionId, state } = row;
      // `stopping`: stopped before, but its turn may run on (the interrupt failed, say).
      const mayRun = isRunning(state) || this.stopping.has(sessionId);
      if (!mayRun && state !== 'queued') continue;
      if (mayRun) {
        this.stopping.add(sessionId);
        this.ending.delete(sessionId);
        // `begin` interrupts one whose chat is still being made.
        if (!this.creating.has(sessionId)) toInterrupt.push(sessionId);
      }
      this.set(row, {
        state: 'stopped',
        turnBy: null,
        ...(by === 'owner' && { ownerStopped: true }),
      });
    }
    await Promise.all(toInterrupt.map((id) => this.interrupt(id)));
  }

  private async interrupt(sessionId: string): Promise<void> {
    const { chats, onError } = this.deps;
    try {
      await chats.interrupt(sessionId);
    } catch (err) {
      onError(err, `stopping thread ${sessionId}`);
    }
    // Otherwise the end of its turn is still to be told.
    if (!isRunning(chats.status(sessionId))) this.stopping.delete(sessionId);
  }

  /** What the thread changed so far; undefined when git can't tell. */
  private async measure(row: ThreadRow): Promise<Changes | undefined> {
    try {
      return await this.deps.trees.changes(row.dir, row.base);
    } catch (err) {
      this.deps.onError(err, `measuring the changes of thread ${row.sessionId}`);
      return undefined;
    }
  }

  /** Stores the report of a cut off turn in place of any unsent one of the thread. */
  private reportInterrupted(row: ThreadRow): void {
    const { store } = this.deps;
    const unsent = store.reports(row.coordinatorId).filter((r) => r.sessionId === row.sessionId);
    let reply = '';
    try {
      reply = this.deps.chats.lastReply(row.sessionId);
    } catch (err) {
      this.deps.onError(err, `reading the last reply of thread ${row.sessionId}`);
    }
    store.addReport(row.coordinatorId, {
      sessionId: row.sessionId,
      wake: true,
      text: reportText({
        title: row.title,
        agent: row.agent,
        outcome: 'interrupted',
        branch: row.branch,
        // No `changes`: measuring takes git, and the service's start does not wait for it.
        reply,
        byOwner: row.turnBy === 'owner',
      }),
    });
    store.takeReports(unsent.map((r) => r.id));
  }

  /** Throws only when nothing was stored. */
  private set(row: ThreadRow, patch: Partial<ThreadRow>): void {
    this.deps.store.update(row.sessionId, patch);
    this.tell([row.coordinatorId, row.sessionId]);
  }

  private tell(ids: string[]): void {
    try {
      this.deps.changed(ids);
    } catch (err) {
      this.deps.onError(err, 'telling of changed threads');
    }
  }
}
