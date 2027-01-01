import type { EventMsg } from '@threadgarden/protocol';
import type {
  AgentAdapter,
  HistoryOptions,
  SDKSessionInfo,
  SessionMessage,
} from '../sdk/adapter.js';
import { chunkText, SORT_AT_AHEAD_MS, type Db, type TranscriptMark } from './db.js';
import {
  defaultGitCommonDir,
  displayNames,
  projectIdFor,
  projectPathFor,
  type GitCommonDir,
} from './projects.js';
import { MAIN_STATS_VERSION, STATS_VERSION, StatsCollector, type SessionStats } from './stats.js';
import { isCodexSession } from '../sdk/providers.js';

/**
 * Cap on indexed text per session, in characters (~2 MB of mostly-ASCII text).
 * When a transcript has more, the most RECENT text (the tail) is kept and the
 * oldest is dropped: recent context is what people search for. The whole
 * transcript is still walked (in slices, with event-loop yields) but only the
 * tail is held and indexed, which bounds index size. The chat view is
 * unaffected: it reads messages from the SDK, not from the index.
 */
export const MAX_TEXT_CHARS = 2 * 1024 * 1024;

const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * The name Codex's clients give a thread from its first message until its
 * generated title comes (`fallback_thread_title` in Codex's
 * `tui/src/app/thread_title.rs`): the message's text with whitespace
 * collapsed, cut past 60 characters to its first 59 (trailing space trimmed)
 * plus `…`. Codex reads the message as Markdown first; the text without
 * common marks is the other reading tried here.
 */
