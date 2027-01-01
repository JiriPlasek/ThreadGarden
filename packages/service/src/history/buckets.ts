/**
 * v1.2 buckets (design §3): moving chats between Active, On hold and
 * Archived, tidying old chats away, bringing archived chats back when they
 * run again, and ending holds whose time ran out. Buckets are Threadgarden's own
 * metadata (`threadgarden.db`), never written into Claude Code's data.
 */
import {
  CHAT_THREADS_ERRORS,
  type Bucket,
  type ChatStatus,
  type ChatSummary,
  type EventMsg,
  type ExternalInfo,
} from '@threadgarden/protocol';
import type { ThreadRow } from '../coordinator/store.js';
import type { ExternalSession } from '../external/poller.js';
import { externalStatus } from '../external/resume-safety.js';
import { isActiveNow, isPidlessBackground, type Catalog } from './catalog.js';
import type { Db, ExternalArchive } from './db.js';

const DAY_MS = 86_400_000;

/** Coordinators and their threads: a coordinator takes its threads to the archive with it. */
export type BucketThreads = {
  /** Every thread there is. */
  rows(): Pick<ThreadRow, 'sessionId' | 'coordinatorId'>[];
  /** The thread works or will by itself; for a coordinator, that it is starting threads. */
  isActive(sessionId: string): boolean;
  /** Only a stopped queue entry without a chat can move without a summary. */
  stoppedWithoutChat(sessionId: string): boolean;
  /** Ends the processes of threads at rest. */
  end(sessionIds: readonly string[]): void;
};

export type BucketsOptions = {
  db: Db;
  catalog: Catalog;
  emit: (e: EventMsg) => void;
  now?: () => number;
  /** Chats moved to `bucket` (after the database and the catalog). */
  onChanged?: (sessionIds: readonly string[], bucket: Bucket) => void;
  threads?: BucketThreads;
};

export type SetBucketResult = {
  updated: number;
  skipped: { sessionId: string; reason: string }[];
};

/** An external session in these states runs: it brings an archived chat back. */
const RUNNING: ReadonlySet<ChatStatus> = new Set(['working', 'needsYou']);

/** What `claude agents` reports of an archived pid-less background session; a change brings it back. */
const externalState = (e: ExternalInfo): string =>
  JSON.stringify([e.kind, e.shortId, e.pid, e.state, e.status, e.waitingFor]);

/** It would come right back from the archive. */
const runsElsewhere = (s: ChatSummary | undefined): boolean =>
  !!s?.external && RUNNING.has(s.status) && !isPidlessBackground(s.external);

export class Buckets {
  private readonly db: Db;
  private readonly catalog: Catalog;
  private readonly emit: (e: EventMsg) => void;
  private readonly now: () => number;
  private readonly onChanged: BucketsOptions['onChanged'];
  private readonly threads: BucketThreads | undefined;

  constructor(o: BucketsOptions) {
    this.db = o.db;
    this.catalog = o.catalog;
    this.emit = o.emit;
    this.now = o.now ?? Date.now;
    this.onChanged = o.onChanged;
    this.threads = o.threads;
  }

  /**
   * `chat.setBucket`: moves the known chats (one transaction). Archiving is
   * refused for a chat Threadgarden runs (`LIVE`: the UI asks to end it first) or
   * one working or waiting elsewhere (`RUNNING`: it would come right back),
   * except a pid-less background session: it may be stuck, so it is archived
   * with its reported state, and stays so until that state or its history
   * changes (`unarchiveRunning`). A hold whose time has already passed ends at
   * once. Archiving also marks the chats seen (Ruling R32), so they leave Needs
   * you unless they wait on the user (a pid-less background one too).
   *
   * An archived coordinator takes its threads with it, whose processes are ended
   * first; while one is at work or queued it is refused (`THREADS_RUNNING`).
   * `updated` counts those threads too.
   */
  set(
    sessionIds: readonly string[],
    bucket: Bucket,
    hold: { until?: number | undefined; note?: string | undefined } = {},
    stoppedThreadsOnly = false,
  ): SetBucketResult {
    return this.move(sessionIds, bucket, hold, undefined, stoppedThreadsOnly);
  }

  /** A coordinator can end one of its own idle threads as it archives it. */
  archiveThread(coordinatorId: string, sessionId: string): SetBucketResult {
    return this.move([sessionId], 'archived', {}, coordinatorId);
  }

