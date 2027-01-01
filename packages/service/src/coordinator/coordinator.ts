/**
 * Coordinator threads: starts the threads of an approved plan, a few at a time,
 * keeps each one's state, and stores a report of each turn that ends
 * (`deliveries.ts` brings those to the coordinator, `messages.ts` its messages
 * to the threads). Design:
 * docs/superpowers/specs/2026-12-30-coordinator-threads-design.md.
 *
 * The store is written synchronously, so each step here is read and written in
 * one go; what is awaited in between is checked again afterwards.
 */
import {
  CHAT_THREADS_ERRORS,
  GIT_ERRORS,
  THREAD_MESSAGES_MAX,
  type ChatPermissionMode,
  type ChatStatus,
  type ChatThread,
  type ThreadAgent,
  type ThreadPlan,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { Deliveries, type Along } from './deliveries.js';
import { ThreadMessages } from './messages.js';
import { reportText, taskMessage, type ReportInput } from './report.js';
import type { PendingReport, ThreadRow, ThreadStore } from './store.js';
import { ThreadChanges } from './thread-changes.js';
import type { Worktrees } from './worktrees.js';

/** What a coordinator needs of the service's chats. */
export type Chats = {
  /** Resolves once the chat exists and its first turn began, not when that turn ends. */
  create(p: {
    sessionId: string;
    cwd: string;
    text: string;
    permissionMode: ChatPermissionMode;
    effort?: string;
  }): Promise<void>;
  /**
   * Resolves once the chat took the message and `status` tells of its turn.
   * `wanted` is asked at the last moment: false withdraws it, and `send` rejects.
   */
  send(sessionId: string, text: string, wanted: () => boolean): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  /** Undefined: no process and never started. */
  status(sessionId: string): ChatStatus | undefined;
  /** Which stopped threads have chats. Looks at the live list once for the whole plan. */
  existing(sessionIds: string[]): string[];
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
  /** The chat is in the archive. */
  isArchived(sessionId: string): boolean;
  /** The coordinator and those of its threads whose stored state changed. */
  changed(ids: string[]): void;
  onError(e: unknown, ctx: string): void;
  /** The clock (tests). */
  now?: () => number;
};

/** A turn that is over and whose changes are being measured; dropped when it was stopped after all. */
type End = { dropped: boolean };
type Report = Pick<PendingReport, 'wake' | 'text'>;
type Stopper = 'owner' | 'coordinator';

/** The states that hold one of the coordinator's places, and the statuses that lead to them. */
const isRunning = (s: ChatThread['state'] | ChatStatus | undefined): s is 'working' | 'needsYou' =>
  s === 'working' || s === 'needsYou';

const STOP_WARNING =
  'A thread or one of its commands may still be running. Check the thread before continuing.';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class Coordinator {
  /** The last `start` of each coordinator: a plan's positions follow the one before. */
  private readonly starts = new Map<string, Promise<unknown>>();
  /** Plans that have no rows yet, for `stopAll`. */
  private readonly unstored = new Set<{ coordinatorId: string; stopped: boolean }>();
  /** Chats auto-resume continued, until they tell of that turn. */
  private readonly continued = new Set<string>();
  /** Threads whose `chats.create` has not settled. */
  private readonly creating = new Set<string>();
  /** Stopped threads whose turn may still run: what it tells is not a new turn. */
  private readonly stopping = new Set<string>();
  /**
   * Threads whose stop could not be stored, and who stopped them: a queued one
   * does not start, a running one is stored as stopped once its turn ends.
   */
  private readonly unstoredStops = new Map<string, Stopper>();
  /** Coordinators the owner stopped, when the hold could not be stored. */
  private readonly unstoredHolds = new Set<string>();
  /** The turn end that sets each thread's state once its changes are measured. */
  private readonly ending = new Map<string, End>();
  private readonly changes: ThreadChanges;
  private readonly deliveries: Deliveries;
  private readonly messages: ThreadMessages;

  constructor(private readonly deps: Deps) {
    const { store, trees, chats } = deps;
    const onError = (e: unknown, ctx: string) => deps.onError(e, ctx);
    this.changes = new ThreadChanges({
      store,
      trees,
      now: deps.now ?? Date.now,
      changed: (row) => this.tell([row.coordinatorId, row.sessionId]),
      onError,
    });
    const held = (id: string) => this.held(id);
    this.deliveries = new Deliveries({ store, chats, held, onError });
    this.messages = new ThreadMessages({
      store,
      chats,
      held,
      set: (row, patch) => this.set(row, patch),
      isEnding: (id) => this.ending.has(id),
      // An end still being measured is of the turn before.
      began: (id) => void this.ending.delete(id),
      // The interrupt of a stop just after it was taken may have come before the turn.
      taken: async (id) => {
        if (this.stopping.has(id)) await this.interrupt(id);
      },
      refused: (id) => this.stoppedIfIdle(id),
      failed: (id, err) => this.notStarted(id, err),
      rested: (coordinatorId) => this.fill(coordinatorId),
      onError,
    });
  }

  /**
   * Starts an approved plan. Resolves once every worktree is made and the first
   * threads were begun; a chat that then can't be made shows in its state.
   */
  async start(
    coordinatorId: string,
    plan: ThreadPlan,
    approvedCopies: readonly string[] = [],
  ): Promise<ChatThread[]> {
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
      const current = await origin;
      const { repo, base } = current;
      // The card may have waited for days. Keep only the files it named that
      // still qualify, even if .worktreeinclude now matches more files.
      const approved = new Set(approvedCopies);
      const source = { ...current, copies: current.copies.filter((file) => approved.has(file)) };
      const first = (this.deps.store.of(coordinatorId).at(-1)?.position ?? -1) + 1;
      const projectId = this.deps.projectOf(cwd);
      const rows: ThreadRow[] = [];
      for (const [i, item] of plan.threads.entries()) {
        const row: ThreadRow = {
          ...item,
          effort: item.effort ?? null,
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
          archiveBranch: null,
          messagesLeft: THREAD_MESSAGES_MAX,
          ownerStopped: false,
          error: null,
          nextMessage: null,
          turnBy: null,
        };
        rows.push(row);
        if (token.stopped) continue;
        try {
          Object.assign(row, await trees.create(source, item.title), { worktree: 'present' });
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
      return this.view(this.deps.store.of(coordinatorId).filter((r) => ids.has(r.sessionId)));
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

  /**
   * A coordinator's threads in plan order. Also starts a check of those at
   * rest, which tells `changed` when it finds something new.
   */
  list(coordinatorId: string): ChatThread[] {
    const rows = this.deps.store.of(coordinatorId);
    this.changes.refresh(rows);
    const threads = this.view(rows);
    if (threads.length) {
      const archived = this.deps.store.archivedOf(coordinatorId);
      const empty = new Set(rows.filter((r) => this.stoppedAtRest(r)).map((r) => r.sessionId));
      if (empty.size) for (const id of this.deps.chats.existing([...empty])) empty.delete(id);
      for (const t of threads) {
        if (archived.has(t.sessionId)) t.archived = true;
        if (empty.has(t.sessionId)) {
          t.hasChat = false;
          t.canArchive = true;
        }
      }
    }
    return threads;
  }

  /**
   * What is known now of the threads among `ids` and of the coordinators' among
   * them, or of every thread: for chat lists, so it starts no check.
   */
  known(ids?: readonly string[]): ChatThread[] {
    return this.view(ids ? this.deps.store.about(ids) : this.deps.store.all());
  }

  private view(rows: ThreadRow[]): ChatThread[] {
    return rows.map((row) => {
      const changes = this.changes.get(row.sessionId);
      return {
        sessionId: row.sessionId,
        coordinatorId: row.coordinatorId,
        title: row.title,
        agent: row.agent,
        ...(row.effort !== null && { effort: row.effort }),
        state: row.state,
        branch: row.branch,
        base: row.base,
        position: row.position,
        worktree: row.worktree,
        ...(row.archiveBranch && { branchKept: row.archiveBranch === 'kept' }),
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

  /** A plan of its is being started, which has no rows yet. */
  isStartingPlan(coordinatorId: string): boolean {
    return [...this.unstored].some((p) => p.coordinatorId === coordinatorId);
  }

  /** The thread works, waits for its owner or for a place, or was stopped and still ends its turn. */
  isActive(row: ThreadRow): boolean {
    return row.state === 'queued' || isRunning(row.state) || this.stopping.has(row.sessionId);
  }

  /** A stopped queue entry has an id and often a worktree, but no chat to move. */
  stoppedWithoutChat(row: ThreadRow): boolean {
    return this.stoppedAtRest(row) && this.isGone(row.sessionId);
  }

  private stoppedAtRest(row: ThreadRow): boolean {
    return (
      row.state === 'stopped' &&
      row.nextMessage === null &&
      row.turnBy === null &&
      !this.isActive(row) &&
      !this.isStarting(row.sessionId)
    );
  }

  /** How many threads start by themselves once a place is free: not those of a held coordinator. */
  queuedCount(): number {
    const queued = this.deps.store.all().filter((r) => r.state === 'queued');
    return queued.filter((r) => !this.unstoredStops.has(r.sessionId) && !this.held(r.coordinatorId))
      .length;
  }

  /**
   * A chat's status changed. It never ends a turn (`turnEnded` does), but it
   * tells that the owner began one in a thread that had none, and that a
   * coordinator can take its reports.
   */
  statusChanged(sessionId: string, status: ChatStatus): void {
    const row = this.deps.store.get(sessionId);
    const isContinued = isRunning(status) && this.continued.delete(sessionId);
    if (!row) {
      if (status === 'idle') void this.deliveries.idle(sessionId);
      return;
    }
    if (this.stopping.has(sessionId)) {
      this.stoppedIfIdle(sessionId, status);
      return;
    }
    // One that never began has no turn; one with a message waiting may get the owner's first.
    if (!isRunning(status) || (row.state === 'queued' && row.nextMessage === null)) return;
    // A turn that was stopped, or whose changes are being measured, is over: this is the next one.
    const isNext =
      !isRunning(row.state) ||
      this.unstoredStops.has(sessionId) ||
      this.ending.has(sessionId) ||
      this.messages.isBetweenTurns(sessionId);
    if (!isNext && row.state === status) return;
    try {
      // With a message on its way the turn before ended first, and this one is that message's.
      const isCoordinators = isContinued || this.messages.isSending(sessionId);
      const turnBy = isCoordinators ? 'coordinator' : 'owner';
      this.set(row, isNext ? { state: status, turnBy, error: null } : { state: status });
      // Not before it is stored: the next status then still tells of the new turn.
      this.unstoredStops.delete(sessionId);
      this.ending.delete(sessionId);
      if (isNext) this.messages.turnBegan(sessionId);
    } catch (err) {
      this.deps.onError(err, `storing the status of thread ${sessionId}`);
    }
  }

  /**
   * A chat's turn is over and none of its agents work on. A thread's place goes
   * to the next and its report to the coordinator; a coordinator gets what
   * gathered. Resolves after that delivery.
   */
  async turnEnded(sessionId: string, ok: boolean): Promise<void> {
    const row = this.deps.store.get(sessionId);
    if (!row) {
      if (ok) this.deliveries.resume(sessionId);
      return this.deliveries.deliver(sessionId);
    }
    // One with a message on its way, or still being made, is interrupted after that.
    if (!this.isStarting(sessionId)) this.releaseStop(sessionId);
    if (!isRunning(row.state)) return;
    const stoppedBy = this.unstoredStops.get(sessionId);
    if (stoppedBy) {
      this.storeStop(row, stoppedBy);
      this.fill(row.coordinatorId);
      return;
    }
    const end: End = { dropped: false };
    this.ending.set(sessionId, end);
    // Now: the next turn may begin while the changes are measured.
    const reply = this.replyOf(row);
    const changes = await this.changes.measure(row);
    if (end.dropped) return;
    const nothing = changes?.files === 0 && !changes.uncommitted;
    const state = !ok ? 'failed' : nothing ? 'done' : 'ready';
    // Otherwise the next turn began, and only the report of this one is left to store.
    const isLast = this.ending.get(sessionId) === end;
    if (isLast) this.changes.set(sessionId, changes);
    try {
      // A message on its way keeps the place. One that waited while the owner's turn ran
      // waits for a place again.
      const keepsPlace = this.messages.isSending(sessionId);
      const isWaiting = this.deps.store.get(sessionId)?.nextMessage != null;
      const rest = { state: isWaiting ? 'queued' : state, turnBy: null } as const;
      this.endTurn(
        row,
        !isLast ? {} : keepsPlace ? { state: 'working' } : rest,
        this.report(row, {
          outcome: ok ? 'finished' : 'failed',
          reply,
          ...(changes && { changes }),
        }),
      );
      if (isLast) {
        this.ending.delete(sessionId);
        this.messages.turnEnded(sessionId, state);
      }
    } catch (err) {
      // It keeps its place and its `ending`: it can end again, be stopped or be continued.
      this.deps.onError(err, `storing the end of a turn of thread ${sessionId}`);
    }
    this.fill(row.coordinatorId);
    await this.deliveries.deliver(row.coordinatorId);
  }

  /**
   * The owner wrote in a chat: told once it took the message, and before what it
   * tells of the turn. In a coordinator that ends a hold; the reports that wait
   * go out after that turn. A turn of the coordinator that runs in a thread
   * stays its own.
   */
  ownerWrote(sessionId: string): void {
    const { store } = this.deps;
    this.continued.delete(sessionId);
    if (store.get(sessionId)) {
      this.attempt(`storing that the owner wrote in thread ${sessionId}`, () =>
        store.update(sessionId, {
          messagesLeft: THREAD_MESSAGES_MAX,
          ownerStopped: false,
        }),
      );
      // What the chat tells from here on is of the owner's turn.
      this.stopping.delete(sessionId);
      this.unstoredStops.delete(sessionId);
      return;
    }
    this.deliveries.resume(sessionId);
    if (this.held(sessionId)) {
      this.unstoredHolds.delete(sessionId);
      this.attempt(`lifting the hold of ${sessionId}`, () => store.setHeld(sessionId, false));
    }
    const rows = store.of(sessionId);
    for (const { sessionId: id } of rows) {
      this.attempt(`restoring the messages of thread ${id}`, () =>
        store.update(id, { messagesLeft: THREAD_MESSAGES_MAX }),
      );
    }
    if (rows.length > 0) this.fill(sessionId);
  }

  /** What came of the owner's own turns in threads, for the message they send the coordinator now. */
  along(sessionId: string): Along | undefined {
    return this.deliveries.along(sessionId);
  }

  /**
   * Auto-resume continued a chat, told before what the chat tells of that turn:
   * a new turn of a thread is the coordinator's then, whose work it goes on with.
   */
  autoResumed(sessionId: string): void {
    this.continued.add(sessionId);
  }

  /**
   * The owner pressed Stop in a chat, told before that turn's end. A
   * coordinator's threads go on, but nothing new starts or is sent to it; a
   * thread is stopped, and its chat interrupts itself.
   */
  ownerStopped(sessionId: string): void {
    const row = this.deps.store.get(sessionId);
    if (row) {
      for (const id of this.markStopped([row], 'owner').toInterrupt) this.stoppedIfIdle(id);
      return;
    }
    if (!this.isStartingPlan(sessionId) && !this.isCoordinator(sessionId)) return;
    this.hold(sessionId);
  }

  /** More threads may work at once now: queued ones start. */
  limitChanged(): void {
    for (const id of new Set(this.deps.store.all().map((r) => r.coordinatorId))) this.fill(id);
  }

  /**
   * The last message to a coordinator came back unread. Its reports wait until
   * the owner writes to it, or a turn of it ends well.
   */
  returned(coordinatorId: string): void {
    this.attempt(`keeping the reports for ${coordinatorId}`, () =>
      this.deliveries.returned(coordinatorId),
    );
  }

  /**
   * The chat was deleted. A thread's place goes to the next; a coordinator's
   * queued threads never start, and those that run go on for the owner.
   */
  forget(sessionId: string): void {
    const { store } = this.deps;
    const row = store.get(sessionId);
    for (const plan of this.unstored) {
      if (plan.coordinatorId === sessionId) plan.stopped = true;
    }
    for (const thread of store.of(sessionId)) {
      if (thread.state === 'queued') this.storeStop(thread, 'owner');
    }
    this.attempt(`forgetting ${sessionId}`, () => store.remove(sessionId));
    this.unstoredHolds.delete(sessionId);
    this.deliveries.forget(sessionId);
    this.continued.delete(sessionId);
    if (!row) return;
    this.messages.stop(sessionId);
    this.dropEnd(sessionId);
    this.stopping.delete(sessionId);
    this.unstoredStops.delete(sessionId);
    this.changes.forget(sessionId);
    this.tell([row.coordinatorId, sessionId]);
    this.fill(row.coordinatorId);
  }

  /**
   * The coordinator's message to one of its threads. One at rest takes a free
   * place or waits for one. Rejects when it may not be sent, or was not taken.
   */
  message(coordinatorId: string, threadId: string, text: string): Promise<void> {
    return this.messages.inOrder(threadId, async () => {
      const row = this.messageable(coordinatorId, threadId);
      const all = row.nextMessage === null ? text : `${row.nextMessage}\n\n${text}`;
      if (row.state === 'queued' || !(isRunning(row.state) || this.hasPlace(coordinatorId))) {
        const messagesLeft = row.messagesLeft - 1;
        this.set(row, { state: 'queued', error: null, messagesLeft, nextMessage: all });
        this.unstoredStops.delete(threadId);
        this.fill(coordinatorId);
        return;
      }
      // Throws before anything is sent when its place can't be stored: the stop then stays known.
      const sent = this.messages.send(row, all);
      this.unstoredStops.delete(threadId);
      await sent;
    });
  }

  /** The recent messages of one of the coordinator's threads. */
  async read(coordinatorId: string, threadId: string): Promise<string> {
    return this.deps.chats.recent(this.own(coordinatorId, threadId).sessionId);
  }

  /** Commits what a thread at rest left uncommitted; false when there was nothing. */
  async commit(coordinatorId: string, threadId: string, message: string): Promise<boolean> {
    const row = this.own(coordinatorId, threadId);
    if (isRunning(row.state) || this.stopping.has(threadId)) {
      throw new ServiceError(
        CHAT_THREADS_ERRORS.working,
        'This thread is still working. Commit once it is finished.',
      );
    }
    this.requireWorktree(row);
    const committed = await this.deps.trees.commit(row.dir, row.branch, message);
    // A turn that began meanwhile is measured when it ends.
    const now = this.deps.store.get(threadId);
    if (now && !isRunning(now.state)) await this.changes.check(now);
    return committed;
  }

  /** The owner has looked at a thread's work. */
  reviewed(sessionId: string): void {
    const row = this.deps.store.get(sessionId);
    if (row?.state !== 'ready') return;
    this.set(row, { state: 'done' });
  }

  /**
   * Stops one thread; one that neither runs nor waits for a place stays as it
   * is. Rejects when the stop could not be stored, but interrupts all the same.
   */
  async stop(sessionId: string, by: Stopper): Promise<void> {
    const row = this.deps.store.get(sessionId);
    if (row) await this.stopRows([row], by);
  }

  /** The owner's Stop all: the queued threads too, and plans still being started. Rejects as `stop`. */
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
   * At service start, and when the service is about to end its chats: what ran
   * is cut off. Nothing goes on by itself until the owner writes to the coordinator.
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
    const { store } = this.deps;
    const cut = rows.filter((r) => isRunning(r.state));
    if (cut.length === 0 && !rows.some((r) => r.state === 'queued')) return;
    this.hold(coordinatorId);
    const stored: string[] = [];
    for (const row of cut) {
      try {
        // No changes: measuring takes git, and the service's start does not wait for it.
        const report = this.report(row, { outcome: 'interrupted', reply: this.replyOf(row) });
        store.interrupt(row.sessionId, report && { ...report, wake: true });
        stored.push(row.sessionId);
      } catch (err) {
        this.deps.onError(err, `recovering thread ${row.sessionId}`);
      }
    }
    if (stored.length > 0) this.tell([coordinatorId, ...stored]);
  }

  /**
   * Lets queued threads take the free places, in plan order. Synchronous, so
   * two calls can't give one place, or start one thread, twice.
   */
  private fill(coordinatorId: string): void {
    const { store, onError } = this.deps;
    try {
      while (!this.held(coordinatorId)) {
        const next = store
          .of(coordinatorId)
          .find((r) => r.state === 'queued' && !this.unstoredStops.has(r.sessionId));
        if (!next || !this.hasPlace(coordinatorId)) return;
        const { sessionId, nextMessage } = next;
        const start =
          nextMessage === null ? this.begin(next) : this.messages.sendWaiting(next, nextMessage);
        this.messages.starting(
          sessionId,
          start.catch((err: unknown) => onError(err, `starting thread ${sessionId}`)),
        );
      }
    } catch (err) {
      // No second try here: the thread is still queued, so it would never end.
      onError(err, `starting the queued threads of ${coordinatorId}`);
    }
  }

  private hasPlace(coordinatorId: string): boolean {
    const running = this.deps.store
      .of(coordinatorId)
      .filter((r) => isRunning(r.state) || this.stopping.has(r.sessionId));
    return running.length < this.deps.atOnce();
  }

  /** Takes a place for a thread and makes its chat. Throws at once when the place can't be stored. */
  private begin(row: ThreadRow): Promise<void> {
    // Before the place is told: a stop then waits for the chat to exist.
    this.creating.add(row.sessionId);
    try {
      this.set(row, { state: 'working', turnBy: 'coordinator' });
    } catch (err) {
      this.creating.delete(row.sessionId);
      throw err;
    }
    return this.create(row);
  }

  private async create(row: ThreadRow): Promise<void> {
    const { sessionId, cwd, permissionMode, effort } = row;
    const text = taskMessage(row, row.branch);
    try {
      await this.deps.chats.create({
        sessionId,
        cwd,
        permissionMode,
        text,
        ...(effort !== null && { effort }),
      });
    } catch (err) {
      this.creating.delete(sessionId);
      this.releaseStop(sessionId);
      await this.notStarted(sessionId, err);
      return;
    }
    this.creating.delete(sessionId);
    if (this.stopping.has(sessionId)) await this.interrupt(sessionId);
  }

  /**
   * A thread that took its place could not begin its turn: it failed, and the
   * coordinator is told.
   */
  private async notStarted(sessionId: string, err: unknown): Promise<void> {
    this.deps.onError(err, `starting thread ${sessionId}`);
    const row = this.deps.store.get(sessionId);
    // Not when it was stopped meanwhile, or had its turn after all.
    if (!row || !isRunning(row.state) || row.turnBy !== 'coordinator') return;
    const stoppedBy = this.unstoredStops.get(sessionId);
    if (stoppedBy) {
      this.storeStop(row, stoppedBy);
    } else {
      this.dropEnd(sessionId);
      const error = messageOf(err);
      const report = this.report(row, { outcome: 'failed', reply: error });
      this.endTurn(row, { state: 'failed', error, turnBy: null }, report);
    }
    this.fill(row.coordinatorId);
    await this.deliveries.deliver(row.coordinatorId);
  }

  /** A thread of this coordinator. */
  private own(coordinatorId: string, threadId: string): ThreadRow {
    const row = this.deps.store.get(threadId);
    if (row?.coordinatorId !== coordinatorId) {
      throw new ServiceError('NOT_FOUND', 'You have no thread with this id.');
    }
    return row;
  }

  private requireWorktree(row: ThreadRow): void {
    if (row.worktree === 'present') return;
    throw new ServiceError(GIT_ERRORS.conflict, "This thread's folder is gone.");
  }

  /** The coordinator's thread, if it may send it a message now. */
  private messageable(coordinatorId: string, threadId: string): ThreadRow {
    const row = this.own(coordinatorId, threadId);
    const { stopped, working, limit } = CHAT_THREADS_ERRORS;
    if (this.held(coordinatorId)) {
      throw new ServiceError(stopped, 'The owner stopped you. Wait until they write to you.');
    }
    if (row.ownerStopped || this.unstoredStops.get(threadId) === 'owner') {
      throw new ServiceError(
        stopped,
        'The owner stopped this thread. You can message it once they have written in it.',
      );
    }
    // It would work where the owner doesn't look.
    if (this.deps.isArchived(threadId)) {
      throw new ServiceError(
        stopped,
        'This thread is archived. You can message it once the owner brings it back.',
      );
    }
    this.requireWorktree(row);
    if (row.state === 'queued') {
      if (row.nextMessage === null) {
        throw new ServiceError(working, 'This thread has not started yet.');
      }
    } else if (!isRunning(row.state) && this.isGone(threadId)) {
      throw new ServiceError(GIT_ERRORS.conflict, 'This thread never started, so it has no chat.');
    }
    if (this.stopping.has(threadId)) {
      throw new ServiceError(working, 'This thread is still stopping. Try again in a moment.');
    }
    if (row.messagesLeft <= 0) {
      throw new ServiceError(
        limit,
        `You sent this thread ${THREAD_MESSAGES_MAX} messages. Ask the owner how to go on.`,
      );
    }
    return row;
  }

  /**
   * Stops all of one coordinator's `rows` that can be. A failed write keeps no
   * chat running: it rejects with the first one after every interrupt was tried.
   */
  private async stopRows(rows: ThreadRow[], by: Stopper): Promise<void> {
    const { toInterrupt, failures } = this.markStopped(rows, by);
    const results = await Promise.all(toInterrupt.map((id) => this.interrupt(id)));
    if (failures.length > 0) throw failures[0];
    if (results.includes(false)) {
      throw new ServiceError('STOP_FAILED', STOP_WARNING);
    }
  }

  /** Marks them in order, before any is interrupted; synchronous, so nothing starts in between. */
  private markStopped(
    rows: ThreadRow[],
    by: Stopper,
  ): { toInterrupt: string[]; failures: unknown[] } {
    const toInterrupt: string[] = [];
    const failures: unknown[] = [];
    for (const row of rows) {
      const { sessionId, state } = row;
      // `stopping`: stopped before, but its turn may run on (the interrupt failed, say).
      const mayRun = isRunning(state) || this.stopping.has(sessionId);
      if (!mayRun && state !== 'queued' && row.nextMessage === null) continue;
      if (mayRun) {
        this.stopping.add(sessionId);
        this.dropEnd(sessionId);
        this.messages.stop(sessionId);
        // `create` interrupts one whose chat is still being made.
        if (!this.creating.has(sessionId)) toInterrupt.push(sessionId);
      }
      const failure = this.storeStop(row, by);
      if (failure) failures.push(failure.err);
    }
    // After a failed write the owner may have to stop again: nothing new starts meanwhile.
    if (rows[0] && failures.length === 0) this.fill(rows[0].coordinatorId);
    return { toInterrupt, failures };
  }

  /** The turn that ended does not count: it is not reported and sets no state. */
  private dropEnd(sessionId: string): void {
    const end = this.ending.get(sessionId);
    if (end) end.dropped = true;
    this.ending.delete(sessionId);
  }

  /** Gives the failure when the stop can't be stored, and remembers the stop. */
  private storeStop(row: ThreadRow, stoppedBy: Stopper): { err: unknown } | undefined {
    const { sessionId } = row;
    // An owner's stop that could not be stored stays the owner's.
    const by = this.unstoredStops.get(sessionId) === 'owner' ? 'owner' : stoppedBy;
    try {
      this.set(row, {
        state: 'stopped',
        error: null,
        turnBy: null,
        nextMessage: null,
        ...(by === 'owner' && { ownerStopped: true }),
      });
      this.unstoredStops.delete(sessionId);
      return undefined;
    } catch (err) {
      if (row.state !== 'stopped') this.unstoredStops.set(sessionId, by);
      this.deps.onError(err, `storing the stop of thread ${sessionId}`);
      return { err };
    }
  }

  private async interrupt(sessionId: string): Promise<boolean> {
    const { chats, onError } = this.deps;
    try {
      await chats.interrupt(sessionId);
      return true;
    } catch (err) {
      onError(err, `stopping thread ${sessionId}`);
      // A stop during chat creation or handoff has already returned to its caller.
      this.attempt(`recording the failed interrupt of ${sessionId}`, () => {
        const row = this.deps.store.get(sessionId);
        if (row?.state === 'stopped') this.set(row, { error: STOP_WARNING });
      });
      return false;
    } finally {
      this.stoppedIfIdle(sessionId);
    }
  }

  /** A stopped thread's turn is over, unless its chat still runs or is about to. */
  private stoppedIfIdle(sessionId: string, status = this.deps.chats.status(sessionId)): void {
    if (!isRunning(status) && !this.isStarting(sessionId)) this.releaseStop(sessionId);
  }

  /** Don't let a queued thread take a place while its predecessor is still stopping. */
  private releaseStop(sessionId: string): void {
    if (!this.stopping.delete(sessionId)) return;
    const row = this.deps.store.get(sessionId);
    if (row?.state === 'stopped') this.fill(row.coordinatorId);
  }

  /** Its chat is being made or a message is on its way: idle does not mean over yet. */
  private isStarting(sessionId: string): boolean {
    return this.creating.has(sessionId) || this.messages.isOut(sessionId);
  }

  /** Counts also when it can't be stored. */
  private hold(coordinatorId: string): void {
    this.unstoredHolds.add(coordinatorId);
    this.attempt(`holding ${coordinatorId}`, () => {
      this.deps.store.setHeld(coordinatorId, true);
      this.unstoredHolds.delete(coordinatorId);
    });
  }

  private held(coordinatorId: string): boolean {
    return this.unstoredHolds.has(coordinatorId) || this.deps.store.held(coordinatorId);
  }

  /** Neither a status nor a folder: the chat was deleted, or never was. */
  private isGone(sessionId: string): boolean {
    const { chats } = this.deps;
    return chats.status(sessionId) === undefined && chats.cwd(sessionId) === undefined;
  }

  private replyOf(row: ThreadRow): string {
    try {
      return this.deps.chats.lastReply(row.sessionId);
    } catch (err) {
      this.deps.onError(err, `reading the last reply of thread ${row.sessionId}`);
      return '';
    }
  }

  /** The report of `row`'s turn; none when the coordinator's chat is gone and nobody would read it. */
  private report(
    row: ThreadRow,
    turn: Pick<ReportInput, 'outcome' | 'reply' | 'changes'>,
  ): Report | undefined {
    if (this.isGone(row.coordinatorId)) return undefined;
    const { title, agent, branch } = row;
    const byOwner = row.turnBy === 'owner';
    return { wake: !byOwner, text: reportText({ title, agent, branch, byOwner, ...turn }) };
  }

  /** Throws only when nothing was stored. */
  private endTurn(row: ThreadRow, patch: Partial<ThreadRow>, report: Report | undefined): void {
    this.deps.store.endTurn(row.sessionId, patch, report);
    if (patch.state) this.tell([row.coordinatorId, row.sessionId]);
  }

  /** Throws only when nothing was stored. */
  private set(row: ThreadRow, patch: Partial<ThreadRow>): void {
    this.deps.store.update(row.sessionId, patch);
    if (isRunning(patch.state)) this.changes.turnBegan(row.sessionId);
    this.tell([row.coordinatorId, row.sessionId]);
  }

  /** For what has no caller to tell of a failure. */
  private attempt(ctx: string, run: () => void): void {
    try {
      run();
    } catch (err) {
      this.deps.onError(err, ctx);
    }
  }

  private tell(ids: string[]): void {
    try {
      this.deps.changed(ids);
    } catch (err) {
      this.deps.onError(err, 'telling of changed threads');
    }
  }
}
