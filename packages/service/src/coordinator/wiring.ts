/**
 * Connects the coordinator's parts to the service's chats: what `Coordinator`
 * needs of them (`Chats`), what it is told of them (`TurnEvents`), and the
 * thread tools of each chat (`TgThreads`). Design:
 * docs/superpowers/specs/2026-12-30-coordinator-threads-design.md.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Bucket,
  ChatItem,
  ChatStatus,
  ChatThreadDiff,
  EventMsg,
  Params,
  Settings,
  ThreadAgent,
} from '@threadgarden/protocol';
import { replyIn } from '../chat/agent-team.js';
import { headOf } from '../chat/continuation.js';
import type { Timers } from '../chat/live-session.js';
import type { SessionHost } from '../chat/session-host.js';
import { THREADS_OFF, type TgThreads, type ThreadTool } from '../chat/thread-tools.js';
import type { TitleMessage } from '../chat/titles.js';
import { ServiceError } from '../errors.js';
import { isInside } from '../files/project-path.js';
import type { Buckets, BucketThreads } from '../history/buckets.js';
import type { CatalogThreads } from '../history/catalog.js';
import type { Db } from '../history/db.js';
import type { SDKMessage } from '../sdk/adapter.js';
import { isCodexSession } from '../sdk/providers.js';
import type { ChatHandlers } from '../server/handlers/chat.js';
import type { Vcs } from '../vcs/repo.js';
import { ThreadArchive } from './archive.js';
import { Coordinator, type Chats } from './coordinator.js';
import type { Along } from './deliveries.js';
import { ThreadStore, type ThreadRow } from './store.js';
import { TurnEvents } from './turn-events.js';
import { Worktrees } from './worktrees.js';

/** Most characters `read_thread` gives. */
const RECENT_MAX = 12_000;
const SHARED_CHAT = 'Threads are not available in a chat that Claude and Codex share.';

export type ThreadWiringDeps = {
  raw: DatabaseSync;
  /** The service's own, so that writes queue with the Git panel's. */
  vcs: Vcs;
  /** `<dataDir>/worktrees`. */
  root: string;
  host: SessionHost;
  chats: Pick<
    ChatHandlers,
    | 'send'
    | 'createThread'
    | 'threadEfforts'
    | 'conversation'
    | 'folderOf'
    | 'requireRunnable'
    | 'end'
  >;
  settings(): Pick<Settings, 'chatThreads' | 'chatThreadsAtOnce'>;
  /** Why the agent can't work although it is installed (`ChatHandlerDeps.signInProblem`). */
  signInProblem(agent: ThreadAgent): string | undefined;
  /** Claude and Codex share the chat. */
  isShared(sessionId: string): boolean;
  /** The chat is being moved, or was moved, to another machine. */
  isElsewhere(sessionId: string): boolean;
  /** What the lists show of a turn's end. */
  db: Pick<Db, 'raiseSortAt' | 'setTurnEnded'>;
  autoResume: {
    /** A usage limit cut the chat off, and it will be continued by itself. */
    continues(sessionId: string): boolean;
    off(sessionId: string): void;
  };
  projectOf(cwd: string): string;
  bucketOf(sessionId: string): Bucket;
  existing: Chats['existing'];
  buckets: Pick<Buckets, 'archiveThread'>;
  hasOpenFiles(sessionId: string): boolean;
  hasSchedule(sessionId: string): boolean;
  /** The folders of running project processes. */
  processFolders(): string[];
  /** See `ThreadArchiveDeps`. */
  externalFolders(): Promise<string[] | null>;
  timers: Pick<Timers, 'setTimeout' | 'clearTimeout'>;
  changed(sessionIds: string[]): void;
  onError(e: unknown, ctx: string): void;
  now(): number;
};

