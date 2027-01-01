/**
 * Threadgarden's own SQLite store (`node:sqlite`, WAL). It holds the history index,
 * Threadgarden-side titles/pins, drafts, settings, UI state, the live-session
 * registry, the seen/turn-ended times behind "Your turn", the chats'
 * buckets (v1.2) and Threadgarden's own chat titles (v1.2 C1). It never touches
 * Claude Code's data.
 */
import './sqlite-warning.js';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  ImageRefSchema,
  SettingsSchema,
  PermissionModeSchema,
  type ChatPermissionMode,
  type Bucket,
  type ImageRef,
  type Settings,
  type SettingsPatch,
} from '@threadgarden/protocol';
import { z, type ZodType } from 'zod';
import type { LiveRegistry } from '../chat/live-session.js';
import type { SDKSessionInfo } from '../sdk/adapter.js';
import {
  ensureMachineAddresses,
  ensureReplyStats,
  ensureSidebarOrder,
  ensureStatsTotals,
  migrate,
  SORT_AT_AHEAD_MS,
} from './migrations.js';
import { localDay, type DayModelStats, type ReplyTokens, type SessionStats } from './stats.js';

const DraftImagesSchema = z.array(ImageRefSchema);

export type SessionRow = {
  sessionId: string;
  projectId: string;
  cwd: string | null;
  sdkTitle: string | null;
  summary: string | null;
  firstPrompt: string | null;
  gitBranch: string | null;
  createdAt: number | null;
  lastModified: number;
  /** What the sidebar sorts by (`sidebar_order`, see `Db.raiseSortAt`). */
  sortAt: number;
  fileSize: number | null;
  totalTokens?: number;
  customTitle: string | null;
  pinned: boolean;
} & BucketState &
  ThreadgardenTitles;

/** v1.2 C1: Threadgarden's own titles of a chat it started (see `chat/titles.ts`). */
export type ThreadgardenTitles = {
  /** Provisional title from the first message. */
  autoTitle: string | null;
  /** The small model's title, after the first turn. */
  generatedTitle: string | null;
};

/**
 * A pid-less background session as the user archived it: its reported state and
 * the time from which new history counts as new activity (`Buckets.unarchiveRunning`).
 */
export type ExternalArchive = { state: string; activityAt: number };

/** v1.2: a chat's bucket (Threadgarden's own metadata). */
export type BucketState = {
  bucket: Bucket;
  /** On hold until (epoch ms); null when not on hold or on hold indefinitely. */
  holdUntil: number | null;
  holdNote: string | null;
  /** When a hold that ran out brought the chat back, until it is seen; else null. */
  backAt: number | null;
};

/** Sorting chats into topics: the switch, and the failed calls in a row with the next try. */
export type TopicSorting = {
  enabled: boolean;
  failures: number;
  retryAt: number;
  /** Why the last call failed (`TopicsPaused.reason`). */
  reason: string | null;
};

export type UnsortedChat = {
  sessionId: string;
  cwd: string | null;
  lastModified: number;
  /** Unusable answers so far, and when it may be asked about again. */
  failures: number;
  retryAt: number;
};

export type ProjectRow = {
  projectId: string;
  path: string;
  displayName: string;
  pinned: boolean;
  hidden: boolean;
};

export type SessionFilter = {
  projectId?: string;
  ids?: string[];
  /** Rows of these projects are left out (hidden projects). */
  excludeProjectIds?: string[];
  /** These session ids are left out (already shown from a live source). */
  excludeIds?: string[];
  /** v1.2: only chats in these buckets (default: any). */
  buckets?: readonly Bucket[];
  /**
   * Only these sessions (a query's matches, any number: bound as one JSON
   * array). Unlike `ids`, away chats stay out.
   */
  matching?: readonly string[];
  /**
   * Threads listed under their coordinator are left out. The ids are those of
   * the live chats without a row in `sessions`, which may be coordinators.
   */
  withoutNested?: readonly string[];
};

const KNOWN_BUCKETS: readonly Bucket[] = ['active', 'onHold', 'archived'];

/** A stored bucket; anything this version does not know is `active` (forward compatibility). */
export const toBucket = (v: unknown): Bucket => (v === 'onHold' || v === 'archived' ? v : 'active');

/**
 * SQL condition: `column` (`b.bucket`, NULL without a `chat_buckets` row) is one
 * of `buckets`. Unknown stored values count as `active`, as `toBucket` reads them.
 */
const bucketIn = (column: string, buckets: readonly Bucket[]): string => {
  const quote = (b: Bucket) => `'${b}'`;
  if (buckets.includes('active')) {
    const others = KNOWN_BUCKETS.filter((b) => !buckets.includes(b));
    return others.length === 0
      ? '1'
      : `(${column} IS NULL OR ${column} NOT IN (${others.map(quote).join(',')}))`;
  }
  return buckets.length === 0 ? '0' : `${column} IN (${buckets.map(quote).join(',')})`;
};

/** SQL expression: the bucket of `column` as `toBucket` reads it. */
const bucketOf = (column: string): string =>
  `CASE WHEN ${column} IN ('onHold', 'archived') THEN ${column} ELSE 'active' END`;

/** SQL condition: the chat in `s` has an unseen finished turn ("Your turn"). */
const UNREAD_SQL = `EXISTS (SELECT 1 FROM turn_state t WHERE t.session_id = s.session_id
  AND t.last_turn_ended_at IS NOT NULL
  AND (t.last_seen_at IS NULL OR t.last_turn_ended_at > t.last_seen_at))`;

const notIn = (column: string, values: string[] | undefined, where: string[], params: string[]) => {
  if (!values || values.length === 0) return;
  where.push(`${column} NOT IN (${values.map(() => '?').join(',')})`);
  params.push(...values);
};

/** v1.3 analytics: every table of the per-session statistics and their sums. */
export const STATS_TABLES = [
  'stats_sessions',
  'stats_days',
  'stats_hours',
  'stats_tools',
  'stats_agents',
  'stats_replies',
  'stats_subagents',
  'stats_all_days',
  'stats_all_hours',
  'stats_all_tools',
  'stats_all_agents',
] as const;

/** The state a transcript of a chat was last read in, and when (`stats_subagents`). */
export type TranscriptMark = { revision: string; readAt: number };

/** FTS rows hold at most this many characters, so one insert never blocks long. */
export const FTS_CHUNK_CHARS = 32 * 1024;

/** Splits text into ≤ `size` chunks, preferring to break at whitespace. */
export const chunkText = (text: string, size = FTS_CHUNK_CHARS): string[] => {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + size, text.length);
    if (end < text.length) {
      const ws = text.lastIndexOf(' ', end);
      const nl = text.lastIndexOf('\n', end);
      const cut = Math.max(ws, nl);
      if (cut > i + size / 2) end = cut + 1;
    }
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
};

const NO_TOKENS = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  cacheCreation1hTokens: 0,
};

const totalOf = (days: readonly DayModelStats[]): number =>
  days.reduce(
    (n, d) => n + d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheCreationTokens,
    0,
  );

type Row = Record<string, unknown>;

/** One session-store entry: its JSON and its `uuid` (null when it has none). */
export type StoreRow = { uuid: string | null; entry: string };

export type MovedChatRow = {
  sessionId: string;
  state: 'here' | 'away';
  cwd: string | null;
  peerMachineId: string | null;
  peerName: string | null;
  /** Its last activity (the store's `mtime`). */
  at: number;
  /** When it last came here (`move.commit`); null when it never did. */
  cameAt: number | null;
};

/** A moved chat with when it last came here (`moved_chat_arrivals`). */
const MOVED_CHATS = `SELECT m.*, a.came_at FROM moved_chats m
  LEFT JOIN moved_chat_arrivals a ON a.session_id = m.session_id`;

const toMovedChat = (r: Row): MovedChatRow => ({
  sessionId: r.session_id as string,
  state: r.state as 'here' | 'away',
  cwd: (r.cwd as string | null) ?? null,
  peerMachineId: (r.peer_machine_id as string | null) ?? null,
  peerName: (r.peer_name as string | null) ?? null,
  at: r.at as number,
  cameAt: (r.came_at as number | null) ?? null,
});

const toSession = (r: Row): SessionRow => ({
  sessionId: r.session_id as string,
  projectId: r.project_id as string,
  cwd: (r.cwd as string | null) ?? null,
  sdkTitle: (r.sdk_title as string | null) ?? null,
  summary: (r.summary as string | null) ?? null,
  firstPrompt: (r.first_prompt as string | null) ?? null,
  gitBranch: (r.git_branch as string | null) ?? null,
  createdAt: (r.created_at as number | null) ?? null,
  lastModified: r.last_modified as number,
  sortAt: (r.sort_at as number | null) ?? (r.last_modified as number),
  fileSize: (r.file_size as number | null) ?? null,
  ...(typeof r.total_tokens === 'number' && r.total_tokens > 0
    ? { totalTokens: r.total_tokens }
    : {}),
  customTitle: (r.custom_title as string | null) ?? null,
  pinned: r.pinned === 1,
  ...toBucketState(r),
  ...toTitles(r),
});

const toTitles = (r: Row | undefined): ThreadgardenTitles => ({
  autoTitle: (r?.auto_title as string | null | undefined) ?? null,
  generatedTitle: (r?.generated_title as string | null | undefined) ?? null,
});

const toBucketState = (r: Row | undefined): BucketState => {
  const bucket = toBucket(r?.bucket);
  const onHold = bucket === 'onHold';
  return {
    bucket,
    holdUntil: onHold ? ((r?.hold_until as number | null | undefined) ?? null) : null,
    holdNote: onHold ? ((r?.hold_note as string | null | undefined) ?? null) : null,
    backAt: (r?.back_at as number | null | undefined) ?? null,
  };
};

/** Sessions with their bucket (v1.2) as `b`. */
const WITH_BUCKET = `sessions s LEFT JOIN chat_buckets b ON b.session_id = s.session_id`;

/** A chat that moved away is kept for reading only: lists and counts leave it out. */
const notAway = (id: string): string =>
  `NOT EXISTS (SELECT 1 FROM moved_chats mv WHERE mv.session_id = ${id} AND mv.state = 'away')`;
const NOT_AWAY = notAway('s.session_id');

/** SQL condition: `id` is a chat; the parameter is a JSON array of the live ones not indexed yet. */
const isChat = (id: string): string =>
  `(EXISTS (SELECT 1 FROM sessions x WHERE x.session_id = ${id})
    OR ${id} IN (SELECT value FROM json_each(?)))`;

