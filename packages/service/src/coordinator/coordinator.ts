/**
 * Coordinator threads: starts the threads of an approved plan, a few at a time,
 * keeps each one's state, and stores a report of each turn that ends
 * (`deliveries.ts` brings those to the coordinator). Design:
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
import { Deliveries } from './deliveries.js';
import { followUpMessage, reportText, taskMessage, type ReportInput } from './report.js';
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
  }): Promise<void>;
  /**
   * Resolves once the chat took the message and `status` tells of its turn.
   * `wanted` is asked at the last moment: false withdraws it, and `send` rejects.
   */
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
  /** The clock (tests). */
  now?: () => number;
};

/** A turn that is over and whose changes are being measured. */
type End = {
  /** The turn was stopped after all, or never was one: it is not reported. */
  dropped: boolean;
  /** The state it leads to, once measured. */
  state?: ChatThread['state'];
};
type Report = Pick<PendingReport, 'wake' | 'text'>;
type Stopper = 'owner' | 'coordinator';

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
  /** Threads with a message on its way, and whether they were stopped since. */
  private readonly sending = new Map<string, { stopped: boolean }>();
  /** What each thread's next start or message waits for: they go one after another. */
  private readonly sends = new Map<string, Promise<void>>();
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
    this.deliveries = new Deliveries({ store, chats, held: (id) => this.held(id), onError });
  }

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
    return this.view(rows);
  }

  private view(rows: ThreadRow[]): ChatThread[] {
    return rows.map((row) => {
      const changes = this.changes.get(row.sessionId);
      return {
        sessionId: row.sessionId,
        coordinatorId: row.coordinatorId,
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
   * tells that the owner began one in a thread that had none, and that a
   * coordinator can take its reports.
   */
  statusChanged(sessionId: string, status: ChatStatus): void {
    const row = this.deps.store.get(sessionId);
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
      !isRunning(row.state) || this.unstoredStops.has(sessionId) || this.ending.has(sessionId);
    if (!isNext && row.state === status) return;
    try {
      // With a message on its way the turn before ended first, and this one is that message's.
      const turnBy = this.sending.has(sessionId) ? 'coordinator' : 'owner';
      this.set(row, isNext ? { state: status, turnBy, error: null } : { state: status });
      // Not before it is stored: the next status then still tells of the new turn.
      this.unstoredStops.delete(sessionId);
      this.ending.delete(sessionId);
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
    if (!row) return this.deliveries.deliver(sessionId);
    // One with a message on its way, or still being made, is interrupted after that.
    if (!this.isStarting(sessionId)) this.stopping.delete(sessionId);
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
    end.state = !ok ? 'failed' : nothing ? 'done' : 'ready';
    // Otherwise the next turn began, and only the report of this one is left to store.
    const isLast = this.ending.get(sessionId) === end;
    if (isLast) this.changes.set(sessionId, changes);
    try {
      // A message that waited while the owner's turn ran waits for a place again.
      const isWaiting = this.deps.store.get(sessionId)?.nextMessage != null;
      this.endTurn(
        row,
        isLast ? { state: isWaiting ? 'queued' : end.state, turnBy: null } : {},
        this.report(row, {
          outcome: ok ? 'finished' : 'failed',
          reply,
          ...(changes && { changes }),
        }),
      );
      if (isLast) this.ending.delete(sessionId);
    } catch (err) {
      // It keeps its place and its `ending`: it can end again, be stopped or be continued.
      this.deps.onError(err, `storing the end of a turn of thread ${sessionId}`);
    }
    this.fill(row.coordinatorId);
    await this.deliveries.deliver(row.coordinatorId);
  }

  /**
   * The owner wrote in a chat, told before its turn begins. In a coordinator
   * that ends a hold; the reports that wait go out after that turn.
   */
  ownerWrote(sessionId: string): void {
    const { store } = this.deps;
    const row = store.get(sessionId);
    if (row) {
      this.attempt(`storing that the owner wrote in thread ${sessionId}`, () =>
        store.update(sessionId, {
          messagesLeft: THREAD_MESSAGES_MAX,
          ownerStopped: false,
          ...(isRunning(row.state) && { turnBy: 'owner' }),
        }),
      );
      // What the chat tells from here on is of the owner's turn.
      this.stopping.delete(sessionId);
      this.unstoredStops.delete(sessionId);
      return;
    }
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
    const isStarting = [...this.unstored].some((p) => p.coordinatorId === sessionId);
    if (!isStarting && !this.isCoordinator(sessionId)) return;
    this.attempt(`holding ${sessionId}`, () => {
      this.unstoredHolds.add(sessionId);
      this.deps.store.setHeld(sessionId, true);
      this.unstoredHolds.delete(sessionId);
    });
  }

  /**
   * The coordinator's message to one of its threads. One at rest takes a free
   * place or waits for one. Rejects when it may not be sent, or was not taken.
   */
  message(coordinatorId: string, threadId: string, text: string): Promise<void> {
    return this.inOrder(threadId, async () => {
      const row = this.messageable(coordinatorId, threadId);
      const messagesLeft = row.messagesLeft - 1;
      const nextMessage = row.nextMessage === null ? text : `${row.nextMessage}\n\n${text}`;
      const running = isRunning(row.state);
      if (row.state === 'queued' || (!running && !this.hasPlace(coordinatorId))) {
        this.set(row, { state: 'queued', error: null, messagesLeft, nextMessage });
        this.unstoredStops.delete(threadId);
        this.fill(coordinatorId);
        return;
      }
      const token = { stopped: false };
      const end = this.ending.get(threadId);
      // Before the state is told, as in `fill`.
      this.sending.set(threadId, token);
      try {
        this.set(row, {
          state: running ? row.state : 'working',
          turnBy: 'coordinator',
          error: null,
          messagesLeft,
          nextMessage: null,
        });
      } catch (err) {
        this.sending.delete(threadId);
        throw err;
      }
      this.unstoredStops.delete(threadId);
      this.ending.delete(threadId);
      try {
        // Stop on the coordinator ends the turn that asked for this.
        await this.send(row, nextMessage, () => !token.stopped && !this.held(coordinatorId));
      } catch (err) {
        this.attempt(`giving back a message to thread ${threadId}`, () =>
          this.giveBack(row, end, token.stopped),
        );
        throw err;
      }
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
    this.attempt(`marking thread ${sessionId} as done`, () => this.set(row, { state: 'done' }));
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
    const { store } = this.deps;
    const cut = rows.filter((r) => isRunning(r.state));
    if (cut.length === 0 && !rows.some((r) => r.state === 'queued')) return;
    store.setHeld(coordinatorId, true);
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
        const token = { stopped: false };
        // Before the place is told: a stop then waits for the chat to exist, or withdraws the message.
        if (nextMessage === null) this.creating.add(sessionId);
        else this.sending.set(sessionId, token);
        try {
          this.set(next, { state: 'working', turnBy: 'coordinator', nextMessage: null });
        } catch (err) {
          this.creating.delete(sessionId);
          this.sending.delete(sessionId);
          throw err;
        }
        this.inOrder(sessionId, () =>
          nextMessage === null ? this.begin(next) : this.followUp(next, nextMessage, token),
        ).catch((err: unknown) => onError(err, `starting thread ${sessionId}`));
      }
    } catch (err) {
      // No second try here: the thread is still queued, so it would never end.
      onError(err, `starting the queued threads of ${coordinatorId}`);
    }
  }

  private hasPlace(coordinatorId: string): boolean {
    const running = this.deps.store.of(coordinatorId).filter((r) => isRunning(r.state));
    return running.length < this.deps.atOnce();
  }

  /** Makes the chat of a thread that has its place and is in `creating`. */
  private async begin(row: ThreadRow): Promise<void> {
    const { sessionId, cwd, permissionMode } = row;
    const text = taskMessage(row, row.branch);
    try {
      await this.deps.chats.create({ sessionId, cwd, permissionMode, text });
    } catch (err) {
      this.creating.delete(sessionId);
      this.stopping.delete(sessionId);
      await this.notStarted(sessionId, err);
      return;
    }
    this.creating.delete(sessionId);
    if (this.stopping.has(sessionId)) await this.interrupt(sessionId);
  }

  /** Sends the message a thread waited with; it has its place and is in `sending`. */
  private async followUp(row: ThreadRow, text: string, token: { stopped: boolean }): Promise<void> {
    try {
      await this.send(row, text, () => !token.stopped);
    } catch (err) {
      // Withdrawn by a stop, which stored what there is to store.
      if (!token.stopped) await this.notStarted(row.sessionId, err);
    }
  }

  /**
   * A thread that took its place could not begin its turn: it failed, and the
   * coordinator is told. The message stays spent, or the two could go round
   * for ever.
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

  /** Runs `run` once the thread's starts and messages asked before it are settled. */
  private async inOrder<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const before = this.sends.get(sessionId);
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    this.sends.set(sessionId, mine);
    try {
      if (before) await before;
      return await run();
    } finally {
      if (this.sends.get(sessionId) === mine) this.sends.delete(sessionId);
      done();
    }
  }

  /** Sends to a thread that is in `sending`, and takes it out. */
  private async send(row: ThreadRow, text: string, wanted: () => boolean): Promise<void> {
    const { sessionId, agent } = row;
    try {
      await this.deps.chats.send(sessionId, followUpMessage(text, agent), wanted);
    } catch (err) {
      this.sending.delete(sessionId);
      this.stoppedIfIdle(sessionId);
      throw err;
    }
    this.sending.delete(sessionId);
    // Stopped just after it was taken: the interrupt then may have come before the turn.
    if (this.stopping.has(sessionId)) await this.interrupt(sessionId);
  }

  /** A message was not taken: the thread is what it was `before`, unless more happened since. */
  private giveBack(before: ThreadRow, end: End | undefined, stopped: boolean): void {
    const { store, chats } = this.deps;
    const { sessionId, state, turnBy, error, nextMessage } = before;
    const row = store.get(sessionId);
    if (!row) return;
    const messagesLeft = Math.min(THREAD_MESSAGES_MAX, row.messagesLeft + 1);
    const wentOn = isRunning(state) && !end;
    const isUntouched =
      !stopped &&
      isRunning(row.state) &&
      row.turnBy === 'coordinator' &&
      !this.ending.has(sessionId) &&
      // A turn runs after all: its end will tell.
      (wentOn || !isRunning(chats.status(sessionId)));
    if (!isUntouched) {
      store.update(sessionId, { messagesLeft });
    } else if (wentOn) {
      store.update(sessionId, { messagesLeft, turnBy, nextMessage });
    } else if (end && !end.state) {
      // Still being measured: that end sets the state after all.
      this.ending.set(sessionId, end);
      store.update(sessionId, { messagesLeft, turnBy, nextMessage });
    } else {
      this.set(row, {
        state: end?.state ?? state,
        turnBy: null,
        error,
        messagesLeft,
        nextMessage,
      });
      this.fill(row.coordinatorId);
    }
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
    await Promise.all(toInterrupt.map((id) => this.interrupt(id)));
    if (failures.length > 0) throw failures[0];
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
        const sending = this.sending.get(sessionId);
        if (sending) sending.stopped = true;
        // `begin` interrupts one whose chat is still being made.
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

  private async interrupt(sessionId: string): Promise<void> {
    const { chats, onError } = this.deps;
    try {
      await chats.interrupt(sessionId);
    } catch (err) {
      onError(err, `stopping thread ${sessionId}`);
    }
    this.stoppedIfIdle(sessionId);
  }

  /** A stopped thread's turn is over, unless its chat still runs or is about to. */
  private stoppedIfIdle(sessionId: string, status = this.deps.chats.status(sessionId)): void {
    if (!isRunning(status) && !this.isStarting(sessionId)) this.stopping.delete(sessionId);
  }

  /** Its chat is being made or a message is on its way: idle does not mean over yet. */
  private isStarting(sessionId: string): boolean {
    return this.creating.has(sessionId) || this.sending.has(sessionId);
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