const NOT_YET = "This isn't available for a chat with threads yet.";
const FOLDER_REMOVED = "This thread's folder was removed.";

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The last messages that fit, oldest first; one too long by itself is cut. */
export const recentText = (messages: readonly TitleMessage[]): string => {
  const parts: string[] = [];
  let left = RECENT_MAX;
  for (const m of [...messages].reverse()) {
    const text = `${m.role === 'user' ? 'Message to the thread' : 'Thread'}:\n${m.text}`;
    if (text.length > left) {
      if (parts.length === 0) parts.push(`${headOf(text, RECENT_MAX - 10)}… (cut)`);
      break;
    }
    parts.unshift(text);
    left -= text.length + 2;
  }
  return parts.join('\n\n') || 'No messages yet.';
};

/** The turn's reply, or the error that ended it without one. */
const lastWords = (items: readonly ChatItem[]): string => {
  const reply = replyIn(items);
  if (reply) return reply;
  const last = items.at(-1);
  return last?.kind === 'system' && last.level === 'error' ? last.text : '';
};

export class ThreadWiring {
  readonly store: ThreadStore;
  readonly coordinator: Coordinator;
  private readonly trees: Worktrees;
  private readonly events: TurnEvents;
  private readonly archive: ThreadArchive;
  /** Threads begun in Auto whose first turn runs: they may still turn out to have none. */
  private readonly askedForAuto = new Set<string>();
  /** Chats whose process was started with the thread tools, as far as it is Claude's. */
  private readonly equipped = new Set<string>();
  /** The owner's message on its way to each chat; a Stop that comes first ends it. */
  private readonly writing = new Map<string, symbol>();
  private closed = false;
  private realRoot: string | undefined;

  constructor(private readonly deps: ThreadWiringDeps) {
    const { raw, vcs, root, autoResume, projectOf, changed, now } = deps;
    const onError = (e: unknown, ctx: string): void => {
      // A git run that outlives the service finds the database and the log closed.
      if (this.closed) return;
      // Stop, or the owner's own message, came first: the reports go out later.
      if (e instanceof ServiceError && e.code === 'WITHDRAWN') return;
      deps.onError(e, ctx);
    };
    this.store = new ThreadStore(raw);
    this.trees = new Worktrees({ vcs, root, onError });
    this.coordinator = new Coordinator({
      store: this.store,
      trees: this.trees,
      chats: this.chats(),
      atOnce: () => deps.settings().chatThreadsAtOnce,
      projectOf,
      isArchived: (id) => deps.bucketOf(id) === 'archived',
      changed: (ids) => {
        if (!this.closed) changed(ids);
      },
      onError,
      now,
    });
    this.archive = new ThreadArchive({
      store: this.store,
      trees: this.trees,
      isArchived: ({ sessionId, coordinatorId }) =>
        deps.bucketOf(sessionId) === 'archived' ||
        (this.folderOf(sessionId) === undefined && deps.bucketOf(coordinatorId) === 'archived'),
      externalFolders: () => deps.externalFolders(),
      inUse: (dir, external) =>
        [
          ...deps.host.list().flatMap((c) => (c.live ? [c.cwd] : [])),
          ...deps.processFolders(),
          ...external,
        ].some((cwd) => isInside(dir, cwd)),
      changed: (ids) => {
        if (!this.closed) changed(ids);
      },
      onError,
      timers: deps.timers,
    });
    this.events = new TurnEvents({
      statusChanged: (id, status) => this.coordinator.statusChanged(id, status),
      turnEnded: (id, ok) => this.coordinator.turnEnded(id, ok),
      continues: (id) => autoResume.continues(id),
      onError,
    });
  }

  // ── what the chats tell ──────────────────────────────────────────────────

  statusChanged(sessionId: string, status: ChatStatus): void {
    // The next process may start in another mode the owner chose.
    if (status === 'failed' || status === 'paused' || status === 'history')
      this.askedForAuto.delete(sessionId);
    this.events.statusChanged(sessionId, status);
  }

  /**
   * A turn ended and the chat is its owner's: the lists show it unread, except a
   * thread, whose turns are its coordinator's to look at while there is one.
   */
  noteYourTurn(sessionId: string, at: number): void {
    const { db } = this.deps;
    if (this.hasCoordinator(sessionId)) db.raiseSortAt(sessionId, at);
    else db.setTurnEnded(sessionId, at);
  }

