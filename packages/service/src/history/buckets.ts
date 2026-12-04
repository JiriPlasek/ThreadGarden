/**
 * v1.2 buckets (design §3): moving chats between Active, On hold and
 * Archived, tidying old chats away, bringing archived chats back when they
 * run again, and ending holds whose time ran out. Buckets are Threadgarden's own
 * metadata (`threadgarden.db`), never written into Claude Code's data.
 */
import type { Bucket, ChatStatus, EventMsg, ExternalInfo } from '@threadgarden/protocol';
import type { ExternalSession } from '../external/poller.js';
import { externalStatus } from '../external/resume-safety.js';
import { isActiveNow, isPidlessBackground, type Catalog } from './catalog.js';
import type { Db, ExternalArchive } from './db.js';

const DAY_MS = 86_400_000;

export type BucketsOptions = {
  db: Db;
  catalog: Catalog;
  emit: (e: EventMsg) => void;
  now?: () => number;
  /** Chats moved to `bucket` (after the database and the catalog). */
  onChanged?: (sessionIds: readonly string[], bucket: Bucket) => void;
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

export class Buckets {
  private readonly db: Db;
  private readonly catalog: Catalog;
  private readonly emit: (e: EventMsg) => void;
  private readonly now: () => number;
  private readonly onChanged: BucketsOptions['onChanged'];

  constructor(o: BucketsOptions) {
    this.db = o.db;
    this.catalog = o.catalog;
    this.emit = o.emit;
    this.now = o.now ?? Date.now;
    this.onChanged = o.onChanged;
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
   */
  set(
    sessionIds: readonly string[],
    bucket: Bucket,
    hold: { until?: number | undefined; note?: string | undefined } = {},
  ): SetBucketResult {
    const ids = [...new Set(sessionIds)];
    const summaries = new Map(this.catalog.summaries(ids).map((s) => [s.sessionId, s]));
    const skipped: SetBucketResult['skipped'] = [];
    const moved: string[] = [];
    const externalArchives = new Map<string, ExternalArchive>();
    const now = this.now();
    for (const id of ids) {
      const s = summaries.get(id);
      let reason: string | undefined;
      if (!s) reason = 'NOT_FOUND';
      else if (bucket === 'archived' && s.live) reason = 'LIVE';
      else if (
        bucket === 'archived' &&
        s.external &&
        RUNNING.has(s.status) &&
        !isPidlessBackground(s.external)
      )
        reason = 'RUNNING';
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
   * R35), unread or back from hold stay. One transaction.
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
    const ids = this.db.archiveOlder({
      before,
      ...(o.projectId === undefined
        ? { excludeProjectIds: this.hiddenProjects() }
        : { projectId: o.projectId }),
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