export const codexInterimNames = (firstPrompt: string): string[] => {
  const cut = (text: string): string => {
    const chars = [...flat(text)];
    return chars.length > 60 ? `${chars.slice(0, 59).join('').trimEnd()}…` : chars.join('');
  };
  const excerpt = [...firstPrompt.trim()].slice(0, 2_000).join('');
  const plain = excerpt.replace(/^\s{0,3}(#{1,6}|[-*+>]|\d+[.)])\s+/gm, '').replace(/[*_`]/g, '');
  return [...new Set([cut(excerpt), cut(plain)])].filter(Boolean);
};

/**
 * A native name that is no one's choice: Threadgarden's own title, or, for a
 * Codex thread, the interim name its clients make of the first message
 * (`codexInterimNames`). Codex's app-server never names a thread by itself.
 * A Codex-generated title can't be told from a `/rename` (the thread has no
 * mark for it), and neither can a rename to exactly that interim name: both
 * other names, the opening words of the first message included, count as the
 * user's newer name.
 */
export const isAutomaticNativeName = (
  sessionId: string,
  name: string,
  row: { firstPrompt: string | null; autoTitle?: string | null; generatedTitle?: string | null },
): boolean => {
  const shown = flat(name);
  if (!shown) return true;
  if (shown === flat(row.autoTitle ?? '') || shown === flat(row.generatedTitle ?? '')) return true;
  return (
    isCodexSession(sessionId) &&
    row.firstPrompt !== null &&
    codexInterimNames(row.firstPrompt).includes(shown)
  );
};

const BATCH = 20;
/** Messages extracted between event-loop yields. */
const SLICE = 100;
const DELETE_BATCH = 8;
/** Replies written between event-loop yields: a chat with many subagents has tens of thousands. */
const REPLY_BATCH = 1_000;
/** Sessions per turn of the statistics backfill (v1.3), between which refreshes may run. */
export const BACKFILL_BATCH = 4;
/** At most one `sessions.changed` per this many ms for the chats the backfill moved up. */
export const BACKFILL_CHANGES_MS = 1_000;
/** How old a chat's last reply must be to count as its turn's end on re-read (`Indexer.settled`). */
export const REPLY_SETTLE_MS = 60_000;

/**
 * How long until a subagent transcript that grew since it was read is read
 * again, and until a chat running elsewhere is looked at: a transcript is
 * read whole each time, and a running one grows with every message.
 */
export const SUBAGENT_REREAD_MS = 60_000;
/** The mark of the main conversation among a chat's transcripts (`Db.transcriptMarks`). */
const MAIN = '';

type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};
const UNKNOWN_PROJECT = '(unknown)';

const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const textOf = (m: SessionMessage): string => {
  if (m.type !== 'user' && m.type !== 'assistant') return '';
  const msg = m.message as { content?: unknown } | null | undefined;
  const content = msg?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content as unknown[]) {
    const block = b as { type?: unknown; text?: unknown } | null;
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
};

/** User text and assistant text blocks only; tool use/results and thinking are skipped. */
export const extractText = (messages: SessionMessage[]): string =>
  messages.map(textOf).filter(Boolean).join('\n');

export type IndexerOptions = {
  /** Observes an existing SDK history read; never triggers an additional read. */
  onHistoryRead?: (sessionId: string, messages: readonly SessionMessage[]) => void;
  platform?: NodeJS.Platform;
  gitCommonDir?: GitCommonDir;
  /**
   * The project of a thread, or of another chat in a thread's folder, with a
   * folder of the project's repository. The chat's own folder doesn't tell it
   * once it is removed. Undefined for any other chat.
   */
  threadProject?: (
    sessionId: string,
    cwd: string | undefined,
  ) => { projectId: string; repo: string } | undefined;
  maxTextChars?: number;
  /** Called when one session fails to sync; the sync carries on with the rest. */
  onError?: (
    error: unknown,
    context: { sessionId: string; step: 'refresh' | 'sync' | 'stats' },
  ) => void;
  /**
   * Sessions not to re-index right now (a Threadgarden chat mid-turn: its transcript
   * grows with every streamed message). Their refreshes wait for
   * `resumeDeferred()`; the chat view never depends on the index.
   */
  deferWhile?: (sessionId: string) => boolean;
  /** Where a session's history is read (a chat moved here: Threadgarden's store); default local. */
  historyOf?: (sessionId: string) => HistoryOptions;
  /**
   * The chats whose history is in the store: moved here, or an away copy
   * that lived here in the store. The SDK's listing of local transcripts
   * does not have them; a local copy of one is stale. They are never removed
   * as vanished.
   */
  storeBacked?: () => string[];
  /** The clock that throttles the backfill's change events (tests); default `Date.now`. */
  now?: () => number;
  /**
   * A turn of the chat runs right now (Threadgarden's own, or one the poller
   * sees working): its last reply is streamed output, not a handoff, so it
   * does not raise the chat's `sortAt` (`Db.replaceStats`). Default: none.
   */
  running?: (sessionId: string) => boolean;
  /**
   * The state of each of a chat's subagent transcripts (any string that
   * changes when it does), by agent id, so unchanged ones are not read again.
   * One it does not know is read every time. Default: none known.
   */
  subagentRevisions?: (sessionId: string) => Promise<ReadonlyMap<string, string>>;
  /** For the settle re-check (`REPLY_SETTLE_MS`; tests); default real, unref'd timers. */
  timers?: Timers;
};

/** Thrown inside a sync that `stop()` ended; never reported. */
class Stopped extends Error {}

export class Indexer {
  private readonly platform: NodeJS.Platform;
  private readonly gitCommonDir: GitCommonDir;
  private readonly threadProject: NonNullable<IndexerOptions['threadProject']>;
  private readonly maxText: number;
  private readonly onHistoryRead: NonNullable<IndexerOptions['onHistoryRead']>;
  private readonly onError: NonNullable<IndexerOptions['onError']>;
  private readonly deferWhile: (sessionId: string) => boolean;
  private readonly historyOf: (sessionId: string) => HistoryOptions;
  private readonly storeBacked: () => string[];
  /** Sessions whose refresh waits until `deferWhile` lets go of them. */
  private readonly deferred = new Set<string>();
  private running: Promise<void> = Promise.resolve();
  private stopped = false;
  /** The background gathering of statistics in progress (v1.3), if any. */
  private backfilling: Promise<void> | null = null;
  /** Set when an index or a full sync left statistics for the background to complete. */
  private backfillDue = false;
  /**
   * Chats indexed again (a turn ended) whose other transcripts may have
   * changed too. With the main conversation's first message when it is
   * another one than at the last full read: what a compaction cut off is read then.
   */
  private readonly due = new Map<string, string | undefined>();
  /** The same, to be looked at once `SUBAGENT_REREAD_MS` passed (`lookLater`). */
  private readonly later = new Map<string, string | undefined>();
  private laterTimer: unknown;
  /** Sessions whose statistics could not be read; skipped by the backfill from then on. */
  private readonly statsFailed = new Set<string>();
  /** Chats the backfill moved up the sidebar, not announced yet (`flushMoved`). */
  private readonly moved = new Set<string>();
  private movedAt = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly turnRuns: (sessionId: string) => boolean;
  private readonly timers: Timers;
  private readonly subagentRevisions: NonNullable<IndexerOptions['subagentRevisions']>;
  /** Chats whose last reply is looked at again once settled (`settled`). */
  private readonly settleTimers = new Map<string, unknown>();

  constructor(
    private readonly adapter: AgentAdapter,
    private readonly db: Db,
    private readonly emit: (e: EventMsg) => void,
    options: IndexerOptions = {},
  ) {
    this.platform = options.platform ?? process.platform;
    this.gitCommonDir = options.gitCommonDir ?? defaultGitCommonDir;
    this.threadProject = options.threadProject ?? (() => undefined);
    this.maxText = options.maxTextChars ?? MAX_TEXT_CHARS;
    this.onHistoryRead = options.onHistoryRead ?? (() => {});
    this.onError = options.onError ?? (() => {});
    this.deferWhile = options.deferWhile ?? (() => false);
    this.historyOf = options.historyOf ?? ((): HistoryOptions => ({}));
    this.storeBacked = options.storeBacked ?? (() => []);
    this.now = options.now ?? Date.now;
    this.turnRuns = options.running ?? (() => false);
    this.timers = options.timers ?? realTimers;
    this.subagentRevisions = options.subagentRevisions ?? (async () => new Map<string, string>());
  }

  /**
   * Stops indexing (service shutdown): a running sync ends at its next step
   * and nothing new starts. Resolves once nothing touches the database.
   */
  stop(): Promise<void> {
    this.stopped = true;
    for (const id of [...this.settleTimers.keys()]) this.clearSettle(id);
    if (this.laterTimer !== undefined) this.timers.clearTimeout(this.laterTimer);
    return this.running;
  }

  /**
   * Upserts every session's metadata and (re)indexes the ones that changed.
   * Then (v1.3) the statistics still missing (sessions indexed by an older
   * version, subagents' replies) are gathered in the background
   * (`backfillStats`); the returned promise does not wait for that.
   */
  fullSync(): Promise<void> {
    return this.thenGather(async () => {
      const local = await this.adapter.listSessions();
      this.check();
      // A chat moved here is read from the store; that copy replaces a local one.
      const moved = this.storeBacked();
      const fromStore: SDKSessionInfo[] = [];
      for (const id of moved) {
        this.check();
        try {
          const info = await this.infoOf(id);
          if (info) fromStore.push(info);
        } catch (e) {
          this.onError(e, { sessionId: id, step: 'sync' });
        }
      }
      const skip = new Set(moved);
      const all = [...local.filter((i) => !skip.has(i.sessionId)), ...fromStore];
      await this.process(all, true);
      this.removeVanished(new Set([...all.map((i) => i.sessionId), ...moved]));
      if (this.db.sessionsNeedingStats(STATS_VERSION, 1).length > 0) this.backfillDue = true;
    });
  }

  /** `serial`, then the background gathers what `fn` left to it; not waited for. */
  private thenGather(fn: () => Promise<void>): Promise<void> {
    const done = this.serial(fn);
    const gather = (): void => {
      if (this.backfillDue) this.gatherSoon();
    };
    void done.then(gather, gather);
    return done;
  }

  private gatherSoon(): void {
    this.backfillDue = false;
    if (this.stopped) return;
    void this.backfillStats().catch((e: unknown) =>
      this.onError(e, { sessionId: '', step: 'stats' }),
    );
  }

  /** Refresh one independent history source without rescanning or pruning the others. */
  refreshSource(
    read: () => Promise<SDKSessionInfo[]>,
    owns: (id: string) => boolean,
  ): Promise<void> {
    return this.thenGather(async () => {
      const infos = await read();
      this.check();
      await this.process(infos, false);
      this.removeVanished(new Set(infos.map((info) => info.sessionId)), owns);
    });
  }

  /**
   * v1.3 analytics: gathers in the background what indexing leaves out, one
   * step at a time (`gatherNext`), leaving the full-text index alone.
   * Refreshes (a chat that changed) run between steps, and it yields between
   * slices of messages like indexing does. Resolves when nothing is left (or
   * the indexer stopped); a call while it runs returns the running pass.
   */
  backfillStats(): Promise<void> {
    this.backfilling ??= (async () => {
      try {
        while (!this.stopped && (await this.gatherNext())) await yieldLoop();
      } catch (e) {
        if (!(e instanceof Stopped)) throw e;
      } finally {
        this.flushMoved(false);
        this.backfilling = null;
        // A turn that ended as the last step did.
        if (this.due.size > 0) this.gatherSoon();
      }
    })();
    return this.backfilling;
  }

  /**
   * The next step of the background; false when none is left:
   * - a chat whose turn just ended: its subagents' new replies;
   * - `BACKFILL_BATCH` sessions without statistics (indexed by an older
   *   Threadgarden): their main conversation's, in one turn of the queue;
   * - one session that has only those: every reply of all its transcripts.
   *   It reads outside the queue, so no refresh waits for hundreds of them.
   */
  private async gatherNext(): Promise<boolean> {
    for (const [id, first] of this.due) {
      this.due.delete(id);
      await this.gatherOne(id, () => this.gatherNew(id, first));
      this.flushMoved(false);
      return true;
    }
    const skip = [...this.statsFailed, ...this.deferred];
    const bare = this.db.sessionsNeedingStats(MAIN_STATS_VERSION, BACKFILL_BATCH, skip);
    if (bare.length > 0) {
      await this.serial(() => this.backfillBatch(bare));
    } else {
      const [id] = this.db.sessionsNeedingStats(STATS_VERSION, 1, skip);
      if (id === undefined) return false;
      const complete = await this.gatherOne(id, () => this.gatherAll(id));
      if (!complete && !this.deferred.has(id)) this.statsFailed.add(id); // not retried until the next service start
    }
    this.flushMoved(true);
    return true;
  }

  /** Runs one chat's background reads, unless it is mid-turn (its next index asks again). */
  private async gatherOne(id: string, read: () => Promise<void>): Promise<boolean> {
    if (this.deferWhile(id)) {
      this.deferred.add(id);
      return false;
    }
    try {
      await read();
      return true;
    } catch (e) {
      if (e instanceof Stopped) throw e;
      this.onError(e, { sessionId: id, step: 'stats' });
      return false;
    }
  }

  /**
   * Every reply of the chat, from all its transcripts: those before a
   * compaction and the subagents' (a subagent's own and a workflow's
   * included), none of which `getSessionMessages` gives. Once per chat:
   * its later turns add to them (`gatherNew`).
   */
  private async gatherAll(id: string): Promise<void> {
    const row = this.db.getSession(id);
    if (!row) return;
    if (isCodexSession(id)) {
      // A Codex chat's one history has its agents' usage too (`CodexSession`).
      await this.serial(async () => {
        if (await this.gatherStats(id)) this.moved.add(id);
      });
      return;
    }
    // Before the read: what is written meanwhile is read next time.
    const marks = new Map<string, TranscriptMark>();
    const readAt = this.now();
    for (const [agentId, revision] of await this.subagentRevisions(id)) {
      marks.set(agentId, { revision, readAt });
    }
    const stats = new StatsCollector(row.createdAt ?? row.lastModified);
    await this.readTranscripts(id, true, stats);
    await this.writeReplies(id, stats, { version: STATS_VERSION, marks });
    // Told even without a change: its estimated cost shows from now on.
    this.moved.add(id);
  }

  /**
   * After a turn: the subagents' transcripts that are new or changed, and,
   * when the conversation starts at another message than it did (`first`: it
   * was compacted), what the main transcript has before that.
   */
  private async gatherNew(id: string, first: string | undefined): Promise<void> {
    const row = this.db.getSession(id);
    if (!row) return;
    if (this.turnRuns(id)) return this.lookLater(id, first);
    const stats = new StatsCollector(row.createdAt ?? row.lastModified);
    const marks = new Map<string, TranscriptMark>();
    if (first !== undefined) {
      await this.readTranscripts(id, false, stats);
      marks.set(MAIN, { revision: first, readAt: this.now() });
    }
    const where = this.historyOf(id);
    const agents = (await this.adapter.listSubagents?.(id, where)) ?? [];
    if (agents.length > 0) {
      const known = this.db.transcriptMarks(id);
      const revisions = await this.subagentRevisions(id);
      for (const agentId of agents) {
        this.check();
        const mark = known.get(agentId);
        const revision = revisions.get(agentId);
        if (mark && mark.revision === revision) continue;
        const readAt = this.now();
        if (mark && readAt >= mark.readAt && readAt - mark.readAt < SUBAGENT_REREAD_MS) {
          this.lookLater(id, undefined);
          continue;
        }
        try {
          const messages = await this.adapter.getSubagentMessages?.(id, agentId, where);
          await this.addSliced(stats, messages ?? []);
          marks.set(agentId, { revision: revision ?? '', readAt });
        } catch (e) {
          if (e instanceof Stopped) throw e;
          this.onError(e, { sessionId: id, step: 'stats' }); // the others still count
        }
      }
    }
    this.check();
    if (marks.size > 0 && (await this.writeReplies(id, stats, { marks }))) this.moved.add(id);
  }

  /** `Db.addReplies` in parts, yielding between them; true when the chat's tokens changed. */
  private async writeReplies(
    id: string,
    stats: StatsCollector,
    o: { version?: number; marks: ReadonlyMap<string, TranscriptMark> },
  ): Promise<boolean> {
    const { replies } = stats.result();
    while (replies.length > REPLY_BATCH) {
      // A session deleted meanwhile keeps none.
      if (!this.db.getSession(id)) return false;
      this.db.inTransaction(() => this.db.keepReplies(id, replies.splice(0, REPLY_BATCH)));
      await yieldLoop();
      this.check();
    }
    return this.db.addReplies(id, replies, o);
  }

  /** Looks at the chat's transcripts again in `SUBAGENT_REREAD_MS` (one timer for all chats). */
  private lookLater(id: string, first: string | undefined): void {
    this.later.set(id, first ?? this.later.get(id));
    this.laterTimer ??= this.timers.setTimeout(() => {
      this.laterTimer = undefined;
      for (const [chat, message] of this.later) this.due.set(chat, message ?? this.due.get(chat));
      this.later.clear();
      this.gatherSoon();
    }, SUBAGENT_REREAD_MS);
  }

  /**
   * Adds every entry of the chat's main transcript, and with `subagents` of
   * theirs, through the SDK's copy into a store (`importSession`), here one
   * that keeps nothing. A chat whose history is in Threadgarden's own store
   * is read from that.
   */
  private async readTranscripts(
    id: string,
    subagents: boolean,
    stats: StatsCollector,
  ): Promise<void> {
    const add = (entries: readonly unknown[]): Promise<void> =>
      this.addSliced(stats, entries as readonly SessionMessage[]);
    const { sessionStore, dir } = this.historyOf(id);
    if (sessionStore) {
      const key = { projectKey: dir ?? '', sessionId: id };
      await add((await sessionStore.load(key)) ?? []);
      if (!subagents) return;
      for (const subpath of (await sessionStore.listSubkeys?.(key)) ?? []) {
        await add((await sessionStore.load({ ...key, subpath })) ?? []);
      }
      return;
    }
    await this.adapter.importSession(
      id,
      { append: (_key, entries) => add(entries), load: () => Promise.resolve(null) },
      { includeSubagents: subagents },
    );
    this.check();
  }

  private async addSliced(stats: StatsCollector, messages: readonly SessionMessage[]) {
    for (let start = 0; start < messages.length; start += SLICE) {
      this.check();
      stats.add(messages.slice(start, start + SLICE));
      await yieldLoop();
    }
    this.check();
  }

  /** The main conversation's statistics of `ids`. */
  private async backfillBatch(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      this.check();
      // A chat mid-turn is indexed (statistics included) once its turn ends.
      if (this.deferWhile(id)) {
        this.deferred.add(id);
        continue;
      }
      try {
        if (await this.gatherStats(id)) this.moved.add(id);
      } catch (e) {
        if (e instanceof Stopped) throw e;
        this.statsFailed.add(id); // not retried until the next service start
        this.onError(e, { sessionId: id, step: 'stats' });
      }
    }
  }

  /**
   * A chat a statistics pass moved up the sidebar (a user message newer than
   * its `sortAt`) or gave other tokens must show it: lists hear of those chats in batches,
   * at most one event per `BACKFILL_CHANGES_MS` while `throttled`, the rest at the end.
   */
  private flushMoved(throttled: boolean): void {
    if (this.moved.size === 0) return;
    const now = this.now();
    if (throttled && now - this.movedAt < BACKFILL_CHANGES_MS) return;
    this.movedAt = now;
    const sessionIds = [...this.moved];
    this.moved.clear();
    this.emit({ event: 'sessions.changed', data: { sessionIds } });
  }

  /** True when the statistics moved the chat up the sidebar (`Db.replaceStats`). */
  private async gatherStats(sessionId: string): Promise<boolean> {
    const row = this.db.getSession(sessionId);
    if (!row) return false;
    const messages = await this.adapter.getSessionMessages(sessionId, this.historyOf(sessionId));
    this.onHistoryRead(sessionId, messages);
    const stats = new StatsCollector(row.createdAt ?? row.lastModified);
    await this.addSliced(stats, messages);
    // A session deleted meanwhile keeps no statistics.
    if (!this.db.getSession(sessionId)) return false;
    const result = stats.result();
    const version = this.walkedVersion(sessionId);
    return this.db.replaceStats(sessionId, result, version, this.settled(sessionId, result));
  }

  /**
   * The version of a session's statistics after its main conversation was
   * walked: complete when its other replies were gathered before (they are
   * kept), and for a Codex chat, whose history has them all.
   */
  private walkedVersion(sessionId: string): number {
    return isCodexSession(sessionId) || this.db.statsVersion(sessionId) >= STATS_VERSION
      ? STATS_VERSION
      : MAIN_STATS_VERSION;
  }

  /**
   * Whether the reply that ended the chat's last turn may raise it
   * (`Db.replaceStats`): no turn of it runs that we know of (Threadgarden's
   * own, one the poller sees working), and the reply is older than
   * `REPLY_SETTLE_MS`, since a chat nothing watches (Codex in a terminal, a
   * Claude Code without `claude agents`) may still be streaming.
   *
   * A reply too fresh that would still move the chat is remembered: if the
   * transcript does not change for `REPLY_SETTLE_MS` (a change re-reads it and
   * drops this), the chat is raised to it then, with no second read. Nothing
   * is remembered when the chat already sits at or above it (a turn end
   * Threadgarden saw), or for a reply ahead of the clock (`Db.raiseSortAt`
   * would never take it).
   */
  private settled(sessionId: string, stats: SessionStats): boolean {
    this.clearSettle(sessionId);
    const reply = stats.lastReplyAt;
    if (this.turnRuns(sessionId) || reply === undefined) return false;
    const now = this.now();
    if (reply > now + SORT_AT_AHEAD_MS) return false;
    if (now - reply >= REPLY_SETTLE_MS) return true;
    if ((this.db.sortAtsOf([sessionId]).get(sessionId) ?? -Infinity) >= reply) return false;
    const timer = this.timers.setTimeout(() => {
      this.settleTimers.delete(sessionId);
      // A new turn began meanwhile: its end raises the chat, and its re-read decides.
      if (this.stopped || this.deferWhile(sessionId) || this.turnRuns(sessionId)) return;
      try {
        if (this.db.raiseSortAt(sessionId, reply)) {
          this.emit({ event: 'sessions.changed', data: { sessionIds: [sessionId] } });
        }
      } catch (e) {
        this.onError(e, { sessionId, step: 'stats' });
      }
    }, REPLY_SETTLE_MS);
    this.settleTimers.set(sessionId, timer);
    return false;
  }

  private clearSettle(sessionId: string): void {
    const timer = this.settleTimers.get(sessionId);
    if (timer === undefined) return;
    this.timers.clearTimeout(timer);
    this.settleTimers.delete(sessionId);
  }

  /**
   * Re-reads the given sessions (e.g. after the watcher saw a transcript
   * change). Sessions `deferWhile` holds back are kept for `resumeDeferred`.
   */
  refresh(sessionIds: string[]): Promise<void> {
    const now = sessionIds.filter((id) => {
      if (!this.deferWhile(id)) return true;
      this.deferred.add(id);
      return false;
    });
    if (now.length === 0) return this.running;
    return this.thenGather(async () => {
      const infos: SDKSessionInfo[] = [];
      const missing = new Set<string>();
      for (const id of now) {
        this.check();
        // Busy again by the time this refresh runs (a new turn): wait for that one too.
        if (this.deferWhile(id)) {
          this.deferred.add(id);
          continue;
        }
        this.deferred.delete(id);
        try {
          const info = await this.infoOf(id);
          if (info) infos.push(info);
          // A Claude transcript deleted outside Threadgarden. Codex chats are pruned by their own listing.
          else if (!isCodexSession(id)) missing.add(id);
        } catch (e) {
          this.onError(e, { sessionId: id, step: 'refresh' });
        }
      }
      await this.process(infos, false);
      if (missing.size > 0)
        this.removeVanished(new Set(this.storeBacked()), (id) => missing.has(id));
    });
  }

  /**
   * Re-lists the sessions and removes the vanished ones `owns` covers (a
   * project folder moved out names none of its transcripts to the watcher).
   * Store-backed and live chats stay.
   */
  pruneVanished(owns: (id: string) => boolean): Promise<void> {
    return this.serial(async () => {
      const listed = await this.adapter.listSessions();
      this.check();
      this.removeVanished(
        new Set([...listed.map((i) => i.sessionId), ...this.storeBacked()]),
        owns,
      );
    });
  }

  /** Indexes the deferred sessions that are no longer busy (a turn ended, a chat stopped). */
  resumeDeferred(): Promise<void> {
    const ready = [...this.deferred].filter((id) => !this.deferWhile(id));
    if (ready.length === 0) return this.running;
    for (const id of ready) this.deferred.delete(id);
    return this.refresh(ready);
  }

  /**
   * A session's info from where its history is. A moved chat's transcript
   * names the source machine's folder; here it lives in its store `dir`.
   */
  private async infoOf(sessionId: string): Promise<SDKSessionInfo | undefined> {
    const where = this.historyOf(sessionId);
    const info = await this.adapter.getSessionInfo(sessionId, where);
    return info && where.sessionStore && where.dir ? { ...info, cwd: where.dir } : info;
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        await fn();
      } catch (e) {
        if (!(e instanceof Stopped)) throw e;
      }
    };
    const next = this.running.then(run, run);
    this.running = next.catch(() => {});
    return next;
  }

  private check(): void {
    if (this.stopped) throw new Stopped();
  }

  private async process(infos: SDKSessionInfo[], progress: boolean): Promise<void> {
    const changed: string[] = [];
    const seenProjects = new Map<string, string>();
    let done = 0;
    for (let i = 0; i < infos.length; i += BATCH) {
      for (const info of infos.slice(i, i + BATCH)) {
        this.check();
        try {
          if (await this.one(info, seenProjects)) changed.push(info.sessionId);
        } catch (e) {
          if (e instanceof Stopped) throw e;
          this.onError(e, { sessionId: info.sessionId, step: 'sync' });
        }
        done++;
      }
      // Before yielding: a chat anyone can count by then has its project listed.
      try {
        this.syncProjects(seenProjects);
      } catch (e) {
        this.onError(e, { sessionId: '', step: 'sync' });
      }
      if (progress) this.emit({ event: 'index.progress', data: { done, total: infos.length } });
      await yieldLoop();
    }
    if (progress && infos.length === 0) {
      this.emit({ event: 'index.progress', data: { done: 0, total: 0 } });
    }
    if (changed.length > 0) this.emit({ event: 'sessions.changed', data: { sessionIds: changed } });
  }

  private projectOf(info: SDKSessionInfo): { projectId: string; path: string } {
    const of = (cwd: string) => ({
      projectId: projectIdFor(cwd, this.platform, this.gitCommonDir),
      path: projectPathFor(cwd, this.platform, this.gitCommonDir),
    });
    const thread = this.threadProject(info.sessionId, info.cwd);
    if (!thread) {
      return info.cwd ? of(info.cwd) : { projectId: UNKNOWN_PROJECT, path: UNKNOWN_PROJECT };
    }
    const { projectId, repo } = thread;
    const known = this.db.listProjects().find((p) => p.projectId === projectId);
    if (known) return { projectId, path: known.path };
    // The repository may be a worktree itself, and gone too: then the id is all there is.
    const own = of(repo);
    return { projectId, path: own.projectId === projectId ? own.path : projectId };
  }

  /** Returns true when the session is new or anything about it changed. */
  private async one(info: SDKSessionInfo, seenProjects: Map<string, string>): Promise<boolean> {
    const { projectId, path } = this.projectOf(info);
    if (!seenProjects.has(projectId)) seenProjects.set(projectId, path);
    const before = this.db.getSession(info.sessionId);
    const stale = this.db.needsReindex(info);
    this.db.upsertSession(info, projectId);
    if (stale) {
      // A failure propagates: the session stays unmarked and is retried next sync.
      await this.indexText(info);
      this.db.markIndexed(info);
    }
    const after = this.db.getSession(info.sessionId);
    // v1.2 C1: a new Claude Code or Codex title (e.g. a /rename in the terminal)
    // is the user's newer choice; Threadgarden's generated title would otherwise
    // outrank it, and naming the chat stops. A name no one chose leaves both be.
    if (
      before &&
      after?.sdkTitle &&
      before.sdkTitle !== after.sdkTitle &&
      (after.generatedTitle || after.autoTitle) &&
      !isAutomaticNativeName(info.sessionId, after.sdkTitle, after)
    ) {
      this.db.setGeneratedTitle(info.sessionId, null);
      this.db.setAutoTitle(info.sessionId, null);
    }
    return (
      stale ||
      !before ||
      before.sdkTitle !== after?.sdkTitle ||
      before.summary !== after?.summary ||
      before.projectId !== after?.projectId
    );
  }

  /**
   * Reads the transcript once and walks it in slices (yielding between them),
   * keeping only the newest `maxText` characters, then writes them as a staged
   * FTS generation and swaps it in with one short statement. Any failure leaves
   * the previous index text intact.
   *
   * One read, not pages: the SDK reads and parses the whole file on every
   * `getSessionMessages` call and only then applies `limit`/`offset`, so paging
   * would parse a long transcript once per page (quadratic in its length).
   */
  private async indexText(info: SDKSessionInfo): Promise<void> {
    const id = info.sessionId;
    const parts: string[] = [];
    let total = 0;
    const messages = await this.adapter.getSessionMessages(id, this.historyOf(id));
    this.onHistoryRead(id, messages);
    // v1.3 analytics: statistics come from the same walk, no second read.
    const stats = new StatsCollector(info.createdAt ?? info.lastModified);
    for (let start = 0; start < messages.length; start += SLICE) {
      this.check();
      const slice = messages.slice(start, start + SLICE);
      stats.add(slice);
      const text = extractText(slice);
      if (text.length > 0) {
        parts.push(text);
        total += text.length;
        while (total > this.maxText) {
          const head = parts[0] as string;
          if (total - head.length >= this.maxText) {
            parts.shift();
            total -= head.length;
          } else {
            parts[0] = head.slice(total - this.maxText);
            total = this.maxText;
          }
        }
      }
      await yieldLoop();
    }
    this.check();
    const result = stats.result();
    const version = this.walkedVersion(id);
    this.db.replaceStats(id, result, version, this.settled(id, result));
    if (!isCodexSession(id)) {
      // The rest of its replies: in the background, not in the way of this queue.
      this.backfillDue = true;
      const first = messages[0]?.uuid;
      if (version === STATS_VERSION) {
        const known = this.db.transcriptMarks(id).get(MAIN)?.revision;
        this.due.set(id, first === known ? undefined : first);
      } else if (first !== undefined) {
        // Everything is read next (`gatherAll`): what comes before this message too.
        const mark = { revision: first, readAt: this.now() };
        this.db.addReplies(id, [], { marks: new Map([[MAIN, mark]]) });
      }
    }
    const stage = this.db.stageFts(id);
    try {
      for (const chunk of chunkText(parts.join('\n'))) {
        this.check();
        this.db.addFtsChunk(stage.key, chunk);
        await yieldLoop();
      }
      this.db.commitFts(id, stage.gen);
    } catch (e) {
      // Shutting down: stray staged rows are dropped when this session is indexed next.
      if (e instanceof Stopped) throw e;
      try {
        await this.dropStale(id);
      } catch (cleanup) {
        this.onError(cleanup, { sessionId: id, step: 'sync' }); // the original error is rethrown below
      }
      throw e;
    }
    await this.dropStale(id);
  }

  private async dropStale(sessionId: string): Promise<void> {
    const rowids = this.db.staleFtsRowids(sessionId);
    for (let i = 0; i < rowids.length; i += DELETE_BATCH) {
      this.check();
      this.db.deleteFtsRowids(rowids.slice(i, i + DELETE_BATCH));
      await yieldLoop();
    }
  }

  /** Deletes sessions that no longer exist in the SDK listing (never a live one) and empty projects. */
  private removeVanished(listed: Set<string>, owns: (id: string) => boolean = () => true): void {
    const live = new Set(this.db.listLive().map((l) => l.sessionId));
    const removed: string[] = [];
    for (const id of this.db.allSessionIds()) {
      if (!owns(id) || listed.has(id) || live.has(id) || this.db.notStarted(id)) continue;
      try {
        this.db.deleteSession(id);
        removed.push(id);
      } catch (e) {
        this.onError(e, { sessionId: id, step: 'sync' });
      }
    }
    if (removed.length === 0) return;
    const pruned = this.db.pruneEmptyProjects();
    this.emit({ event: 'sessions.changed', data: { sessionIds: removed } });
    if (pruned > 0) this.emit({ event: 'projects.changed', data: {} });
  }

  private syncProjects(seen: Map<string, string>): void {
    if (seen.size === 0) return;
    const known = new Map(this.db.listProjects().map((p) => [p.projectId, p.path]));
    for (const [projectId, path] of seen) known.set(projectId, path);
    const projects = [...known].map(([projectId, path]) => ({ projectId, path }));
    const names = displayNames(projects);
    let changed = false;
    const before = new Map(this.db.listProjects().map((p) => [p.projectId, p]));
    for (const p of projects) {
      const displayName = names.get(p.projectId) ?? p.path;
      const old = before.get(p.projectId);
      if (!old || old.path !== p.path || old.displayName !== displayName) {
        this.db.upsertProject({ ...p, displayName });
        changed = true;
      }
    }
    if (changed) this.emit({ event: 'projects.changed', data: {} });
  }
}