  /** `chatFinished` is told as a notification: a thread reports to its coordinator, not the owner. */
  isQuiet(e: EventMsg): boolean {
    if (e.event !== 'chatFinished') return false;
    return this.hasCoordinator((e.data as { sessionId: string }).sessionId);
  }

  /** The chat is a thread whose coordinator was not deleted. */
  private hasCoordinator(sessionId: string): boolean {
    const id = this.reading(`the coordinator of ${sessionId}`, () =>
      this.coordinator.coordinatorOf(sessionId),
    );
    return id !== undefined && this.folderOf(id) !== undefined;
  }

  /** The turn is over and the chat is its owner's, or the turn was stopped. */
  turnEnded(sessionId: string, ok: boolean): void {
    this.events.turnEnded(sessionId, ok);
  }

  /** Auto-resume may have changed its mind: a send, a usage reading, or only time. */
  resumesChanged(): void {
    this.events.limitsChanged();
  }

  /** Auto-resume's message is with the chat. */
  autoResumed(sessionId: string): void {
    this.coordinator.autoResumed(sessionId);
  }

  /** Someone picks the chat's mode: from here on it is not this one's to correct. */
  modeChosen(sessionId: string): void {
    this.askedForAuto.delete(sessionId);
  }

  forget(sessionId: string): void {
    this.events.forget(sessionId);
    this.askedForAuto.delete(sessionId);
    this.writing.delete(sessionId);
    this.equipped.delete(sessionId);
    this.safely(`forgetting ${sessionId}`, () => this.coordinator.forget(sessionId));
  }

  /**
   * Called for every message of every chat, so cheap. Claude Code's `init` may
   * still name Auto where there is none: a `status` corrects it a moment later.
   */
  noteMessage(sessionId: string, m: SDKMessage): void {
    if (!this.askedForAuto.has(sessionId)) return;
    if (m.type === 'result') this.askedForAuto.delete(sessionId);
    if (m.type !== 'system' || (m.subtype !== 'init' && m.subtype !== 'status')) return;
    if (m.permissionMode !== 'default') return;
    this.askedForAuto.delete(sessionId);
    // No Auto with this account or model. Asking before every edit, it could do nothing alone.
    this.deps.host
      .get(sessionId)
      ?.setPermissionMode('acceptEdits')
      .catch((err: unknown) => this.deps.onError(err, `permission mode of thread ${sessionId}`));
  }

  /** A message the service sent came back: the agent never read it. */
  returned(sessionId: string): void {
    this.safely(`a message returned by ${sessionId}`, () => {
      const thread = this.store.get(sessionId);
      if (!thread) this.coordinator.returned(sessionId);
      else if (thread.state !== 'stopped')
        throw new Error('The thread ended before it read a message of its coordinator.');
    });
  }

  // ── what the owner does (none of it may fail for a failure of the threads) ─

  /**
   * Just before the owner's message is handed over; gives what to call once the
   * chat took it. Until then nothing changes, so a refused one needs no undoing.
   */
  ownerWrites(sessionId: string): () => void {
    const message = Symbol();
    this.writing.set(sessionId, message);
    this.events.ownerWrites(sessionId);
    return () => {
      // A Stop, or another message, came meanwhile and has the last word.
      if (this.writing.get(sessionId) !== message) return;
      this.writing.delete(sessionId);
      this.safely(`the owner's message in ${sessionId}`, () =>
        this.coordinator.ownerWrote(sessionId),
      );
    };
  }

  /** What goes along with the owner's message; without an answer the message goes alone. */
  along(sessionId: string): Along | undefined {
    const ctx = `the reports along with a message to ${sessionId}`;
    const along = this.reading(ctx, () => this.coordinator.along(sessionId));
    return (
      along && {
        text: along.text,
        taken: () => this.safely(ctx, () => along.taken()),
        unread: () => this.safely(ctx, () => along.unread()),
      }
    );
  }

  ownerStopped(sessionId: string): void {
    this.noteEnding(sessionId);
    this.writing.delete(sessionId);
    this.events.flush(sessionId);
    this.safely(`the owner's stop in ${sessionId}`, () => this.coordinator.ownerStopped(sessionId));
  }