const isArchived = (id: string): string =>
  `EXISTS (SELECT 1 FROM chat_buckets x WHERE x.session_id = ${id} AND x.bucket = 'archived')`;

/**
 * SQL condition: the thread in `t` is listed under its coordinator and is no
 * row of its own. The coordinator is a chat of this machine, and both are
 * archived or neither is. A thread without a chat follows its coordinator
 * unless put away separately by the owner or the coordinator.
 * Takes the parameter of `isChat` twice.
 */
const NESTED = `${isChat('t.coordinator_id')} AND ${notAway('t.coordinator_id')}
  AND CASE WHEN ${isChat('t.session_id')}
    THEN ${isArchived('t.session_id')} = ${isArchived('t.coordinator_id')}
    ELSE NOT ${isArchived('t.session_id')} END`;

const skipNested = (
  id: string,
  live: readonly string[] | undefined,
  where: string[],
  params: (string | number)[],
): void => {
  if (!live) return;
  where.push(`NOT EXISTS (SELECT 1 FROM chat_threads t WHERE t.session_id = ${id} AND ${NESTED})`);
  const unindexed = JSON.stringify(live);
  params.push(unindexed, unindexed);
};

export { SORT_AT_AHEAD_MS };

/**
 * Sessions with their title, pin, bucket and sidebar order. `tokens` adds each
 * chat's token total, for the rows a chat list shows; the full reads (the
 * catalog's corpus, analytics titles) leave it out: they run over every chat
 * after every finished turn and never show it. `sidebar` walks the rows in
 * sidebar order: `sidebar_order` drives the loop (CROSS JOIN keeps it
 * outside), so its index gives the order and the keyset range, and a page
 * reads only the rows it returns. Every session has a row there
 * (`upsertSession`, `ensureSidebarOrder`).
 */
const sessionSelect = (sidebar: boolean, tokens: boolean): string => `SELECT s.*,
    m.custom_title AS custom_title, COALESCE(m.pinned, 0) AS pinned, b.bucket AS bucket,
    b.hold_until AS hold_until, b.hold_note AS hold_note, b.back_at AS back_at,
    ct.auto_title AS auto_title, ct.generated_title AS generated_title,
    o.sort_at AS sort_at${tokens ? ', st.total_tokens AS total_tokens' : ''}
  FROM ${
    sidebar
      ? 'sidebar_order o CROSS JOIN sessions s ON s.session_id = o.session_id'
      : 'sessions s LEFT JOIN sidebar_order o ON o.session_id = s.session_id'
  }
  LEFT JOIN chat_buckets b ON b.session_id = s.session_id
  LEFT JOIN meta m ON m.session_id = s.session_id
  LEFT JOIN chat_titles ct ON ct.session_id = s.session_id
  ${tokens ? 'LEFT JOIN stats_sessions st ON st.session_id = s.session_id' : ''}`;

const SESSION_SELECT = sessionSelect(false, false);
const SELECTS = {
  activity: { plain: SESSION_SELECT, tokens: sessionSelect(false, true) },
  sidebar: { plain: sessionSelect(true, false), tokens: sessionSelect(true, true) },
};

export class Db implements LiveRegistry {
  /** Prepared once: every 2 s poll asks it for each archived pid-less background session. */
  private archiveOfStmt: StatementSync | undefined;