  private move(
    sessionIds: readonly string[],
    bucket: Bucket,
    hold: { until?: number | undefined; note?: string | undefined },
    byCoordinator?: string,
    stoppedThreadsOnly = false,
  ): SetBucketResult {
    const ids = [...new Set(sessionIds)];
    const threadsOf = bucket === 'archived' ? this.threadsOf() : new Map<string, string[]>();
    const threadIds = new Set([...threadsOf.values()].flat());
    const asked = new Set(ids.flatMap((id) => [id, ...(threadsOf.get(id) ?? [])]));
    const summaries = new Map(this.catalog.summaries([...asked]).map((s) => [s.sessionId, s]));
    const refusal = (id: string): string | undefined => {
      const s = summaries.get(id);
      // Recheck the selection here, even if the client saw an empty thread.
      // A stale archive must never move a chat that has since started.
      if (stoppedThreadsOnly && s) return 'NOT_FOUND';
      if (!s) {
        if (byCoordinator !== undefined && !threadsOf.get(byCoordinator)?.includes(id))
          return 'NOT_FOUND';
        return (stoppedThreadsOnly || byCoordinator !== undefined) &&
          bucket !== 'onHold' &&
          this.threads?.stoppedWithoutChat(id)
          ? undefined
          : 'NOT_FOUND';
      }
      if (bucket !== 'archived') return undefined;
      const isActive = this.threads?.isActive(id) === true;
      const own = threadsOf.get(id) ?? [];
      if (!threadIds.has(id) && (isActive || own.some((t) => this.runs(t, summaries.get(t)))))
        return CHAT_THREADS_ERRORS.running;
      if (byCoordinator !== undefined) {
        if (own.length || !threadsOf.get(byCoordinator)?.includes(id)) return 'NOT_FOUND';
        if (s.bucket !== 'active' || s.pinned || s.unread || s.backFromHold) return 'KEEP';
        if (s.external || s.runningTasks || s.loop) return 'RUNNING';
      } else if (s.live) return 'LIVE';
      return isActive || runsElsewhere(s) ? 'RUNNING' : undefined;
    };
    const refused = new Map(ids.map((id) => [id, refusal(id)]));
    // Also those named themselves: with their coordinator they need no question of their own.
    const along = new Set(
      ids
        .filter((id) => refused.get(id) === undefined)
        .flatMap((id) => threadsOf.get(id) ?? [])
        .filter((t) => summaries.has(t) && summaries.get(t)!.bucket !== 'archived'),
    );
    const skipped: SetBucketResult['skipped'] = [];
    const moved: string[] = [];
    const externalArchives = new Map<string, ExternalArchive>();
    const now = this.now();
    for (const id of new Set([...ids, ...along])) {
      const s = summaries.get(id);
      const reason = along.has(id) ? undefined : refused.get(id);
      if (reason) skipped.push({ sessionId: id, reason });
      else {
        moved.push(id);
        // History up to now is known; only later history counts as new activity
        // (an index row that lags, or is not there yet, may be newer than the
        // activity the summary shows).
        if (bucket === 'archived' && s?.external && isPidlessBackground(s.external))
          externalArchives.set(id, {
            state: externalState(s.external),
            activityAt: Math.max(now, s.lastActivity),
          });
      }
    }
    if (moved.length > 0) {
      if (byCoordinator !== undefined) this.threads?.end(moved.filter((id) => summaries.has(id)));
      if (along.size > 0) this.threads?.end([...along]);
      this.db.setBucket(
        moved,
        bucket,
        hold,
        bucket === 'archived' ? now : undefined,
        externalArchives,
      );
      this.changed(moved, bucket);
      if (bucket === 'onHold' && hold.until !== undefined) this.sweepHolds();
    }
    return { updated: moved.length, skipped };
  }