  /** Stops one thread; rejects when that could not be stored, but interrupts it all the same. */
  async stop(threadId: string): Promise<void> {
    this.requireThread(threadId);
    this.writing.delete(threadId);
    this.events.flush(threadId);
    await this.coordinator.stop(threadId, 'owner');
  }

  /** Stops a coordinator's threads, queued ones and a plan being started too. Rejects as `stop`. */
  async stopAll(coordinatorId: string): Promise<void> {
    for (const { sessionId } of this.store.of(coordinatorId)) {
      this.writing.delete(sessionId);
      this.events.flush(sessionId);
    }
    await this.coordinator.stopAll(coordinatorId);
  }

  reviewed(threadId: string): void {
    this.requireThread(threadId);
    this.coordinator.reviewed(threadId);
  }

  /** What a thread changed since its start; with `file`, that one's diff too. */
  async diff(threadId: string, file?: string): Promise<ChatThreadDiff> {
    const { dir, base } = this.requireThread(threadId);
    if (dir === '') throw new ServiceError('NOT_FOUND', 'This thread has no folder.');
    if (this.isFolderGone(threadId, dir)) throw new ServiceError('NOT_FOUND', FOLDER_REMOVED);
    const files = await this.trees.files(dir, base);
    if (file === undefined) return { files };
    if (!files.some((f) => f.path === file)) {
      throw new ServiceError('NOT_FOUND', 'This file has no changes in this thread.');
    }
    return { files, diff: await this.trees.diff(dir, base, file) };
  }

  /** Stop all work, before the chats end. The coordinators first, so no queued thread starts. */
  stopAllWork(): void {
    this.safely('stopping all threads', () => this.stopThreads());
  }

  private stopThreads(): void {
    const rows = this.store.all();
    const running = rows.filter((r) => r.state === 'working' || r.state === 'needsYou');
    const ids = new Set([
      ...rows.map((r) => r.coordinatorId),
      ...this.deps.host.list().map((c) => c.sessionId),
      ...running.map((r) => r.sessionId),
    ]);
    for (const id of ids) this.ownerStopped(id);
  }

  // ── what a chat with threads may not do, and where its threads belong ─────

  /** Throws for a coordinator, also one starting its first threads, and for a thread. */
  refuse(sessionId: string): void {
    const { coordinator } = this;
    const isOne = this.reading(
      `whether ${sessionId} has threads`,
      () =>
        coordinator.isStartingPlan(sessionId) ||
        coordinator.isCoordinator(sessionId) ||
        coordinator.coordinatorOf(sessionId) !== undefined,
    );
    if (isOne) throw new ServiceError('NOT_SUPPORTED', NOT_YET);
  }

  isThread(sessionId: string): boolean {
    const id = this.reading(`whether ${sessionId} is a thread`, () =>
      this.coordinator.coordinatorOf(sessionId),
    );
    return id !== undefined;
  }

  /**
   * Rejects when nothing can run in the chat because its thread's folder was
   * removed; waits for a removal under way. `cwd` also finds the thread of
   * another chat in that folder (a fork).
   */
  async requireFolderOf(sessionId: string | undefined, cwd?: string): Promise<void> {
    const row = this.threadOf(sessionId, cwd);
    if (!row || row.dir === '') return;
    await this.archive.settled(row.sessionId);
    if (this.isFolderGone(row.sessionId, row.dir)) {
      throw new ServiceError('NOT_SUPPORTED', `${FOLDER_REMOVED} You can still read it.`);
    }
  }

  /** The stored project of a thread, or of another chat in a thread's folder. */
  projectOf(
    sessionId: string | undefined,
    cwd: string | undefined,
  ): { projectId: string; repo: string } | undefined {
    const row = this.threadOf(sessionId, cwd);
    return row && { projectId: row.projectId, repo: row.repo };
  }

  /** `cwd` is where threads work: no place to offer for anything else. */
  isThreadFolder(cwd: string): boolean {
    const { root } = this.deps;
    // The threads' folders are stored by their real path.
    if (this.realRoot === undefined && existsSync(root)) this.realRoot = realpathSync(root);
    return isInside(root, cwd) || (this.realRoot !== undefined && isInside(this.realRoot, cwd));
  }