  /** `now`: the clock `raiseSortAt` caps times at (tests). */
  constructor(
    readonly raw: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {}

  private readonly statements = new Map<string, StatementSync>();

  /** A prepared statement, kept: for the few that run per session or per message. */
  private stmt(sql: string): StatementSync {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  close(): void {
    this.raw.close();
  }

  agentPair(sessionId: string): { peerId: string; activeId: string; firstId: string } | undefined {
    const row = this.stmt(
      'SELECT peer_id, active_id, first_id FROM agent_pairs WHERE session_id = ?',
    ).get(sessionId);
    return (
      row && {
        peerId: String(row.peer_id),
        activeId: String(row.active_id),
        firstId: String(row.first_id),
      }
    );
  }

  inactiveAgents(): string[] {
    return this.stmt('SELECT session_id FROM agent_pairs WHERE session_id != active_id')
      .all()
      .map((row) => String(row.session_id));
  }

  switchAgent(source: string, target: string): void {
    this.inTransaction(() => {
      const insert = this
        .stmt(`INSERT INTO agent_pairs(session_id, peer_id, active_id, pending, first_id)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET active_id = excluded.active_id`);
      insert.run(source, target, target, 0, source);
      insert.run(target, source, target, 1, source);
      const meta = this.metaOf(source);
      this.setSessionPinned(target, meta.pinned);
      this.setCustomTitle(target, meta.customTitle);
      this.setBucketRows([target], meta.bucket, meta.holdUntil, meta.holdNote);
    });
  }

  /**
   * A new team (`chat.createTeam`): both agents wait to start (`pending`), the
   * lead is active and first. Neither has a process or a transcript yet.
   */
  createAgentPair(lead: string, other: string): void {
    this.inTransaction(() => {
      const insert = this
        .stmt(`INSERT INTO agent_pairs(session_id, peer_id, active_id, pending, first_id)
        VALUES (?, ?, ?, 1, ?)`);
      insert.run(lead, other, lead, lead);
      insert.run(other, lead, lead, lead);
    });
  }

  agentPending(id: string): boolean {
    return this.stmt('SELECT pending FROM agent_pairs WHERE session_id = ?').get(id)?.pending === 1;
  }

  /** A chat started without a first message (`chat.create` with empty text), with its choices. */
  markWaiting(id: string, choices: { model?: string; effort?: string }): void {
    this.stmt(
      'INSERT OR REPLACE INTO chats_waiting(session_id, model, effort) VALUES (?, ?, ?)',
    ).run(id, choices.model ?? null, choices.effort ?? null);
  }

  chatWaiting(id: string): boolean {
    return (
      this.stmt('SELECT 1 AS one FROM chats_waiting WHERE session_id = ?').get(id) !== undefined
    );
  }

  /** Its first message was handed to the agent: it has a transcript from now on. */
  chatStarted(id: string): void {
    this.stmt('DELETE FROM chats_waiting WHERE session_id = ?').run(id);
  }

  /**
   * No process has written the chat's transcript yet: an agent of a pair still
   * waiting for its first turn, or a chat started without a message. It starts
   * rather than resumes, has no history to read, and the sync keeps its row.
   */
  notStarted(id: string): boolean {
    return this.agentPending(id) || this.chatWaiting(id);
  }

  agentCursor(id: string): string | undefined {
    return this.stmt('SELECT sync_cursor FROM agent_pairs WHERE session_id = ?').get(id)
      ?.sync_cursor as string | undefined;
  }

  agentSubmitted(id: string, cursor?: string): void {
    this.stmt(
      'UPDATE agent_pairs SET pending = 0, sync_cursor = COALESCE(?, sync_cursor) WHERE session_id = ?',
    ).run(cursor ?? null, id);
  }

  /** A paired agent's or a waiting chat's (`markWaiting`) model and effort; others have none. */
  saveAgentChoices(id: string, choices: { model?: string; effort?: string }): void {
    for (const table of ['agent_pairs', 'chats_waiting'])
      this.stmt(`UPDATE ${table} SET model = ?, effort = ? WHERE session_id = ?`).run(
        choices.model ?? null,
        choices.effort ?? null,
        id,
      );
  }

  agentChoices(id: string): { model?: string; effort?: string } {
    const row =
      this.stmt('SELECT model, effort FROM agent_pairs WHERE session_id = ?').get(id) ??
      this.stmt('SELECT model, effort FROM chats_waiting WHERE session_id = ?').get(id);
    return {
      ...(row?.model ? { model: String(row.model) } : {}),
      ...(row?.effort ? { effort: String(row.effort) } : {}),
    };
  }

  /** Local links between distinct native sessions continued with another agent. */
  continuationSource(sessionId: string): string | undefined {
    return this.raw
      .prepare('SELECT source_session_id FROM chat_continuations WHERE session_id = ?')
      .get(sessionId)?.source_session_id as string | undefined;
  }

  continuationLinks(sessionId: string): { from?: string; to: string[] } {
    const from = this.continuationSource(sessionId);
    const rows = this.raw
      .prepare(
        'SELECT session_id FROM chat_continuations WHERE source_session_id = ? ORDER BY at, session_id',
      )
      .all(sessionId);
    return { ...(from === undefined ? {} : { from }), to: rows.map((r) => r.session_id as string) };
  }

  /** Records that `target` continues `source`; a target started again keeps one row. */
  recordContinuation(source: string, target: string, at: number): void {
    this.raw
      .prepare(
        'INSERT OR REPLACE INTO chat_continuations (session_id, source_session_id, at) VALUES (?, ?, ?)',
      )
      .run(target, source, at);
  }

  /** When `target` was recorded as a continuation; undefined when it is not one. */
  continuationAt(target: string): number | undefined {
    return this.raw.prepare('SELECT at FROM chat_continuations WHERE session_id = ?').get(target)
      ?.at as number | undefined;
  }

  forgetContinuation(target: string): void {
    this.raw.prepare('DELETE FROM chat_continuations WHERE session_id = ?').run(target);
  }

  // --- sessions -----------------------------------------------------------

  /** Writes session metadata; never touches the indexed_* marks. */
  upsertSession(info: SDKSessionInfo, projectId: string): void {
    this.raw
      .prepare(
        `INSERT INTO sessions (session_id, project_id, cwd, sdk_title, summary, first_prompt,
           git_branch, created_at, last_modified, file_size)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           project_id = excluded.project_id, cwd = excluded.cwd, sdk_title = excluded.sdk_title,
           summary = excluded.summary, first_prompt = excluded.first_prompt,
           git_branch = excluded.git_branch, created_at = excluded.created_at,
           last_modified = excluded.last_modified, file_size = excluded.file_size`,
      )
      .run(
        info.sessionId,
        projectId,
        info.cwd ?? null,
        info.customTitle ?? null,
        info.summary ?? null,
        info.firstPrompt ?? null,
        info.gitBranch ?? null,
        info.createdAt ?? null,
        info.lastModified,
        info.fileSize ?? null,
      );
    // A chat new to the index sorts by its last change until a user message
    // or a handoff moves it: for a chat not running that is about when its
    // last turn ended. The project is copied so a project's page walks its index.
    this.stmt(
      `INSERT INTO sidebar_order (session_id, project_id, sort_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET project_id = excluded.project_id
       WHERE sidebar_order.project_id IS NOT excluded.project_id`,
    ).run(info.sessionId, projectId, info.lastModified);
  }

  /**
   * Moves a chat up the sidebar to `at`, the time of a user message or a
   * handoff (a turn that ended, a permission request or question), never
   * down: seeing or answering it leaves it where it is, so nothing jumps under
   * the pointer. True when it moved. A chat not indexed yet gets its row here.
   */
  raiseSortAt(sessionId: string, at: number): boolean {
    if (!Number.isFinite(at)) return false;
    // A time ahead of this clock (a transcript written on a machine whose clock
    // runs ahead, one bad timestamp) is not taken: capped to now, it would
    // climb back to the top at each reading, for good, since the key never goes down.
    if (at > this.now() + SORT_AT_AHEAD_MS) return false;
    const r = this.stmt(
      `INSERT INTO sidebar_order (session_id, sort_at) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET sort_at = excluded.sort_at
       WHERE excluded.sort_at > sidebar_order.sort_at`,
    ).run(sessionId, at);
    return Number(r.changes) > 0;
  }

  /** The `sortAt` of each of `sessionIds` that has one (chats not indexed yet included). */
  sortAtsOf(sessionIds: readonly string[]): Map<string, number> {
    if (sessionIds.length === 0) return new Map();
    const rows = this.stmt(
      `SELECT session_id, sort_at FROM sidebar_order
       WHERE session_id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(sessionIds));
    return new Map(rows.map((r) => [r.session_id as string, r.sort_at as number]));
  }

  getSession(id: string): SessionRow | undefined {
    const r = this.raw.prepare(`${SELECTS.activity.tokens} WHERE s.session_id = ?`).get(id);
    return r ? toSession(r) : undefined;
  }

  /**
   * Newest first. `cursor` is the opaque `nextCursor` of the previous page.
   * `tokens: false` leaves out each chat's token total, for reads over every
   * chat that never show it (see `sessionSelect`).
   */
  listSessions(
    filter: SessionFilter,
    limit: number,
    cursor: string | undefined,
    {
      order = 'activity',
      tokens = true,
    }: { order?: 'activity' | 'sidebar'; tokens?: boolean } = {},
  ): { items: SessionRow[]; nextCursor?: string } {
    const sidebar = order === 'sidebar';
    const key = sidebar ? 'o.sort_at' : 's.last_modified';
    const id = sidebar ? 'o.session_id' : 's.session_id';
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.projectId !== undefined) {
      // The same value; `o`'s column is the one its project index has.
      where.push(sidebar ? 'o.project_id = ?' : 's.project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.matching) {
      if (filter.matching.length === 0) return { items: [] };
      where.push(`${id} IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(filter.matching));
    }
    if (filter.ids) {
      if (filter.ids.length === 0) return { items: [] };
      where.push(`s.session_id IN (${filter.ids.map(() => '?').join(',')})`);
      params.push(...filter.ids);
    } else where.push(NOT_AWAY); // a lookup by id still finds an away chat
    notIn('s.project_id', filter.excludeProjectIds, where, params as string[]);
    notIn('s.session_id', filter.excludeIds, where, params as string[]);
    if (filter.buckets) where.push(bucketIn('b.bucket', filter.buckets));
    skipNested(id, filter.withoutNested, where, params);
    if (cursor) {
      const at = cursor.indexOf(':');
      const time = Number(cursor.slice(0, at));
      // The redundant `<=` lets the index start at the cursor instead of the top.
      where.push(`${key} <= ? AND (${key} < ? OR ${id} > ?)`);
      params.push(time, time, cursor.slice(at + 1));
    }
    const sql = `${SELECTS[order][tokens ? 'tokens' : 'plain']}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${key} DESC, ${id} ASC LIMIT ?`;
    const rows = this.raw
      .prepare(sql)
      .all(...params, limit + 1)
      .map(toSession);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return rows.length > limit && last
      ? {
          items,
          nextCursor: `${sidebar ? last.sortAt : last.lastModified}:${last.sessionId}`,
        }
      : { items };
  }

  /**
   * Which of `ids` are threads listed under their coordinator (the rule of
   * `SessionFilter.withoutNested`); `unindexed`: the live chats not indexed yet.
   */
  nestedThreads(ids: readonly string[], unindexed: readonly string[]): Set<string> {
    const live = JSON.stringify(unindexed);
    const rows = this.stmt(
      `SELECT t.session_id FROM chat_threads t
       WHERE t.session_id IN (SELECT value FROM json_each(?)) AND ${NESTED}`,
    ).all(JSON.stringify(ids), live, live);
    return new Set(rows.map((r) => r.session_id as string));
  }

  /** v1.2: indexed sessions per bucket, optionally leaving out some projects (one query). */
  countBuckets(
    excludeProjectIds: string[] = [],
    withoutNested?: readonly string[],
  ): Record<Bucket, number> {
    const where: string[] = [];
    const params: string[] = [];
    where.push(NOT_AWAY);
    notIn('s.session_id', this.inactiveAgents(), where, params);
    notIn('s.project_id', excludeProjectIds, where, params);
    skipNested('s.session_id', withoutNested, where, params);
    const rows = this.raw
      .prepare(
        `SELECT ${bucketOf('b.bucket')} AS kind, COUNT(*) AS n FROM ${WITH_BUCKET}
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY kind`,
      )
      .all(...params);
    const out: Record<Bucket, number> = { active: 0, onHold: 0, archived: 0 };
    for (const r of rows) out[toBucket(r.kind)] += Number(r.n);
    return out;
  }

  /** Newest transcript change per project (one index lookup each, as `projectSortAts`). */
  projectActivity(): Map<string, number> {
    const rows = this.stmt(
      `SELECT p.project_id AS project_id,
         (SELECT MAX(s.last_modified) FROM sessions s WHERE s.project_id = p.project_id) AS m
       FROM projects p`,
    ).all();
    const out = new Map<string, number>();
    for (const r of rows) if (r.m !== null) out.set(r.project_id as string, Number(r.m));
    return out;
  }

  /**
   * The newest `sortAt` per project, away chats left out: one short walk down
   * each project's index, not a scan of every chat (the project list).
   */
  projectSortAts(): Map<string, number> {
    const rows = this.stmt(
      `SELECT p.project_id AS project_id, (
         SELECT o.sort_at FROM sidebar_order o
         WHERE o.project_id = p.project_id AND NOT EXISTS (SELECT 1 FROM moved_chats mv
           WHERE mv.session_id = o.session_id AND mv.state = 'away')
           AND EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = o.session_id)
         ORDER BY o.sort_at DESC LIMIT 1) AS at
       FROM projects p`,
    ).all();
    const out = new Map<string, number>();
    for (const r of rows) if (r.at !== null) out.set(r.project_id as string, r.at as number);
    return out;
  }

  /**
   * Every directory sessions ran in, once, newest activity first, with its newest
   * session (the push check before a shutdown). Sessions without a directory are left out.
   */
  recentCwds(): { cwd: string; sessionId: string }[] {
    return this.raw
      .prepare(
        `SELECT cwd, session_id FROM (
           SELECT cwd, session_id, last_modified, ROW_NUMBER() OVER (
             PARTITION BY cwd ORDER BY last_modified DESC, session_id) AS n
           FROM sessions WHERE cwd IS NOT NULL AND cwd <> '')
         WHERE n = 1 ORDER BY last_modified DESC, cwd`,
      )
      .all()
      .map((r) => ({ cwd: r.cwd as string, sessionId: r.session_id as string }));
  }

  needsReindex(info: SDKSessionInfo): boolean {
    const r = this.raw
      .prepare('SELECT indexed_modified, indexed_size FROM sessions WHERE session_id = ?')
      .get(info.sessionId);
    if (!r || r.indexed_modified === null || r.indexed_modified === undefined) return true;
    return r.indexed_modified !== info.lastModified || r.indexed_size !== (info.fileSize ?? null);
  }

  markIndexed(info: SDKSessionInfo): void {
    this.raw
      .prepare('UPDATE sessions SET indexed_modified = ?, indexed_size = ? WHERE session_id = ?')
      .run(info.lastModified, info.fileSize ?? null, info.sessionId);
  }

  // --- full-text ------------------------------------------------------------
  //
  // FTS rows are keyed `<sessionId>#<generation>`. `fts_gen` names the current
  // generation per session, so a rebuild stages rows under the next generation
  // (invisible to search) and `commitFts` makes them current in one short
  // statement; a failed rebuild leaves the previous text searchable.

  /**
   * Starts a rebuild: returns the key to pass to `addFtsChunk`. Rows of any
   * non-current generation (e.g. staged rows orphaned by a crash) are removed
   * first, so the new generation always starts empty.
   */
  stageFts(sessionId: string): { key: string; gen: number } {
    this.deleteFtsRowids(this.staleFtsRowids(sessionId));
    const gen = this.currentGen(sessionId) + 1;
    return { key: `${sessionId}#${gen}`, gen };
  }

  /** Adds one staged row; callers keep `text` ≤ `FTS_CHUNK_CHARS` (see `chunkText`). */
  addFtsChunk(key: string, text: string): void {
    if (text.length === 0) return;
    this.raw.prepare('INSERT INTO messages_fts (session_id, text) VALUES (?, ?)').run(key, text);
  }

  /** Makes the staged generation current (one small write). */
  commitFts(sessionId: string, gen: number): void {
    this.raw
      .prepare(
        `INSERT INTO fts_gen (session_id, gen) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET gen = excluded.gen`,
      )
      .run(sessionId, gen);
  }

  /** Rowids of this session's FTS rows that are not the current generation (old or abandoned). */
  staleFtsRowids(sessionId: string): number[] {
    const cur = this.currentGen(sessionId);
    return this.ftsRows(sessionId)
      .filter((r) => r.gen !== cur)
      .map((r) => r.rowid);
  }

  deleteFtsRowids(rowids: number[]): void {
    const stmt = this.raw.prepare('DELETE FROM messages_fts WHERE rowid = ?');
    for (const id of rowids) stmt.run(id);
  }

  /** Replaces a session's indexed text synchronously (small texts, tests). */
  setFts(sessionId: string, text: string): void {
    const { key, gen } = this.stageFts(sessionId);
    this.raw.exec('BEGIN');
    try {
      for (const chunk of chunkText(text)) this.addFtsChunk(key, chunk);
      this.commitFts(sessionId, gen);
      this.deleteFtsRowids(this.staleFtsRowids(sessionId));
      this.raw.exec('COMMIT');
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }

  private currentGen(sessionId: string): number {
    const r = this.raw.prepare('SELECT gen FROM fts_gen WHERE session_id = ?').get(sessionId);
    return (r?.gen as number | undefined) ?? 0;
  }

  private ftsRows(sessionId: string): { rowid: number; gen: number }[] {
    return this.raw
      .prepare(
        `SELECT rowid, session_id FROM messages_fts
         WHERE substr(session_id, 1, length(?1) + 1) = ?1 || '#'`,
      )
      .all(sessionId)
      .map((r) => ({
        rowid: r.rowid as number,
        gen: Number((r.session_id as string).slice(sessionId.length + 1)),
      }));
  }

  /**
   * Substring search (trigram, case-insensitive) with one hit per session, best
   * rank first. Queries shorter than 3 characters cannot match a trigram index
   * and return nothing. The query is matched literally (never as FTS syntax).
   * A match spanning two chunks of one session may be missed. v1.2:
   * `archived` limits the hits to archived chats (true) or the others (false),
   * in SQL, so neither group can crowd the other out.
   */
  searchFts(
    query: string,
    limit: number,
    archived?: boolean,
  ): { sessionId: string; snippet: string }[] {
    const q = query.trim();
    if ([...q].length < 3 || limit <= 0) return [];
    const phrase = `"${q.replaceAll('"', '""')}"`;
    // The session id of a `<sessionId>#<generation>` key.
    const id = `substr(messages_fts.session_id, 1,
      length(rtrim(messages_fts.session_id, '0123456789')) - 1)`;
    const bucket =
      archived === undefined
        ? ''
        : `AND ${archived ? '' : 'NOT '}EXISTS (SELECT 1 FROM chat_buckets b
             WHERE b.bucket = 'archived' AND b.session_id = ${id})`;
    const rows = this.raw
      .prepare(
        `SELECT session_id, snippet(messages_fts, 1, '', '', '…', 16) AS snip
         FROM messages_fts WHERE messages_fts MATCH ? ${bucket} ORDER BY rank LIMIT ?`,
      )
      .all(phrase, limit * 5 + 20);
    const gens = this.raw.prepare('SELECT gen FROM fts_gen WHERE session_id = ?');
    const seen = new Set<string>();
    const out: { sessionId: string; snippet: string }[] = [];
    for (const r of rows) {
      const key = r.session_id as string;
      const at = key.lastIndexOf('#');
      const id = key.slice(0, at);
      if (seen.has(id)) continue;
      if (gens.get(id)?.gen !== Number(key.slice(at + 1))) continue; // stale or staged
      seen.add(id);
      out.push({ sessionId: id, snippet: r.snip as string });
      if (out.length >= limit) break;
    }
    return out;
  }

  // --- statistics (v1.3 C analytics) ---------------------------------------------
  //
  // One session's statistics (`history/stats.ts`) are replaced as a whole, in
  // one transaction, so a query never sees half of them. The `stats_all_*`
  // sums lose the session's old figures and gain its new ones in the same
  // transaction. Its replies (`stats_replies`) are only ever added to: the
  // days' tokens are summed from all of them.

  /**
   * Replaces the session's statistics and marks them gathered at `version`.
   * Also raises the chat's `sortAt` to its last user message (one typed in a
   * terminal, say) and, when `settled` (no turn of it runs anywhere we know
   * of), to the reply that ended its last turn: a handoff Threadgarden did not
   * see (a chat run with no poller to watch it, or moved back). True when that
   * moved it.
   */
  replaceStats(sessionId: string, stats: SessionStats, version: number, settled = true): boolean {
    let moved = false;
    this.inTransaction(() => {
      this.deleteStatsRows(sessionId);
      const at = Math.max(
        stats.lastUserAt ?? -Infinity,
        (settled ? stats.lastReplyAt : undefined) ?? -Infinity,
      );
      if (at > -Infinity) moved = this.raiseSortAt(sessionId, at);
      const first = stats.firstAt;
      const last = stats.lastAt;
      const messages = stats.days.reduce((n, d) => n + d.userMessages + d.assistantMessages, 0);
      // The chat lists show this total; kept here so they never sum `stats_days`.
      if (stats.replies) this.keepReplies(sessionId, stats.replies);
      const days = stats.replies ? this.withReplyTokens(sessionId, stats.days) : stats.days;
      const totalTokens = totalOf(days);
      this.raw
        .prepare(
          `INSERT INTO stats_sessions (session_id, version, first_at, last_at, first_day,
             last_day, messages, total_tokens)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET version = excluded.version,
             first_at = excluded.first_at, last_at = excluded.last_at,
             first_day = excluded.first_day, last_day = excluded.last_day,
             messages = excluded.messages, total_tokens = excluded.total_tokens`,
        )
        .run(
          sessionId,
          version,
          first,
          last,
          first === null ? null : localDay(first),
          last === null ? null : localDay(last),
          messages,
          totalTokens,
        );
      this.insertDays(sessionId, days);
      const hour = this.raw.prepare(
        'INSERT INTO stats_hours (session_id, day, hour, messages) VALUES (?, ?, ?, ?)',
      );
      for (const h of stats.hours) hour.run(sessionId, h.day, h.hour, h.messages);
      const tool = this.raw.prepare(
        'INSERT INTO stats_tools (session_id, day, tool, calls) VALUES (?, ?, ?, ?)',
      );
      for (const t of stats.tools) tool.run(sessionId, t.day, t.name, t.calls);
      const agent = this.raw.prepare(
        'INSERT INTO stats_agents (session_id, day, agent_type, calls) VALUES (?, ?, ?, ?)',
      );
      for (const a of stats.agents) agent.run(sessionId, a.day, a.type, a.calls);
      this.sumStats(sessionId, 1);
      // Taken into account: an open compares it to tell an older build's re-read.
      this.stmt(
        `INSERT INTO sidebar_seen (session_id, stats_at) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET stats_at = excluded.stats_at`,
      ).run(sessionId, last);
    });
    return moved;
  }

  /**
   * Adds replies read in the background (a subagent's, ones from before a
   * compaction) to the session's tokens; its messages, hours, tools and
   * `sortAt` stay. `marks` says which transcripts they came from, `version`
   * that the statistics are now complete. True when the tokens changed. Many
   * replies come in parts (`keepReplies`), the last one here.
   */
  addReplies(
    sessionId: string,
    replies: readonly ReplyTokens[],
    o: { version?: number; marks?: ReadonlyMap<string, TranscriptMark> } = {},
  ): boolean {
    let changed = false;
    this.inTransaction(() => {
      const before = this.stmt('SELECT total_tokens FROM stats_sessions WHERE session_id = ?').get(
        sessionId,
      );
      if (!before) return; // deleted meanwhile
      const added = this.keepReplies(sessionId, replies);
      for (const [agentId, mark] of o.marks ?? []) {
        this.stmt(
          `INSERT INTO stats_subagents (session_id, agent_id, revision, read_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id, agent_id) DO UPDATE SET revision = excluded.revision,
             read_at = excluded.read_at`,
        ).run(sessionId, agentId, mark.revision, mark.readAt);
      }
      if (o.version !== undefined) {
        this.stmt('UPDATE stats_sessions SET version = ? WHERE session_id = ?').run(
          o.version,
          sessionId,
        );
      }
      if (replies.length === 0 && o.version === undefined) return; // only marks
      const days = this.withReplyTokens(sessionId, this.messageDays(sessionId));
      const total = totalOf(days);
      changed = added || total !== before.total_tokens;
      this.sumDays(sessionId, -1);
      this.stmt('DELETE FROM stats_days WHERE session_id = ?').run(sessionId);
      this.insertDays(sessionId, days);
      this.sumDays(sessionId, 1);
      this.stmt('UPDATE stats_sessions SET total_tokens = ? WHERE session_id = ?').run(
        total,
        sessionId,
      );
    });
    return changed;
  }

  /** The version the session's statistics were gathered at; 0 without any. */
  statsVersion(sessionId: string): number {
    const r = this.stmt('SELECT version FROM stats_sessions WHERE session_id = ?').get(sessionId);
    return Number(r?.version ?? 0);
  }

  /** The state each transcript of the session was last read in, by agent id (`''`: the main one). */
  transcriptMarks(sessionId: string): Map<string, TranscriptMark> {
    return new Map(
      this.stmt('SELECT agent_id, revision, read_at FROM stats_subagents WHERE session_id = ?')
        .all(sessionId)
        .map((r) => [
          r.agent_id as string,
          { revision: r.revision as string, readAt: Number(r.read_at) },
        ]),
    );
  }

  /** The session's tokens per model, over all its days. */
  modelTokens(sessionId: string): {
    model: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    cacheCreation1h: number;
  }[] {
    return this.stmt(
      `SELECT model, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
         SUM(cache_read_tokens) AS cache_read, SUM(cache_creation_tokens) AS cache_creation,
         SUM(cache_creation_1h_tokens) AS cache_creation_1h
       FROM stats_days WHERE session_id = ? AND model <> '' GROUP BY model ORDER BY model`,
    )
      .all(sessionId)
      .map((r) => ({
        model: r.model as string,
        input: Number(r.input),
        output: Number(r.output),
        cacheRead: Number(r.cache_read),
        cacheCreation: Number(r.cache_creation),
        cacheCreation1h: Number(r.cache_creation_1h),
      }));
  }

  /**
   * Keeps each reply under its message id. One already known keeps its day and
   * model and takes the more complete usage. True when anything was new. The
   * days follow with the next `addReplies` or `replaceStats`.
   */
  keepReplies(sessionId: string, replies: readonly ReplyTokens[]): boolean {
    const keep = this.stmt(
      `INSERT INTO stats_replies (session_id, reply_id, day, model, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, reply_id) DO UPDATE SET input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens,
         cache_creation_tokens = excluded.cache_creation_tokens,
         cache_creation_1h_tokens = excluded.cache_creation_1h_tokens
       WHERE excluded.output_tokens >= output_tokens
         AND (excluded.output_tokens, excluded.input_tokens, excluded.cache_read_tokens,
           excluded.cache_creation_tokens, excluded.cache_creation_1h_tokens)
         <> (output_tokens, input_tokens, cache_read_tokens, cache_creation_tokens,
           cache_creation_1h_tokens)`,
    );
    let changed = false;
    for (const r of replies) {
      const { changes } = keep.run(
        sessionId,
        r.id,
        r.day,
        r.model,
        r.inputTokens,
        r.outputTokens,
        r.cacheReadTokens,
        r.cacheCreationTokens,
        r.cacheCreation1hTokens,
      );
      if (Number(changes) > 0) changed = true;
    }
    return changed;
  }

  /** `days`' messages, with the tokens of every reply the session is known to have. */
  private withReplyTokens(sessionId: string, days: readonly DayModelStats[]): DayModelStats[] {
    const out = new Map<string, DayModelStats>();
    const at = (day: string, model: string): DayModelStats => {
      const key = `${day}\u0000${model}`;
      let d = out.get(key);
      if (!d)
        out.set(key, (d = { day, model, userMessages: 0, assistantMessages: 0, ...NO_TOKENS }));
      return d;
    };
    for (const d of days) {
      if (d.userMessages + d.assistantMessages === 0) continue;
      const row = at(d.day, d.model);
      row.userMessages += d.userMessages;
      row.assistantMessages += d.assistantMessages;
    }
    for (const r of this.stmt(
      `SELECT day, model, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
         SUM(cache_read_tokens) AS cache_read, SUM(cache_creation_tokens) AS cache_creation,
         SUM(cache_creation_1h_tokens) AS cache_creation_1h
       FROM stats_replies WHERE session_id = ? GROUP BY day, model`,
    ).all(sessionId)) {
      Object.assign(at(r.day as string, r.model as string), {
        inputTokens: Number(r.input),
        outputTokens: Number(r.output),
        cacheReadTokens: Number(r.cache_read),
        cacheCreationTokens: Number(r.cache_creation),
        cacheCreation1hTokens: Number(r.cache_creation_1h),
      });
    }
    return [...out.values()];
  }

  /** The session's stored messages per day and model, without tokens. */
  private messageDays(sessionId: string): DayModelStats[] {
    return this.stmt(
      'SELECT day, model, user_messages, assistant_messages FROM stats_days WHERE session_id = ?',
    )
      .all(sessionId)
      .map((r) => ({
        day: r.day as string,
        model: r.model as string,
        userMessages: Number(r.user_messages),
        assistantMessages: Number(r.assistant_messages),
        ...NO_TOKENS,
      }));
  }

  private insertDays(sessionId: string, days: readonly DayModelStats[]): void {
    const day = this.stmt(
      `INSERT INTO stats_days (session_id, day, model, user_messages, assistant_messages,
         input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
         cache_creation_1h_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const d of days) {
      day.run(
        sessionId,
        d.day,
        d.model,
        d.userMessages,
        d.assistantMessages,
        d.inputTokens,
        d.outputTokens,
        d.cacheReadTokens,
        d.cacheCreationTokens,
        d.cacheCreation1hTokens ?? 0,
      );
    }
  }

  /**
   * Indexed sessions without statistics of `version` (the backfill's work),
   * newest first, leaving out `skip`.
   */
  sessionsNeedingStats(version: number, limit: number, skip: readonly string[] = []): string[] {
    const where: string[] = [];
    const params: string[] = [];
    notIn('s.session_id', [...skip], where, params);
    return this.raw
      .prepare(
        `SELECT s.session_id FROM sessions s
         LEFT JOIN stats_sessions st ON st.session_id = s.session_id
         WHERE s.indexed_modified IS NOT NULL AND (st.version IS NULL OR st.version < ?)
         ${where.length ? `AND ${where.join(' AND ')}` : ''}
         ORDER BY s.last_modified DESC, s.session_id LIMIT ?`,
      )
      .all(version, ...params, limit)
      .map((r) => r.session_id as string);
  }

  /** How many indexed sessions still lack statistics of `version`. */
  countSessionsNeedingStats(version: number): number {
    const r = this.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM sessions s
         LEFT JOIN stats_sessions st ON st.session_id = s.session_id
         WHERE s.indexed_modified IS NOT NULL AND (st.version IS NULL OR st.version < ?)`,
      )
      .get(version);
    return Number(r?.n ?? 0);
  }

  /** Takes the session's rows out of the `stats_all_*` sums, then deletes them. */
  private deleteStatsRows(sessionId: string): void {
    this.sumStats(sessionId, -1);
    for (const table of ['stats_days', 'stats_hours', 'stats_tools', 'stats_agents']) {
      this.raw.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
    }
  }

  /** Adds (`sign` 1) or subtracts (-1) the session's rows to the `stats_all_*` sums. */
  private sumStats(sessionId: string, sign: 1 | -1): void {
    const s = sign === 1 ? '' : '-';
    const run = (sql: string) => this.raw.prepare(sql).run(sessionId);
    this.sumDays(sessionId, sign);
    run(
      `INSERT INTO stats_all_hours (day, hour, messages)
       SELECT day, hour, ${s}messages FROM stats_hours WHERE session_id = ?
       ON CONFLICT(day, hour) DO UPDATE SET messages = messages + excluded.messages`,
    );
    run(
      `INSERT INTO stats_all_tools (day, tool, calls)
       SELECT day, tool, ${s}calls FROM stats_tools WHERE session_id = ?
       ON CONFLICT(day, tool) DO UPDATE SET calls = calls + excluded.calls`,
    );
    run(
      `INSERT INTO stats_all_agents (day, agent_type, calls)
       SELECT day, agent_type, ${s}calls FROM stats_agents WHERE session_id = ?
       ON CONFLICT(day, agent_type) DO UPDATE SET calls = calls + excluded.calls`,
    );
  }

  /** `sumStats` for the days (the 1-hour cache writes: triggers, `ensureReplyStats`). */
  private sumDays(sessionId: string, sign: 1 | -1): void {
    const s = sign === 1 ? '' : '-';
    this.stmt(
      `INSERT INTO stats_all_days (day, model, messages, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens)
       SELECT day, model, ${s}(user_messages + assistant_messages), ${s}input_tokens,
         ${s}output_tokens, ${s}cache_read_tokens, ${s}cache_creation_tokens
       FROM stats_days WHERE session_id = ?
       ON CONFLICT(day, model) DO UPDATE SET messages = messages + excluded.messages,
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
         cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens`,
    ).run(sessionId);
  }

  // --- topics (`chat/topics.ts`) ------------------------------------------------
  //
  // A chat's topic counts only in the version of the set it was sorted with.

  topicSorting(): TopicSorting {
    const r = this.raw.prepare('SELECT * FROM topic_sorting WHERE id = 1').get();
    return {
      enabled: r?.enabled === 1,
      failures: Number(r?.failures ?? 0),
      retryAt: Number(r?.retry_at ?? 0),
      reason: (r?.reason as string | null | undefined) ?? null,
    };
  }

  setTopicSorting(s: TopicSorting): void {
    this.raw
      .prepare(
        `INSERT INTO topic_sorting (id, enabled, failures, retry_at, reason) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, failures = excluded.failures,
           retry_at = excluded.retry_at, reason = excluded.reason`,
      )
      .run(s.enabled ? 1 : 0, s.failures, s.retryAt, s.reason);
  }

  /** Each sorted chat's topic. */
  topicsOf(version: number): Map<string, string> {
    const rows = this.raw
      .prepare(
        `SELECT t.session_id AS id, t.topic AS topic FROM chat_topics t
         JOIN sessions s ON s.session_id = t.session_id
         WHERE t.version = ? AND t.topic IS NOT NULL`,
      )
      .all(version);
    return new Map(rows.map((r) => [r.id as string, r.topic as string]));
  }

  /**
   * The indexed chats without a topic and with fewer than `maxFailures` unusable
   * answers: those without any first, then the last changed first.
   */
  unsortedChats(version: number, maxFailures: number): UnsortedChat[] {
    return this.raw
      .prepare(
        `SELECT s.session_id AS id, s.cwd AS cwd, s.last_modified AS modified,
           COALESCE(t.failures, 0) AS failures, COALESCE(t.retry_at, 0) AS retry_at
         FROM sessions s
         LEFT JOIN chat_topics t ON t.session_id = s.session_id AND t.version = ?
         WHERE s.indexed_modified IS NOT NULL AND t.topic IS NULL
           AND COALESCE(t.failures, 0) < ?
         ORDER BY failures, s.last_modified DESC, s.session_id`,
      )
      .all(version, maxFailures)
      .map((r) => ({
        sessionId: r.id as string,
        cwd: r.cwd as string | null,
        lastModified: Number(r.modified),
        failures: Number(r.failures),
        retryAt: Number(r.retry_at),
      }));
  }

  /** Stores an answer's topics and, for the chats it was unusable for, the wait. Deleted chats get no row. */
  setTopics(
    version: number,
    rows: readonly {
      sessionId: string;
      topic: string | null;
      failures?: number;
      retryAt?: number;
    }[],
  ): void {
    const put = this.raw.prepare(
      `INSERT INTO chat_topics (session_id, version, topic, failures, retry_at)
       SELECT session_id, ?, ?, ?, ? FROM sessions WHERE session_id = ?
       ON CONFLICT(session_id) DO UPDATE SET version = excluded.version, topic = excluded.topic,
         failures = excluded.failures, retry_at = excluded.retry_at`,
    );
    this.inTransaction(() => {
      for (const r of rows) put.run(version, r.topic, r.failures ?? 0, r.retryAt ?? 0, r.sessionId);
    });
  }

  // --- removal ----------------------------------------------------------------

  allSessionIds(): string[] {
    return this.raw
      .prepare('SELECT session_id FROM sessions')
      .all()
      .map((r) => r.session_id as string);
  }

  /**
   * Removes a session's row, index text, "Your turn" state, permission mode,
   * naming schedule and files-in-a-chat records. `meta`, `drafts` and `sent_images` are kept on purpose (cheap, and a
   * Threadgarden title or image tag survives a transcript that reappears).
   */
  deleteSession(sessionId: string): void {
    this.raw.exec('BEGIN');
    try {
      this.raw
        .prepare('DELETE FROM agent_pairs WHERE session_id = ? OR peer_id = ?')
        .run(sessionId, sessionId);
      this.raw.prepare('DELETE FROM chats_waiting WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM turn_state WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM sidebar_order WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM sidebar_seen WHERE session_id = ?').run(sessionId);
      this.forgetPermissionMode(sessionId);
      this.forgetTitleSchedule(sessionId);
      this.raw.prepare('DELETE FROM chat_topics WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM fts_gen WHERE session_id = ?').run(sessionId);
      this.deleteFtsRowids(this.ftsRows(sessionId).map((r) => r.rowid));
      this.deleteStatsRows(sessionId);
      this.raw.prepare('DELETE FROM stats_sessions WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM stats_replies WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM stats_subagents WHERE session_id = ?').run(sessionId);
      // Files in a chat: its start commit and its files' baselines.
      this.raw.prepare('DELETE FROM file_starts WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM file_baselines WHERE session_id = ?').run(sessionId);
      this.raw.exec('COMMIT');
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }

  /** Deletes projects without sessions unless pinned; returns how many went. */
  pruneEmptyProjects(): number {
    const r = this.raw
      .prepare(
        `DELETE FROM projects WHERE pinned = 0
         AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.project_id = projects.project_id)`,
      )
      .run();
    return Number(r.changes);
  }

  // --- projects -------------------------------------------------------------

  /** Inserts or updates path/display name; keeps pinned/hidden. */
  upsertProject(p: { projectId: string; path: string; displayName: string }): void {
    this.raw
      .prepare(
        `INSERT INTO projects (project_id, path, display_name) VALUES (?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET path = excluded.path, display_name = excluded.display_name`,
      )
      .run(p.projectId, p.path, p.displayName);
  }

  listProjects(): ProjectRow[] {
    return this.raw
      .prepare('SELECT * FROM projects ORDER BY display_name COLLATE NOCASE, project_id')
      .all()
      .map((r) => ({
        projectId: r.project_id as string,
        path: r.path as string,
        displayName: r.display_name as string,
        pinned: r.pinned === 1,
        hidden: r.hidden === 1,
      }));
  }

  setProjectPinned(projectId: string, pinned: boolean): void {
    this.raw
      .prepare('UPDATE projects SET pinned = ? WHERE project_id = ?')
      .run(pinned ? 1 : 0, projectId);
  }

  setProjectHidden(projectId: string, hidden: boolean): void {
    this.raw
      .prepare('UPDATE projects SET hidden = ? WHERE project_id = ?')
      .run(hidden ? 1 : 0, projectId);
  }

  // --- meta -------------------------------------------------------------------

  /** Threadgarden-side title (spec §5.3); `null` or empty clears it. */
  setCustomTitle(sessionId: string, title: string | null): void {
    const t = title?.trim() ? title.trim() : null;
    this.raw
      .prepare(
        `INSERT INTO meta (session_id, custom_title) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET custom_title = excluded.custom_title`,
      )
      .run(sessionId, t);
  }

  /** Internal optimistic concurrency token; every manual rename advances it. */
  titleRevision(sessionId: string): number {
    return (
      (this.raw.prepare('SELECT revision FROM title_revisions WHERE session_id = ?').get(sessionId)
        ?.revision as number | undefined) ?? 0
    );
  }

  setSessionPinned(sessionId: string, pinned: boolean): void {
    this.raw
      .prepare(
        `INSERT INTO meta (session_id, pinned) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET pinned = excluded.pinned`,
      )
      .run(sessionId, pinned ? 1 : 0);
  }

  isSessionPinned(sessionId: string): boolean {
    return (
      this.raw.prepare('SELECT pinned FROM meta WHERE session_id = ?').get(sessionId)?.pinned === 1
    );
  }

  // --- titles (v1.2 C1) ----------------------------------------------------------
  //
  // Threadgarden's own names for chats it starts, kept apart from the user's custom
  // title; never written to Claude Code's data.

  /** The provisional title (from the first message); `null` clears it. */
  setAutoTitle(sessionId: string, title: string | null): void {
    this.raw
      .prepare(
        `INSERT INTO chat_titles (session_id, auto_title) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET auto_title = excluded.auto_title`,
      )
      .run(sessionId, title?.trim() || null);
  }

  titleCheck(
    sessionId: string,
  ): { userId: string; userCount: number; checkedAt: number } | undefined {
    const row = this.raw
      .prepare('SELECT user_id, user_count, checked_at FROM title_checks WHERE session_id = ?')
      .get(sessionId);
    return row
      ? {
          userId: row.user_id as string,
          userCount: row.user_count as number,
          checkedAt: row.checked_at as number,
        }
      : undefined;
  }

  setTitleCheck(
    sessionId: string,
    check: { userId: string; userCount: number; checkedAt: number },
  ): void {
    this.raw
      .prepare(
        `INSERT INTO title_checks VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET user_id=excluded.user_id, user_count=excluded.user_count, checked_at=excluded.checked_at`,
      )
      .run(sessionId, check.userId, check.userCount, check.checkedAt);
  }

  /** Failed automatic naming attempts in a row, and when the next may run. */
  titleFailure(sessionId: string): { failures: number; retryAt: number } | undefined {
    const row = this.raw
      .prepare('SELECT failures, retry_at FROM title_failures WHERE session_id = ?')
      .get(sessionId);
    return row ? { failures: row.failures as number, retryAt: row.retry_at as number } : undefined;
  }

  setTitleFailure(sessionId: string, failure: { failures: number; retryAt: number }): void {
    this.raw
      .prepare(
        `INSERT INTO title_failures VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET failures=excluded.failures, retry_at=excluded.retry_at`,
      )
      .run(sessionId, failure.failures, failure.retryAt);
  }

  clearTitleFailure(sessionId: string): void {
    this.raw.prepare('DELETE FROM title_failures WHERE session_id = ?').run(sessionId);
  }

  /**
   * The chat's naming schedule (last check, failed attempts) is gone with it:
   * deleted, or moved to another machine. Its title revision stays with `meta`,
   * which is kept on purpose (`deleteSession`).
   */
  forgetTitleSchedule(sessionId: string): void {
    this.raw.prepare('DELETE FROM title_checks WHERE session_id = ?').run(sessionId);
    this.clearTitleFailure(sessionId);
  }

  /** The small model's title; `null` clears it. */
  setGeneratedTitle(sessionId: string, title: string | null): void {
    this.raw
      .prepare(
        `INSERT INTO chat_titles (session_id, generated_title) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET generated_title = excluded.generated_title`,
      )
      .run(sessionId, title?.trim() || null);
  }

  // --- buckets (v1.2) -------------------------------------------------------------
  //
  // A chat's bucket lives in `chat_buckets` (kept when a transcript
  // disappears, like titles); a chat without a row there is active.

  /** A chat's pin, bucket and (v1.2 C1) Threadgarden-side titles, whether or not it is indexed. */
  metaOf(
    sessionId: string,
  ): { pinned: boolean; customTitle: string | null } & BucketState & ThreadgardenTitles {
    const r = this.raw.prepare('SELECT * FROM chat_buckets WHERE session_id = ?').get(sessionId);
    const m = this.raw
      .prepare('SELECT custom_title, pinned FROM meta WHERE session_id = ?')
      .get(sessionId);
    const t = this.raw.prepare('SELECT * FROM chat_titles WHERE session_id = ?').get(sessionId);
    return {
      pinned: m?.pinned === 1,
      customTitle: (m?.custom_title as string | null | undefined) ?? null,
      ...toBucketState(r),
      ...toTitles(t),
    };
  }

  /**
   * Moves chats into `bucket` (one transaction). `hold` applies to `onHold`
   * only; every move clears "back from hold". With `seenAt` the chats are
   * also marked seen at that time (Ruling R32: archiving), in the same
   * transaction.
   */
  setBucket(
    sessionIds: readonly string[],
    bucket: Bucket,
    hold: { until?: number | undefined; note?: string | undefined } = {},
    seenAt?: number,
    externalArchives: ReadonlyMap<string, ExternalArchive> = new Map(),
  ): void {
    if (sessionIds.length === 0) return;
    const onHold = bucket === 'onHold';
    const note = onHold && hold.note?.trim() ? hold.note.trim() : null;
    const until = onHold ? (hold.until ?? null) : null;
    this.inTransaction(() => {
      this.setBucketRows(sessionIds, bucket, until, note);
      if (bucket === 'archived' && externalArchives.size) {
        const save = this.raw.prepare(
          'INSERT INTO external_archives (session_id, state, activity_at) VALUES (?, ?, ?)',
        );
        for (const id of sessionIds) {
          const archived = externalArchives.get(id);
          if (archived) save.run(id, archived.state, archived.activityAt);
        }
      }
      if (seenAt !== undefined) for (const id of sessionIds) this.markSeen(id, seenAt);
    });
  }

  /**
   * The archived state of a pid-less background session, with its index row's
   * last change (0 when not indexed); only while the chat is still archived.
   */
  externalArchiveOf(sessionId: string): (ExternalArchive & { lastModified: number }) | undefined {
    this.archiveOfStmt ??= this.raw.prepare(
      `SELECT e.state, e.activity_at, s.last_modified FROM external_archives e
       JOIN chat_buckets b ON b.session_id = e.session_id AND b.bucket = 'archived'
       LEFT JOIN sessions s ON s.session_id = e.session_id
       WHERE e.session_id = ?`,
    );
    const row = this.archiveOfStmt.get(sessionId);
    return row
      ? {
          state: row.state as string,
          activityAt: row.activity_at as number,
          lastModified: (row.last_modified as number | null) ?? 0,
        }
      : undefined;
  }

  /** Archived chats among `sessionIds` become active; returns those, in the given order. */
  unarchive(sessionIds: readonly string[]): string[] {
    if (sessionIds.length === 0) return [];
    const marks = sessionIds.map(() => '?').join(',');
    const changed = new Set(
      this.raw
        .prepare(
          `UPDATE chat_buckets SET bucket = 'active' WHERE bucket = 'archived'
           AND session_id IN (${marks}) RETURNING session_id`,
        )
        .all(...sessionIds)
        .map((r) => r.session_id as string),
    );
    this.clearExternalArchives([...changed]);
    return sessionIds.filter((id) => changed.has(id));
  }

  /**
   * Archived and on-hold chats among `sessionIds` become active, their hold
   * (until, note) and "back from hold" cleared (Ruling R36: a chat sent a
   * message). Returns those, in the given order.
   */
  activate(sessionIds: readonly string[]): string[] {
    if (sessionIds.length === 0) return [];
    const marks = sessionIds.map(() => '?').join(',');
    const changed = new Set(
      this.raw
        .prepare(
          `UPDATE chat_buckets
           SET bucket = 'active', hold_until = NULL, hold_note = NULL, back_at = NULL
           WHERE bucket IN ('archived', 'onHold') AND session_id IN (${marks})
           RETURNING session_id`,
        )
        .all(...sessionIds)
        .map((r) => r.session_id as string),
    );
    this.clearExternalArchives([...changed]);
    return sessionIds.filter((id) => changed.has(id));
  }

  /** A chat back from Archived forgets the state it was archived in; a new archive saves its own. */
  private clearExternalArchives(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return;
    this.raw
      .prepare(
        `DELETE FROM external_archives WHERE session_id IN (${sessionIds.map(() => '?').join(',')})`,
      )
      .run(...sessionIds);
  }

  /**
   * Holds that ran out by `now` end (one statement): those chats become
   * active and "back from hold" as of the hold's end. Returns them in the
   * order they came due.
   */
  releaseHolds(now: number): string[] {
    return this.raw
      .prepare(
        `UPDATE chat_buckets
         SET bucket = 'active', back_at = hold_until, hold_until = NULL, hold_note = NULL
         WHERE bucket = 'onHold' AND hold_until IS NOT NULL AND hold_until <= ?
         RETURNING session_id, back_at`,
      )
      .all(now)
      .map((r) => ({ id: r.session_id as string, at: r.back_at as number }))
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
      .map((r) => r.id);
  }

  /** The user has seen a chat that came back from hold; true when that cleared the flag. */
  clearBackFromHold(sessionId: string): boolean {
    const r = this.raw
      .prepare(
        'UPDATE chat_buckets SET back_at = NULL WHERE session_id = ? AND back_at IS NOT NULL',
      )
      .run(sessionId);
    return Number(r.changes) > 0;
  }

  /** Chats back from hold → when they came back, most recent first. */
  backFromHold(): Map<string, number> {
    const rows = this.raw
      .prepare(
        `SELECT session_id, back_at FROM chat_buckets WHERE back_at IS NOT NULL
         ORDER BY back_at DESC, session_id`,
      )
      .all();
    return new Map(rows.map((r) => [r.session_id as string, r.back_at as number]));
  }

  /**
   * Archives (with `dryRun`: only finds) the active indexed chats last
   * modified before `before`, of one project or outside `excludeProjectIds`,
   * in one transaction. Pinned chats (Ruling R35), unread chats, chats back
   * from hold and `excludeIds` are left alone. Returns the ids.
   */
  archiveOlder(o: {
    before: number;
    projectId?: string | undefined;
    excludeProjectIds?: string[];
    excludeIds?: string[];
    dryRun?: boolean;
  }): string[] {
    const where = [
      's.last_modified < ?',
      bucketIn('b.bucket', ['active']),
      'b.back_at IS NULL',
      `NOT ${UNREAD_SQL}`,
      'NOT EXISTS (SELECT 1 FROM meta m WHERE m.session_id = s.session_id AND m.pinned = 1)',
    ];
    const params: (string | number)[] = [o.before];
    if (o.projectId !== undefined) {
      where.push('s.project_id = ?');
      params.push(o.projectId);
    }
    notIn('s.project_id', o.excludeProjectIds, where, params as string[]);
    notIn('s.session_id', o.excludeIds, where, params as string[]);
    const select = this.raw.prepare(
      `SELECT s.session_id FROM ${WITH_BUCKET}
       WHERE ${where.join(' AND ')} ORDER BY s.last_modified DESC, s.session_id`,
    );
    const find = () => select.all(...params).map((r) => r.session_id as string);
    if (o.dryRun) return find();
    let ids: string[] = [];
    this.inTransaction(() => {
      ids = find();
      this.setBucketRows(ids, 'archived', null, null);
    });
    return ids;
  }

  private setBucketRows(
    sessionIds: readonly string[],
    bucket: Bucket,
    until: number | null,
    note: string | null,
  ): void {
    const upsert = this.raw.prepare(
      `INSERT INTO chat_buckets (session_id, bucket, hold_until, hold_note, back_at)
       VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(session_id) DO UPDATE SET bucket = excluded.bucket,
         hold_until = excluded.hold_until, hold_note = excluded.hold_note, back_at = NULL`,
    );
    const clearArchive = this.raw.prepare('DELETE FROM external_archives WHERE session_id = ?');
    for (const id of sessionIds) {
      upsert.run(id, bucket, until, note);
      clearArchive.run(id);
    }
  }

  /** Runs `fn` in one transaction (rolled back if it throws). */
  inTransaction(fn: () => void): void {
    this.raw.exec('BEGIN');
    try {
      fn();
      this.raw.exec('COMMIT');
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    }
  }

  // --- drafts -------------------------------------------------------------------

  getDraft(key: string): { text: string; images: ImageRef[]; updatedAt: number } | undefined {
    const r = this.raw
      .prepare(
        `SELECT d.text, d.updated_at, i.images FROM drafts d
         LEFT JOIN draft_images i ON i.key = d.key WHERE d.key = ?`,
      )
      .get(key);
    if (!r) return undefined;
    const images = DraftImagesSchema.safeParse(JSON.parse((r.images as string | null) ?? '[]'));
    return {
      text: r.text as string,
      images: images.success ? images.data : [],
      updatedAt: r.updated_at as number,
    };
  }

  setDraft(key: string, text: string, images: readonly ImageRef[], updatedAt: number): void {
    this.inTransaction(() => {
      this.raw
        .prepare(
          `INSERT INTO drafts (key, text, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
        )
        .run(key, text, updatedAt);
      if (images.length === 0) {
        this.raw.prepare('DELETE FROM draft_images WHERE key = ?').run(key);
      } else {
        this.raw
          .prepare(
            `INSERT INTO draft_images (key, images) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET images = excluded.images`,
          )
          .run(key, JSON.stringify(images));
      }
    });
  }

  deleteDraft(key: string): void {
    this.inTransaction(() => {
      this.raw.prepare('DELETE FROM drafts WHERE key = ?').run(key);
      this.raw.prepare('DELETE FROM draft_images WHERE key = ?').run(key);
    });
  }

  // --- settings / ui state ------------------------------------------------------

  /**
   * Stored values merged over the schema defaults. Each value is checked on
   * its own: an invalid or corrupt one falls back to its default and never
   * voids the others; keys this build does not know are ignored.
   */
  getSettings(): Settings {
    const fields: Record<string, ZodType> = SettingsSchema.shape;
    const stored: Record<string, unknown> = {};
    for (const r of this.raw.prepare('SELECT key, json FROM settings').all()) {
      const key = r.key as string;
      const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (!field) continue;
      try {
        const value: unknown = JSON.parse(r.json as string);
        if (field.safeParse(value).success) stored[key] = value;
      } catch {
        // ignore a corrupt value; the default applies
      }
    }
    return SettingsSchema.parse(stored);
  }

  patchSettings(patch: SettingsPatch): Settings {
    const stmt = this.raw.prepare(
      'INSERT INTO settings (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json',
    );
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) stmt.run(k, JSON.stringify(v));
    }
    return this.getSettings();
  }

  // --- Let my phone connect -------------------------------------------------------

  /** Whether the owner turned Let my phone connect on (off until they do). */
  getPhoneAccess(): boolean {
    const r = this.raw.prepare('SELECT enabled FROM phone_access WHERE id = 1').get();
    return r ? r.enabled === 1 : false;
  }

  setPhoneAccess(enabled: boolean): void {
    this.raw
      .prepare(
        `INSERT INTO phone_access (id, enabled) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`,
      )
      .run(enabled ? 1 : 0);
  }

  getUiState(key: string): unknown {
    const r = this.raw.prepare('SELECT json FROM ui_state WHERE key = ?').get(key);
    if (!r) return undefined;
    try {
      return JSON.parse(r.json as string);
    } catch {
      return undefined;
    }
  }

  setUiState(key: string, value: unknown): void {
    this.raw
      .prepare(
        'INSERT INTO ui_state (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json',
      )
      .run(key, JSON.stringify(value));
  }

  // --- Chat permissions ---------------------------------------------------------------

  getPermissionMode(sessionId: string): ChatPermissionMode | undefined {
    const row = this.raw
      .prepare('SELECT mode FROM chat_permissions WHERE session_id = ?')
      .get(sessionId);
    const parsed = PermissionModeSchema.safeParse(row?.mode);
    return parsed.success ? parsed.data : undefined;
  }

  setPermissionMode(sessionId: string, mode: ChatPermissionMode): void {
    this.raw
      .prepare(
        'INSERT INTO chat_permissions (session_id, mode) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET mode = excluded.mode',
      )
      .run(sessionId, mode);
  }

  /** The chat is gone from here (deleted, or moved to another machine). */
  forgetPermissionMode(sessionId: string): void {
    this.raw.prepare('DELETE FROM chat_permissions WHERE session_id = ?').run(sessionId);
  }

  // --- Context windows ----------------------------------------------------------------

  /** Remembers the window size a run of `sessionId` reported, for it and for `model`. */
  setContextWindow(sessionId: string, model: string | undefined, tokens: number): void {
    const stmt = this.raw.prepare(
      'INSERT INTO context_windows (key, tokens) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET tokens = excluded.tokens',
    );
    stmt.run(`chat:${sessionId}`, Math.round(tokens));
    if (model !== undefined) stmt.run(`model:${model}`, Math.round(tokens));
  }

  /** Remembers the `[Image #N]` number of each image the message `uuid` was sent with, in order. */
  setImageNumbers(sessionId: string, uuid: string, numbers: readonly number[]): void {
    this.raw
      .prepare(
        `INSERT INTO sent_images (uuid, session_id, numbers) VALUES (?, ?, ?)
         ON CONFLICT(uuid) DO UPDATE SET numbers = excluded.numbers`,
      )
      .run(uuid, sessionId, JSON.stringify(numbers));
  }

  /** The tag numbers the message `uuid` was sent with; undefined when not sent from here. */
  imageNumbers(uuid: string): number[] | undefined {
    const row = this.raw.prepare('SELECT numbers FROM sent_images WHERE uuid = ?').get(uuid);
    return row ? (JSON.parse(row.numbers as string) as number[]) : undefined;
  }

  /** The window size last reported for `sessionId`, else for `model`; undefined when neither was. */
  contextWindow(sessionId: string, model: string | undefined): number | undefined {
    const get = this.raw.prepare('SELECT tokens FROM context_windows WHERE key = ?');
    const own = get.get(`chat:${sessionId}`);
    const row = own ?? (model === undefined ? undefined : get.get(`model:${model}`));
    return row ? (row.tokens as number) : undefined;
  }

  // --- "Your turn" (v1.1) -----------------------------------------------------------
  //
  // A chat is unread while its last turn ended after Threadgarden last saw it. The
  // two times are ordered by operation, not only by the clock: a turn end is
  // stored after the last seen time and a seen time after the last turn end,
  // so two events in the same millisecond (or a clock that went back) still
  // compare in the order they happened.

  /** Records that a turn of `sessionId` ended at `at`: a handoff, so the chat moves up too. */
  setTurnEnded(sessionId: string, at: number): void {
    this.raiseSortAt(sessionId, at);
    this.raw
      .prepare(
        `INSERT INTO turn_state (session_id, last_turn_ended_at) VALUES (?1, ?2)
         ON CONFLICT(session_id) DO UPDATE SET last_turn_ended_at =
           MAX(?2, COALESCE(last_seen_at + 1, ?2), COALESCE(last_turn_ended_at, ?2))`,
      )
      .run(sessionId, at);
    this.stmt(
      `INSERT INTO sidebar_seen (session_id, turn_at)
         SELECT session_id, last_turn_ended_at FROM turn_state WHERE session_id = ?
       ON CONFLICT(session_id) DO UPDATE SET turn_at = excluded.turn_at`,
    ).run(sessionId);
  }

  /** The user has seen the chat at `at`; true when that cleared an unread turn. */
  markSeen(sessionId: string, at: number): boolean {
    const r = this.raw
      .prepare('SELECT last_seen_at, last_turn_ended_at FROM turn_state WHERE session_id = ?')
      .get(sessionId);
    const ended = r?.last_turn_ended_at as number | null | undefined;
    const seen = r?.last_seen_at as number | null | undefined;
    if (ended === null || ended === undefined) return false; // no finished turn: nothing to see
    if (seen !== null && seen !== undefined && seen >= ended) return false;
    this.raw
      .prepare('UPDATE turn_state SET last_seen_at = ? WHERE session_id = ?')
      .run(Math.max(at, ended), sessionId);
    return true;
  }

  /** Unread chats → when their last turn ended, most recent first. */
  unreadTurns(): Map<string, number> {
    const rows = this.raw
      .prepare(
        `SELECT session_id, last_turn_ended_at FROM turn_state
         WHERE last_turn_ended_at IS NOT NULL
           AND (last_seen_at IS NULL OR last_turn_ended_at > last_seen_at)
         ORDER BY last_turn_ended_at DESC, session_id`,
      )
      .all();
    return new Map(rows.map((r) => [r.session_id as string, r.last_turn_ended_at as number]));
  }

  // --- move a chat: session store (see `move/store.ts`) ---------------------------

  /**
   * Appends entries to a key (`subpath` '' = the main transcript) in one
   * transaction. An entry whose `uuid` the key already holds is skipped; one
   * without a `uuid` is always added.
   */
  storeAppend(sessionId: string, subpath: string, entries: StoreRow[]): void {
    this.inTransaction(() => this.storeInsert(sessionId, subpath, entries));
  }

  /** Appends the entries of several keys of one session in one transaction. */
  storeAppendKeys(sessionId: string, keys: { subpath: string; entries: StoreRow[] }[]): void {
    this.inTransaction(() => {
      for (const k of keys) this.storeInsert(sessionId, k.subpath, k.entries);
    });
  }

  /** Replaces every entry of a session with these keys, in one transaction (a move's import). */
  storeReplaceKeys(sessionId: string, keys: { subpath: string; entries: StoreRow[] }[]): void {
    this.inTransaction(() => {
      this.raw.prepare('DELETE FROM store_entries WHERE session_id = ?').run(sessionId);
      for (const k of keys) this.storeInsert(sessionId, k.subpath, k.entries);
    });
  }

  private storeInsert(sessionId: string, subpath: string, entries: StoreRow[]): void {
    if (entries.length === 0) return;
    const top = this.raw
      .prepare(
        'SELECT COALESCE(MAX(seq), 0) AS seq FROM store_entries WHERE session_id = ? AND subpath = ?',
      )
      .get(sessionId, subpath);
    let seq = top?.seq as number;
    const insert = this.raw.prepare(
      'INSERT OR IGNORE INTO store_entries (session_id, subpath, seq, uuid, entry) VALUES (?, ?, ?, ?, ?)',
    );
    for (const e of entries) {
      const r = insert.run(sessionId, subpath, seq + 1, e.uuid, e.entry);
      if (Number(r.changes) > 0) seq++;
    }
  }

  /** The entries (JSON) of a key in order; empty when there are none. */
  storeLoad(sessionId: string, subpath: string): string[] {
    return this.raw
      .prepare('SELECT entry FROM store_entries WHERE session_id = ? AND subpath = ? ORDER BY seq')
      .all(sessionId, subpath)
      .map((r) => r.entry as string);
  }

  /** How far each subpath of the chat's store goes: changes with every append. */
  storeRevisions(sessionId: string): { subpath: string; revision: string }[] {
    return this.raw
      .prepare(
        'SELECT subpath, MAX(seq) AS seq FROM store_entries WHERE session_id = ? GROUP BY subpath',
      )
      .all(sessionId)
      .map((r) => ({ subpath: r.subpath as string, revision: `seq:${Number(r.seq)}` }));
  }

  /** The subpaths of a session that hold entries ('' is the main transcript), sorted. */
  storeSubpaths(sessionId: string): string[] {
    return this.raw
      .prepare('SELECT DISTINCT subpath FROM store_entries WHERE session_id = ? ORDER BY subpath')
      .all(sessionId)
      .map((r) => r.subpath as string);
  }

  getMovedChat(sessionId: string): MovedChatRow | undefined {
    const r = this.raw.prepare(`${MOVED_CHATS} WHERE m.session_id = ?`).get(sessionId);
    return r ? toMovedChat(r) : undefined;
  }

  /** The moved chats in `state`, oldest first. */
  listMovedChats(state: MovedChatRow['state']): MovedChatRow[] {
    return this.raw
      .prepare(`${MOVED_CHATS} WHERE m.state = ? ORDER BY m.at, m.session_id`)
      .all(state)
      .map(toMovedChat);
  }

  /** Sets a chat's state; the folder and `cameAt` are kept when undefined. */
  setMovedChat(row: {
    sessionId: string;
    state: MovedChatRow['state'];
    cwd?: string;
    peerMachineId: string | null;
    peerName: string | null;
    at: number;
    cameAt?: number;
  }): void {
    this.inTransaction(() => {
      this.raw
        .prepare(
          `INSERT INTO moved_chats (session_id, state, cwd, peer_machine_id, peer_name, at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET state = excluded.state,
             cwd = COALESCE(excluded.cwd, cwd), peer_machine_id = excluded.peer_machine_id,
             peer_name = excluded.peer_name, at = excluded.at`,
        )
        .run(row.sessionId, row.state, row.cwd ?? null, row.peerMachineId, row.peerName, row.at);
      if (row.cameAt !== undefined) {
        this.raw
          .prepare('INSERT OR REPLACE INTO moved_chat_arrivals (session_id, came_at) VALUES (?, ?)')
          .run(row.sessionId, row.cameAt);
      }
    });
  }

  /** The sessions whose store holds entries. */
  storeSessionIds(): string[] {
    return this.raw
      .prepare('SELECT DISTINCT session_id FROM store_entries ORDER BY session_id')
      .all()
      .map((r) => r.session_id as string);
  }

  /** Forgets that a chat moved: its row and its store entries (the mock's test reset). */
  forgetMovedChat(sessionId: string): void {
    this.inTransaction(() => {
      this.raw.prepare('DELETE FROM store_entries WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM moved_chats WHERE session_id = ?').run(sessionId);
      this.raw.prepare('DELETE FROM moved_chat_arrivals WHERE session_id = ?').run(sessionId);
    });
  }

  /** A chat that lives here had activity at `at` (its store `mtime`). */
  touchMovedChat(sessionId: string, at: number): void {
    this.raw
      .prepare("UPDATE moved_chats SET at = ? WHERE session_id = ? AND state = 'here'")
      .run(at, sessionId);
  }

  /** An import committed here (`move.commit`), so a commit asked again finds it after a restart. */
  setMoveCommit(importId: string, sessionId: string, at: number): void {
    this.raw
      .prepare('INSERT OR REPLACE INTO move_commits (import_id, session_id, at) VALUES (?, ?, ?)')
      .run(importId, sessionId, at);
  }

  /** The chat of a committed import, and when it was committed. */
  getMoveCommit(importId: string): { sessionId: string; at: number } | undefined {
    const r = this.raw
      .prepare('SELECT session_id, at FROM move_commits WHERE import_id = ?')
      .get(importId);
    return r ? { sessionId: r.session_id as string, at: r.at as number } : undefined;
  }

  /** Forgets the imports committed before `at`. */
  forgetMoveCommitsBefore(at: number): void {
    this.raw.prepare('DELETE FROM move_commits WHERE at < ?').run(at);
  }

  // --- received messages (a client that retries) ------------------------------------

  /**
   * Records a message id this machine accepts; false when it was received before.
   * One statement, so two sends with the same id can't both win.
   */
  claimMessage(id: string, sessionId: string, at: number): boolean {
    const r = this.raw
      .prepare('INSERT OR IGNORE INTO received_messages (id, session_id, at) VALUES (?, ?, ?)')
      .run(id, sessionId, at);
    return Number(r.changes) > 0;
  }

  /** True when `id` was received (a look only; `claimMessage` is the record). */
  hasMessage(id: string): boolean {
    return this.raw.prepare('SELECT 1 FROM received_messages WHERE id = ?').get(id) !== undefined;
  }

  /** Forgets a claimed id, for a send that failed before it reached Claude. */
  releaseMessage(id: string): void {
    this.raw.prepare('DELETE FROM received_messages WHERE id = ?').run(id);
  }

  /** Drops received ids from before `before`. */
  pruneReceivedMessages(before: number): void {
    this.raw.prepare('DELETE FROM received_messages WHERE at < ?').run(before);
  }

  // --- LiveRegistry ---------------------------------------------------------------

  markLive(sessionId: string, cwd: string): void {
    this.raw
      .prepare(
        'INSERT OR REPLACE INTO live_sessions (session_id, cwd, started_at) VALUES (?, ?, ?)',
      )
      .run(sessionId, cwd, Date.now());
  }

  markEnded(sessionId: string): void {
    this.raw.prepare('DELETE FROM live_sessions WHERE session_id = ?').run(sessionId);
  }

  listLive(): { sessionId: string; cwd: string }[] {
    return this.raw
      .prepare('SELECT session_id, cwd FROM live_sessions ORDER BY started_at, session_id')
      .all()
      .map((r) => ({ sessionId: r.session_id as string, cwd: r.cwd as string }));
  }
}

export const openDb = (path: string): Db => {
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA synchronous = NORMAL');
  raw.exec('PRAGMA busy_timeout = 5000');
  migrate(raw);
  ensureStatsTotals(raw);
  ensureSidebarOrder(raw);
  ensureMachineAddresses(raw);
  ensureReplyStats(raw);
  return new Db(raw);
};