  /**
   * `chat.archiveOlder`: archives (or with `dryRun` counts) the active chats
   * last active more than `olderThanDays` ago, of one project or of the
   * Active place (hidden projects left out). Chats in use, pinned (Ruling
   * R35), unread or back from hold stay. A thread goes only with its
   * coordinator. Keep the whole group if any chat is ineligible or a thread is queued.
   */
  archiveOlder(o: { projectId?: string | undefined; olderThanDays: number; dryRun?: boolean }): {
    archived: number;
  } {
    const before = this.now() - o.olderThanDays * DAY_MS;
    // Chats in use, and any the host saw active since the cut (their index row may lag).
    const keep = this.catalog
      .overlaySummaries()
      .filter((s) => isActiveNow(s) || s.lastActivity >= before)
      .map((s) => s.sessionId);
    const query = {
      before,
      ...(o.projectId === undefined
        ? { excludeProjectIds: this.hiddenProjects() }
        : { projectId: o.projectId }),
    };
    const threadsOf = this.threadsOf();
    if (threadsOf.size > 0) {
      // Apply the same age, pin, bucket and activity checks to every chat first.
      const eligible = new Set(this.db.archiveOlder({ ...query, excludeIds: keep, dryRun: true }));
      const ending: string[] = [];
      for (const [id, own] of threadsOf) {
        if (!eligible.has(id)) {
          keep.push(...own);
          continue;
        }
        const known = new Map(this.catalog.summaries(own).map((s) => [s.sessionId, s]));
        // A thread can be queued without a chat yet. Already archived children stay put.
        const children = own.filter((t) => known.has(t) && known.get(t)!.bucket !== 'archived');
        if (
          this.threads?.isActive(id) ||
          own.some((t) => this.runs(t, known.get(t))) ||
          children.some((t) => !eligible.has(t))
        ) {
          keep.push(id, ...own);
        } else {
          ending.push(...children);
        }
      }
      if (!o.dryRun && ending.length > 0) this.threads?.end(ending);
    }
    const ids = this.db.archiveOlder({
      ...query,
      excludeIds: keep,
      ...(o.dryRun ? { dryRun: true } : {}),
    });
    if (!o.dryRun && ids.length > 0) this.changed(ids, 'archived');
    return { archived: ids.length };
  }

  /**
   * Auto-unarchive (§3): archived chats among `sessionIds` return to Active
   * (a message was sent to them, or they started running). Returns those.
   */
  unarchive(sessionIds: readonly string[]): string[] {
    const back = this.db.unarchive(sessionIds);
    if (back.length > 0) this.changed(back, 'active');
    return back;
  }

  /**
   * Auto-unarchive (§3): external sessions that work or wait on the user. An
   * archived pid-less background session stays archived while Claude Code
   * reports it unchanged and its history has nothing newer than its archiving.
   */
  unarchiveRunning(externals: readonly ExternalSession[]): void {
    const ids = externals.flatMap((e) => {
      if (e.sessionId === undefined || !RUNNING.has(externalStatus(e))) return [];
      if (isPidlessBackground(e)) {
        const archived = this.db.externalArchiveOf(e.sessionId);
        if (
          archived &&
          archived.state === externalState(e) &&
          Math.max(e.startedAt, archived.lastModified) <= archived.activityAt
        )
          return [];
      }
      return [e.sessionId];
    });
    this.unarchive(ids);
  }

  /**
   * Ends the holds whose time ran out (call on a timer and at startup): the
   * chats return to Active, "back from hold", and are announced once each
   * (`chatBackFromHold`; the UI decides whether to notify).
   */
  sweepHolds(): void {
    const back = this.db.releaseHolds(this.now());
    if (back.length === 0) return;
    this.changed(back, 'active');
    const names = new Map(this.db.listProjects().map((p) => [p.projectId, p.displayName]));
    for (const s of this.catalog.summaries(back)) {
      // A chat that works or waits on the user is not flagged (it is in use); nothing to announce.
      if (!s.backFromHold) continue;
      this.emit({
        event: 'chatBackFromHold',
        data: {
          sessionId: s.sessionId,
          title: s.title,
          projectName: names.get(s.projectId) ?? '',
        },
      });
    }
  }

  /** Each coordinator's threads. */
  private threadsOf(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const { sessionId, coordinatorId } of this.threads?.rows() ?? []) {
      out.set(coordinatorId, [...(out.get(coordinatorId) ?? []), sessionId]);
    }
    return out;
  }

  /** The thread is at work, here or in a terminal, or queued. */
  private runs(threadId: string, s: ChatSummary | undefined): boolean {
    return this.threads?.isActive(threadId) === true || runsElsewhere(s);
  }

  private hiddenProjects(): string[] {
    return this.db
      .listProjects()
      .filter((p) => p.hidden)
      .map((p) => p.projectId);
  }

  private changed(sessionIds: string[], bucket: Bucket): void {
    this.catalog.bucketChanged(sessionIds, bucket);
    this.onChanged?.(sessionIds, bucket);
    this.emit({ event: 'sessions.changed', data: { sessionIds } });
  }
}