  /** How many threads start by themselves once a place is free. */
  queuedCount(): number {
    return this.reading('counting queued threads', () => this.coordinator.queuedCount()) ?? 0;
  }

  /** What `Buckets` asks: a coordinator goes to the archive with its threads. */
  readonly buckets: BucketThreads = {
    rows: () => this.reading('listing threads', () => this.store.all()) ?? [],
    stoppedWithoutChat: (sessionId) => {
      const row = this.store.get(sessionId);
      return !!row && this.coordinator.stoppedWithoutChat(row);
    },
    isActive: (sessionId) => {
      const { coordinator, store } = this;
      const row = this.reading(`reading thread ${sessionId}`, () => store.get(sessionId));
      if (!row) return coordinator.isStartingPlan(sessionId);
      const status = this.status(sessionId);
      return (
        coordinator.isActive(row) ||
        status === 'working' ||
        status === 'needsYou' ||
        status === 'unknown' ||
        // The owner's own `!` command.
        this.deps.host.get(sessionId)?.runningCommand === true
      );
    },
    end: (sessionIds) => {
      for (const id of sessionIds) {
        this.noteEnding(id);
        this.deps.chats
          .end(id)
          .catch((err: unknown) => this.deps.onError(err, `ending archived thread ${id}`));
      }
    },
  };

  /** What the chat lists ask; without an answer they list threads as ordinary chats. */
  readonly lists: CatalogThreads = {
    any: () => this.reading('looking for threads', () => this.store.any()) ?? false,
    known: (ids) => this.reading('listing threads', () => this.coordinator.known(ids)) ?? [],
  };

  /**
   * A `sessions.changed` that names a thread names its coordinator too, whose
   * row shows the thread; any other event stays as it is.
   */
  withCoordinators(e: EventMsg): EventMsg {
    if (this.closed || e.event !== 'sessions.changed' || !this.lists.any()) return e;
    const { sessionIds } = e.data as { sessionIds: string[] };
    const named = new Set(sessionIds);
    const rows = this.reading('the coordinators of changed threads', () =>
      this.store.about(sessionIds),
    );
    const all = new Set(sessionIds);
    for (const r of rows ?? []) if (named.has(r.sessionId)) all.add(r.coordinatorId);
    return all.size === named.size ? e : { ...e, data: { sessionIds: [...all] } };
  }

  /** Chats were archived: the folders of threads that hold nothing unsaved go. */
  archived(sessionIds: readonly string[]): void {
    this.safely('removing the folders of archived threads', () => {
      // One paused just now may still have its process.
      for (const id of sessionIds) this.noteEnding(id);
      this.archive.archived(sessionIds);
    });
  }

  /** Wait for archived folders and temporary Git indexes to be cleaned up on shutdown. */
  async foldersSettled(): Promise<void> {
    await Promise.all([this.archive.allSettled(), this.trees.snapshotsSettled()]);
  }

  /** The thread with this id, else the one whose folder contains `cwd`, preferring a present one. */
  private threadOf(sessionId: string | undefined, cwd: string | undefined): ThreadRow | undefined {
    return this.reading(`the thread of ${sessionId ?? cwd}`, () => {
      const own = sessionId === undefined ? undefined : this.store.get(sessionId);
      if (own || cwd === undefined || !this.isThreadFolder(cwd)) return own;
      const there = this.store.all().filter((r) => r.dir !== '' && isInside(r.dir, cwd));
      return there.find((r) => r.worktree === 'present') ?? there.at(-1);
    });
  }

  private isFolderGone(threadId: string, dir: string): boolean {
    const row = this.reading(`reading thread ${threadId}`, () => this.store.get(threadId));
    return row?.worktree === 'removed' || !existsSync(dir);
  }

  private requireThread(sessionId: string): ThreadRow {
    const row = this.store.get(sessionId);
    if (!row) throw new ServiceError('NOT_FOUND', 'This chat is not a thread.');
    return row;
  }

  /** The thread's process may end now: its folder waits for that before it is removed. */
  private noteEnding(sessionId: string): void {
    const s = this.deps.host.get(sessionId);
    if (s && this.isThread(sessionId)) this.archive.ends(sessionId, s.whenExited());
  }

  // ── the service ──────────────────────────────────────────────────────────

  /** What ran is cut off: at start by the last stop, else because the chats end now. */
  cutOff(): void {
    this.safely('recovering threads', () => this.coordinator.recover());
  }

  /** Nothing the chats still tell counts any more: the database closes. */
  close(): void {
    this.cutOff();
    this.events.close();
    this.closed = true;
  }

  /** The chat's thread tools; none for a thread, which can't start threads of its own. */
  toolsFor(sessionId: string): TgThreads | undefined {
    try {
      if (this.coordinator.coordinatorOf(sessionId) !== undefined) return undefined;
    } catch (err) {
      this.deps.onError(err, `the thread tools of ${sessionId}`);
      return undefined;
    }
    const { coordinator } = this;
    const offered = () =>
      this.refusal(sessionId, 'propose_threads') === undefined || this.hasThreads(sessionId);
    if (offered()) this.equipped.add(sessionId);
    else this.equipped.delete(sessionId);
    return {
      offered,
      refusal: (tool = 'propose_threads') => this.refusal(sessionId, tool),
      levels: () => this.effortLevels(sessionId),
      propose: async (items) => {
        const [origin, claude, codex] = await Promise.all([
          this.trees.origin(this.requireFolder(sessionId)),
          this.unavailable('claude'),
          this.unavailable('codex'),
        ]);
        const effortLevels = await this.levelsFor(sessionId, claude, codex);
        return {
          threads: items,
          permissionMode: 'auto',
          effortLevels,
          uncommitted: origin.dirty,
          copies: origin.copies,
          unavailable: { ...(claude && { claude }), ...(codex && { codex }) },
        };
      },
      start: (plan, approvedCopies) => coordinator.start(sessionId, plan, approvedCopies),
      list: () => coordinator.list(sessionId),
      read: (id) => coordinator.read(sessionId, id),
      message: (id, text) => coordinator.message(sessionId, id, text),
      commit: (id, message) => coordinator.commit(sessionId, id, message),
      stop: (id) => coordinator.stop(id, 'coordinator'),
      archive: (id, signal) => this.archiveThread(sessionId, id, signal),
    };
  }

  /** Unlike an owner archive, a coordinator must leave unfinished work and open files alone. */
  private async archiveThread(
    coordinatorId: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const check = () => {
      if (signal?.aborted || this.closed)
        throw new ServiceError('WITHDRAWN', 'The archive request was cancelled.');
      if (this.coordinator.coordinatorOf(id) !== coordinatorId)
        throw new ServiceError('NOT_FOUND', 'You have no thread with this id.');
      this.events.flush(id);
      const row = this.requireThread(id);
      const session = this.deps.host.get(id);
      if (
        this.buckets.isActive(id) ||
        row.nextMessage !== null ||
        row.turnBy !== null ||
        this.writing.has(id) ||
        this.deps.hasSchedule(id) ||
        session?.appending ||
        session?.hasLoop ||
        session?.runningTasks ||
        session?.queued().length ||
        session?.pendingRequests().length
      )
        throw new ServiceError(
          'THREADS_RUNNING',
          'This thread still has work or a request pending.',
        );
      const placeholder = this.coordinator.stoppedWithoutChat(row);
      if (!placeholder && this.status(id) !== 'idle')
        throw new ServiceError('NOT_FOUND', 'This thread has no chat here to archive.');
      if (this.deps.hasOpenFiles(id))
        throw new ServiceError(
          'NOT_SUPPORTED',
          'The owner has files open in this thread. Leave it active.',
        );
      return { row, placeholder };
    };
    const { row, placeholder } = check();
    if (this.deps.bucketOf(id) === 'archived') return;
    if (row.worktree === 'present' && !(placeholder && !existsSync(row.dir)))
      await this.trees.requireArchivable(row);
    // Nothing waits between the last check and Buckets ending the idle chat.
    const { row: current, placeholder: stillEmpty } = check();
    // The background check can discover the very same merge in the meantime.
    const finished = row.state === 'ready' && current.state === 'done';
    if (
      (!finished && current.state !== row.state) ||
      current.worktree !== row.worktree ||
      placeholder !== stillEmpty
    )
      throw new ServiceError('WITHDRAWN', 'The thread changed. Check its state and try again.');
    const { skipped } = this.deps.buckets.archiveThread(coordinatorId, id);
    if (skipped.length)
      throw new ServiceError(
        'NOT_SUPPORTED',
        skipped[0]!.reason === 'KEEP'
          ? 'This thread is pinned, on hold or awaiting the owner. Leave it active.'
          : 'This thread is unavailable or still in use. It was not archived.',
      );
  }

  /** What the threads' tables say; a failure to read them never fails an ordinary chat. */
  private reading<T>(ctx: string, read: () => T): T | undefined {
    try {
      return read();
    } catch (err) {
      this.deps.onError(err, ctx);
      return undefined;
    }
  }

  private safely(ctx: string, run: () => void): void {
    try {
      run();
    } catch (err) {
      this.deps.onError(err, ctx);
    }
  }

  private requireCoordinator(sessionId: string) {
    const chat = this.deps.host.get(sessionId);
    if (!chat?.live)
      throw new ServiceError('NOT_LIVE', 'Open a live chat to change automatic threads.');
    const why = this.refusal(sessionId, 'propose_threads');
    if (
      why ||
      this.isThread(sessionId) ||
      !chat.header.threadStart ||
      chat.header.threadStart.mode === 'off'
    )
      throw new ServiceError(
        'INVALID_PARAMS',
        why ?? 'Automatic threads are unavailable in this chat.',
      );
    return chat;
  }

  /** Show the coordinator the same choices as the pre-approval dialog and the plan card. */
  async effortLevels(sessionId: string) {
    this.requireCoordinator(sessionId);
    const [claude, codex] = await Promise.all([
      this.unavailable('claude'),
      this.unavailable('codex'),
    ]);
    return this.levelsFor(sessionId, claude, codex);
  }

  private async levelsFor(sessionId: string, noClaude?: string, noCodex?: string) {
    const [claude, codex] = await Promise.all([
      noClaude ? [] : this.deps.chats.threadEfforts(sessionId, 'claude'),
      noCodex ? [] : this.deps.chats.threadEfforts(sessionId, 'codex'),
    ]);
    return { claude, codex };
  }

  /** Per-process opt-in. The actual plan rechecks the levels against the current catalogs. */
  setAutoStart({
    sessionId,
    revision,
    enabled,
    efforts,
  }: Params<'chatThreads.setAutoStart'>): void {
    const chat = this.requireCoordinator(sessionId);
    // A delayed confirmation on another device cannot restore a revoked grant
    // or give a replacement process permission under the same chat id.
    if (chat.header.threadStart?.revision !== revision)
      throw new ServiceError(
        'INVALID_PARAMS',
        'Thread permissions changed. Check this chat again.',
      );
    chat.setThreadStartMode(enabled ? 'auto' : 'ask', efforts);
  }

  turnedOff(): void {
    const { host } = this.deps;
    for (const { sessionId, live } of host.list()) {
      const chat = live && host.get(sessionId);
      if (chat && chat.header.threadStart) chat.setThreadStartMode('off');
    }
  }

  /** The setting was turned on: Claude chats that run without the tools get them, between turns. */
  turnedOn(): void {
    const { host } = this.deps;
    for (const { sessionId, live } of host.list()) {
      if (!live) continue;
      if (this.isThread(sessionId) || this.refusal(sessionId, 'propose_threads')) continue;
      if (isCodexSession(sessionId) || this.equipped.has(sessionId)) {
        const chat = host.get(sessionId);
        if (chat?.header.threadStart?.mode === 'off') chat.setThreadStartMode('ask');
        continue;
      }
      this.safely(`giving ${sessionId} the thread tools`, () => {
        host.restartWhenIdle(sessionId);
      });
    }
  }

  private hasThreads(sessionId: string): boolean {
    const { coordinator } = this;
    return (
      this.reading(
        `whether ${sessionId} has threads`,
        () => coordinator.isStartingPlan(sessionId) || coordinator.isCoordinator(sessionId),
      ) ?? false
    );
  }

  private refusal(sessionId: string, tool: ThreadTool): string | undefined {
    try {
      // What the owner approved goes on after the setting is turned off.
      if (tool !== 'propose_threads' && this.hasThreads(sessionId)) return undefined;
      if (!this.deps.settings().chatThreads) return THREADS_OFF;
      return this.deps.isShared(sessionId) ? SHARED_CHAT : undefined;
    } catch (err) {
      this.deps.onError(err, 'asking whether threads are on');
      return THREADS_OFF;
    }
  }

  /** Why a thread can't run on `agent` here, as a sentence. */
  private async unavailable(agent: ThreadAgent): Promise<string | undefined> {
    try {
      await this.deps.chats.requireRunnable(agent === 'codex' ? 'codex:default' : undefined);
    } catch (err) {
      const why = messageOf(err).trim();
      return /[.!?]$/.test(why) ? why : `${why}.`;
    }
    return this.deps.signInProblem(agent);
  }

  private folderOf(sessionId: string): string | undefined {
    return this.deps.chats.folderOf(sessionId) ?? undefined;
  }

  private requireFolder(sessionId: string): string {
    const cwd = this.folderOf(sessionId);
    if (cwd === undefined) throw new ServiceError('NOT_FOUND', "The chat's folder is not known.");
    return cwd;
  }

  /**
   * A chat no process runs (reclaimed after idling, or not started since a
   * restart) counts as idle: a message resumes it.
   */
  private status(sessionId: string): ChatStatus | undefined {
    const { host, chats, isElsewhere, autoResume } = this.deps;
    if (isElsewhere(sessionId)) return 'history';
    if (autoResume.continues(sessionId)) return 'working';
    const s = host.get(sessionId);
    if (s?.live) return s.status;
    return chats.folderOf(sessionId) === undefined ? undefined : 'idle';
  }

  private chats(): Chats {
    const { host, chats, autoResume } = this.deps;
    return {
      create: async (p) => {
        const { sessionId, permissionMode } = p;
        const agent = isCodexSession(sessionId) ? 'codex' : 'claude';
        const why = await this.unavailable(agent);
        if (why) throw new Error(why);
        const title = this.store.get(sessionId)?.title ?? '';
        if (permissionMode === 'auto') this.askedForAuto.add(sessionId);
        try {
          await chats.createThread({ ...p, title });
        } catch (err) {
          this.askedForAuto.delete(sessionId);
          throw err;
        }
      },
      send: async (sessionId, text, wanted) => {
        // Reports go between turns only: one sent into a running turn would come back with a Stop.
        const isReport = this.store.get(sessionId) === undefined;
        try {
          await chats.send({
            sessionId,
            text,
            automatic: true,
            quiet: true,
            wanted: () => {
              this.events.flush(sessionId);
              return !(isReport && this.status(sessionId) !== 'idle') && wanted();
            },
          });
        } catch (err) {
          // Its chat may have been resumed for it: that idle is no reason to try again.
          this.events.flush(sessionId);
          throw err;
        }
      },
      interrupt: async (sessionId) => {
        autoResume.off(sessionId);
        const s = host.get(sessionId);
        if (s?.live) await s.interrupt();
      },
      status: (sessionId) => this.status(sessionId),
      existing: this.deps.existing,
      lastReply: (sessionId) => {
        const s = host.get(sessionId);
        return s ? lastWords(s.snapshot(100).items) : '';
      },
      recent: async (sessionId) =>
        recentText(this.status(sessionId) === undefined ? [] : await chats.conversation(sessionId)),
      cwd: (sessionId) => this.folderOf(sessionId),
      newId: (agent) => (agent === 'codex' ? `codex-${randomUUID()}` : randomUUID()),
    };
  }
}
