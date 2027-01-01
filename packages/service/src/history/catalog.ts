import {
  STABLE_ORDER,
  compareChats,
  compareChatsByStatus,
  hasTeamHeader,
  messagePreview,
  withoutTeamInstructions,
  sidebarTime,
  type Bucket,
  type ChatStatus,
  type ChatSummary,
  type ChatThread,
  type ExternalInfo,
  type Place,
  type Project,
} from '@threadgarden/protocol';
import type { ExternalSession } from '../external/poller.js';
import { externalStatus } from '../external/resume-safety.js';
import { ServiceError } from '../errors.js';
import { STATS_VERSION } from './stats.js';
import type { BucketState, Db, SessionFilter, SessionRow } from './db.js';
import { estimateOf } from './prices.js';
import { defaultGitCommonDir, projectIdFor, type GitCommonDir } from './projects.js';

/** Title selection (spec §5.3). Threadgarden never writes titles back to Claude Code. */
export type TitleParts = {
  customTitle?: string | null;
  sdkTitle?: string | null;
  summary?: string | null;
  firstPrompt?: string | null;
  // ── v1.2 C1: chat titles (Threadgarden's own, `chat/titles.ts`) ──
  /** The small model's title of a chat Threadgarden started. */
  generatedTitle?: string | null;
  /** The provisional title from its first message. */
  autoTitle?: string | null;
};

export const FIRST_PROMPT_MAX = 80;

/** What a chat without any title is called. */
export const UNTITLED_TITLE = 'Untitled chat';

const clean = (s: string | null | undefined): string => (s ?? '').trim();

/** Hide generated handoffs and native previews truncated before the team header closes. */
const visible = (text: string | null | undefined) => {
  const cleaned = withoutTeamInstructions(clean(text));
  return hasTeamHeader(cleaned) || cleaned.startsWith('[Threadgarden] ') ? '' : cleaned;
};

/** Collapse whitespace and limit non-custom titles to 80 characters. */
const short = (s: string): string => s.replace(/\s+/g, ' ').slice(0, FIRST_PROMPT_MAX);

/**
 * The user's custom title → (v1.2 C1) the generated title → Claude Code's
 * own title → its summary → (v1.2 C1) the provisional title → the first
 * prompt.
 *
 * The SDK's summary is no title of Claude Code's own when the chat has none
 * (its titles arrive as `sdkTitle`): it is the last prompt, else the first.
 * So a summary equal to the first prompt ranks as the first prompt, and a
 * chat Threadgarden named (a provisional title) ignores the summary altogether,
 * keeping a stable name instead of following its latest message.
 */
export const titleFor = (s: TitleParts): string => {
  const custom = clean(s.customTitle);
  if (custom) return custom;
  const prompt = short(messagePreview(visible(s.firstPrompt)));
  const summary = short(messagePreview(visible(s.summary)));
  for (const t of [s.generatedTitle, s.sdkTitle]) {
    const title = short(visible(t));
    if (title) return title;
  }
  const auto = short(visible(s.autoTitle));
  if (summary && summary !== prompt && !auto) return summary;
  return auto || prompt || UNTITLED_TITLE;
};

// ── session catalog ──────────────────────────────────────────────────────────

/** A chat owned by the session host: live, paused or failed. */
export type LiveChat = {
  sessionId: string;
  cwd: string;
  status: ChatStatus;
  live: boolean;
  waitingFor?: string;
  /** When the chat last did something (sent, received output); its project rises at once (v1.1). */
  lastActivity?: number;
  /** Background tasks running in its process (Ruling R29); absent or 0 when none. */
  runningTasks?: number;
  /** It has a `/loop` or scheduled prompts. */
  loop?: boolean;
  /** Of those, the agents (no background shells, no `!` command); absent or 0 when none. */
  backgroundAgents?: number;
};

const externalInfo = (e: ExternalSession): ExternalInfo => ({
  kind: e.kind,
  ...(e.shortId === undefined ? {} : { shortId: e.shortId }),
  ...(e.state === undefined ? {} : { state: e.state }),
  ...(e.status === undefined ? {} : { status: e.status }),
  ...(e.waitingFor === undefined ? {} : { waitingFor: e.waitingFor }),
  ...(e.pid === undefined ? {} : { pid: e.pid }),
  ...(e.name === undefined ? {} : { name: e.name }),
});

export type CatalogOptions = {
  db: Db;
  live?: { list(): LiveChat[] };
  externals?: () => ExternalSession[];
  platform?: NodeJS.Platform;
  gitCommonDir?: GitCommonDir;
  /**
   * The project of a thread, or of another chat in a thread's folder, which the
   * folder doesn't tell once it is removed; undefined for any other chat.
   */
  threadProject?: (sessionId: string | undefined, cwd: string) => string | undefined;
  now?: () => number;
  /** Whether a project folder exists (a cached check, see `FolderCheck`); default: always. */
  folderExists?: (path: string) => boolean;
  /** A chat that moved to another machine: kept for reading, never listed or counted. */
  isAway?: (sessionId: string) => boolean;
  /** Coordinators' threads, for nested lists; default: none. */
  threads?: CatalogThreads;
};

export type CatalogThreads = {
  /** Whether there is any thread: without one, a nested list is an ordinary one. */
  any(): boolean;
  /**
   * The threads among `ids` and those of the coordinators among them, or every
   * thread, each coordinator's in plan order.
   */
  known(ids?: readonly string[]): ChatThread[];
};

type Entry = { summary: ChatSummary; indexed: boolean };
/** Whether a query keeps a chat (`Catalog.matcher`). */
type Keep = (sessionId: string, title: string, projectId: string) => boolean;
/** What a page that lists threads under their coordinators needs (`Catalog.nesting`). */
type Nesting = {
  overlay: Map<string, Entry>;
  /** The live chats without an index row, which the queries can't see. */
  unindexed: string[];
  /** Threads that are no rows of this place: those in the overlay, or all of them for a query. */
  nested: ReadonlySet<string>;
  keep: Keep | undefined;
};
type Snapshot = { names: Map<string, string>; hidden: string[]; rows: CorpusRow[] };

/** Most full-text content hits a query list merges in. Queries under 3 characters have none. */
export const CONTENT_HIT_CAP = 2000;

/**
 * How `sessions.list` orders a place: `stable` by `sortAt` (`compareChats`,
 * what current UIs ask for), `status` status first (`compareChatsByStatus`,
 * for UIs that predate it and merge machines' pages in that order).
 */
export type ListOrder = 'stable' | 'status';

/** The order a `sessions.list` caller asked for (`order` param). */
export const listOrderOf = (order: string | undefined): ListOrder =>
  order === STABLE_ORDER ? 'stable' : 'status';

/**
 * A `stable` cursor: `<kind>:<sortAt>:<session id>` of the last chat sent. No
 * ids: live, external and indexed chats share the one keyset.
 */
const STABLE_KINDS = { list: 'sd', query: 'sq' } as const;

/**
 * A cursor of another list (the other order, a query's for a list or the
 * reverse) is refused: read as no cursor, it would send page one again.
 */
const decodeStableCursor = (
  cursor: string | undefined,
  kind: string,
): { at: number; id: string } | undefined => {
  if (cursor === undefined) return undefined;
  const key = cursor.startsWith(`${kind}:`) ? parseKey(cursor.slice(kind.length + 1)) : undefined;
  if (!key || !Number.isFinite(key.at) || !key.id) {
    throw new ServiceError('INVALID_PARAMS', 'cursor does not belong to this list and order');
  }
  return key;
};

/** `status` cursor: `<kind>:<base64url JSON of overlay ids shown on page 1>.<keyset position>`. */
const encodeCursor = (kind: string, ids: string[], key: string): string =>
  `${kind}:${Buffer.from(JSON.stringify(ids)).toString('base64url')}.${key}`;

const decodeCursor = (
  cursor: string | undefined,
  kind: string,
): { ids: string[]; key: string | undefined } => {
  if (!cursor?.startsWith(`${kind}:`)) return { ids: [], key: undefined };
  const body = cursor.slice(kind.length + 1);
  const dot = body.indexOf('.');
  try {
    const ids: unknown = JSON.parse(Buffer.from(body.slice(0, dot), 'base64url').toString());
    return {
      ids: Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [],
      key: body.slice(dot + 1) || undefined,
    };
  } catch {
    return { ids: [], key: undefined };
  }
};

const parseKey = (key: string): { at: number; id: string } => {
  const i = key.indexOf(':');
  return { at: Number(key.slice(0, i)), id: key.slice(i + 1) };
};
type Page = { items: ChatSummary[]; nextCursor?: string };

/**
 * v1.1 "Your turn": a chat with an unseen finished turn is unread unless it
 * waits on the user (needsYou wins) or is (or may be) working.
 */
const BUSY: ReadonlySet<ChatStatus> = new Set(['needsYou', 'working', 'unknown']);

/** Unread chats → when their last turn ended (`Db.unreadTurns`). */
type Turns = Map<string, number>;

/**
 * A background session `claude agents` lists without a process. One whose process
 * went away keeps reporting "working" or "blocked", which looks the same as one
 * still running, so the user may archive it anyway (`Buckets.set`). Codex threads
 * and terminal sessions are not this: their listing means they are loaded.
 */
export const isPidlessBackground = (
  e: { kind: string; pid?: number | undefined } | null | undefined,
): boolean => e?.kind === 'background' && e.pid === undefined;

/** A pid-less background session the user archived: it leaves Running (never Needs you). */
const isArchivedBackground = (s: ChatSummary): boolean =>
  s.bucket === 'archived' && isPidlessBackground(s.external);

const isUnread = (s: ChatSummary, turns: Turns): boolean =>
  turns.has(s.sessionId) && !BUSY.has(s.status);

// ── v1.2 B1: buckets ──────────────────────────────────────────────────────────

/** The buckets a place lists; undefined for Needs you and Running (every bucket). */
const bucketsOf = (place: Place): readonly Bucket[] | undefined => {
  switch (place.kind) {
    case 'all': // alias of active (v1.2)
    case 'active':
      return ['active'];
    case 'onHold':
      return ['onHold'];
    case 'archived':
      return ['archived'];
    case 'project':
      return ['active', ...(place.include ?? [])];
    default:
      return undefined;
  }
};

/** A summary's bucket fields; the hold details only when set. */
const bucketFields = (
  b: BucketState,
): Pick<ChatSummary, 'bucket' | 'holdUntil' | 'holdNote' | 'backFromHold'> => ({
  bucket: b.bucket,
  ...(b.holdUntil === null ? {} : { holdUntil: b.holdUntil }),
  ...(b.holdNote === null ? {} : { holdNote: b.holdNote }),
  backFromHold: b.backAt !== null,
});

/**
 * Sets an overlay summary's `unread` and (v1.2) `backFromHold` for its
 * status: like unread, "back from hold" yields while the chat waits on the
 * user (it is under Needs you anyway) or works.
 */
const flag = (s: ChatSummary, turns: Turns): void => {
  s.unread = isUnread(s, turns);
  s.backFromHold = s.backFromHold && !BUSY.has(s.status);
};

/**
 * A chat in use right now — Threadgarden runs it, it has a live process elsewhere,
 * or it waits or works — which a bulk archive leaves alone.
 */
export const isActiveNow = (s: ChatSummary): boolean =>
  s.live || s.external?.pid !== undefined || BUSY.has(s.status);

// ──────────────────────────────────────────────────────────────────────────────

/**
 * The Running place, its count and the projects' running counts: a working
 * chat, or (Ruling R29) a live Threadgarden chat with running background tasks even
 * while its turn is idle (e.g. its dev server still runs). A pid-less background
 * session the user archived is left out: it was archived as stuck.
 */
const isRunning = (s: ChatSummary): boolean =>
  !isArchivedBackground(s) && (s.status === 'working' || (s.runningTasks ?? 0) > 0);

const PREVIEW_MAX = 140;
const previewOf = (r: SessionRow): string =>
  messagePreview(visible(r.firstPrompt) || visible(r.summary))
    .replace(/\s+/g, ' ')
    .slice(0, PREVIEW_MAX);

export const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;

const fromRow = (r: SessionRow, unread = false): ChatSummary => ({
  sessionId: r.sessionId,
  title: titleFor(r),
  projectId: r.projectId,
  cwd: r.cwd ?? r.projectId,
  status: 'history',
  preview: previewOf(r),
  lastActivity: r.lastModified,
  sortAt: r.sortAt,
  ...(r.totalTokens === undefined ? {} : { totalTokens: r.totalTokens }),
  pinned: r.pinned,
  live: false,
  external: null,
  unread,
  ...bucketFields(r),
});

const unindexedIn = (overlay: Map<string, Entry>): string[] =>
  [...overlay].flatMap(([id, e]) => (e.indexed ? [] : [id]));

/** One row of the quick-search corpus. */
export type CorpusRow = {
  sessionId: string;
  title: string;
  projectId: string;
  projectName: string;
  lastActivity: number;
  /** v1.2: archived chats are searched too, flagged (`search.quick`). */
  bucket: Bucket;
};

/**
 * Merges the history index (DB rows), the session host's chats and external
 * sessions into the lists behind the places (spec §6.1–§6.2). Live and
 * external sessions are a small overlay: in the `stable` order they take their
 * index rows' place (the same `sortAt`), in the `status` order they sort above them.
 */
export class Catalog {
  private readonly db: Db;
  private readonly live: { list(): LiveChat[] };
  private readonly externals: () => ExternalSession[];
  private readonly platform: NodeJS.Platform;
  private readonly gitCommonDir: GitCommonDir;
  private readonly threadProject: NonNullable<CatalogOptions['threadProject']>;
  private readonly now: () => number;
  private readonly folderExists: (path: string) => boolean;
  private readonly isAway: (sessionId: string) => boolean;
  private readonly threads: CatalogThreads | undefined;
  private readonly projectIds = new Map<string, string>();
  private cache: Snapshot | undefined;
  /** The project order `projects()` last returned (ids, joined), for `projectOrderChanged`. */
  private lastProjectOrder: string | undefined;

  constructor(o: CatalogOptions) {
    this.db = o.db;
    this.live = o.live ?? { list: () => [] };
    this.externals = o.externals ?? (() => []);
    this.platform = o.platform ?? process.platform;
    this.gitCommonDir = o.gitCommonDir ?? defaultGitCommonDir;
    this.threadProject = o.threadProject ?? (() => undefined);
    this.now = o.now ?? Date.now;
    this.folderExists = o.folderExists ?? (() => true);
    this.isAway = o.isAway ?? (() => false);
    this.threads = o.threads;
  }

  /** Drops the cached titles/project names; call after anything that changes them. */
  invalidate(): void {
    this.cache = undefined;
  }

  /**
   * v1.2: `sessionIds` moved to `bucket`. Updates the cached corpus in place
   * (cheaper than `invalidate`, which rebuilds it from every row).
   */
  bucketChanged(sessionIds: readonly string[], bucket: Bucket): void {
    if (!this.cache) return;
    const ids = new Set(sessionIds);
    for (const r of this.cache.rows) if (ids.has(r.sessionId)) r.bucket = bucket;
  }

  /**
   * v1.2 C1: Threadgarden's title of `sessionId` changed. Updates its cached corpus
   * row in place (unindexed chats are not cached: they are read fresh).
   */
  titleChanged(sessionId: string): void {
    const cached = this.cache?.rows.find((r) => r.sessionId === sessionId);
    if (!cached) return;
    const row = this.db.getSession(sessionId);
    if (row) cached.title = titleFor(row);
  }

  /**
   * One page of a place, in `order` (see `stablePage` and `statusPage`). A
   * query keeps the chats whose title or project name has it, or (3
   * characters or more) whose text does (at most `CONTENT_HIT_CAP`).
   *
   * `nest` lists threads under their coordinator (`ChatSummary.threads`), which
   * a query that matches one of them finds; Needs you and Running still list
   * each by itself.
   */
  list(
    place: Place,
    query: string | undefined,
    limit: number,
    cursor?: string,
    order: ListOrder = 'stable',
    nest = false,
  ): Page {
    const snap = this.snapshot();
    const q = query?.trim();
    const matcher = q ? this.matcher(q, snap) : undefined;
    const nesting = nest && this.threads?.any() ? this.nesting(place, snap, matcher) : undefined;
    const keep = nesting ? nesting.keep : matcher;
    const page =
      order === 'stable'
        ? this.stablePage(place, snap, limit, cursor, keep, nesting)
        : keep
          ? this.statusSearch(place, keep, snap, limit, cursor, nesting)
          : this.statusPage(place, snap, limit, cursor, nesting);
    const items = page.items.map((item) => this.withPair(item));
    return { ...page, items: nesting ? this.withThreads(items, nesting.overlay) : items };
  }

  private nesting(place: Place, snap: Snapshot, keep: Keep | undefined): Nesting {
    const overlay = this.overlay(this.db.unreadTurns());
    const unindexed = unindexedIn(overlay);
    // Needs you and Running list every chat by itself.
    if (!bucketsOf(place)) return { overlay, unindexed, nested: new Set(), keep };
    if (!keep) {
      const nested = this.db.nestedThreads([...overlay.keys()], unindexed);
      return { overlay, unindexed, nested, keep };
    }
    const threads = new Map(this.threads?.known().map((t) => [t.sessionId, t]));
    const nested = this.db.nestedThreads([...threads.keys()], unindexed);
    const rows = new Map(
      snap.rows.flatMap((r) => (nested.has(r.sessionId) ? [[r.sessionId, r] as const] : [])),
    );
    const found = new Set<string>();
    for (const id of nested) {
      const { title, coordinatorId } = threads.get(id)!;
      const chat = overlay.get(id)?.summary ?? rows.get(id);
      if (keep(id, chat?.title ?? title, chat?.projectId ?? '')) found.add(coordinatorId);
    }
    return {
      overlay,
      unindexed,
      nested,
      keep: (id, title, projectId) =>
        !nested.has(id) && (found.has(id) || keep(id, title, projectId)),
    };
  }

  /**
   * The summaries with what ties threads and coordinators: a coordinator's
   * nested `threads`, and `threadOf` for a thread whose coordinator is here.
   */
  withThreads(items: ChatSummary[], overlay?: Map<string, Entry>): ChatSummary[] {
    if (items.length === 0 || !this.threads?.any()) return items;
    const known = this.threads.known(items.map((s) => s.sessionId));
    if (known.length === 0) return items;
    const live = overlay ?? this.overlay(new Map(), true);
    const nested = this.db.nestedThreads(
      known.map((t) => t.sessionId),
      unindexedIn(live),
    );
    const ids = [...new Set(known.flatMap((t) => [t.sessionId, t.coordinatorId]))];
    // `matching`, so without a coordinator that moved away: its threads are ordinary chats.
    const rows = this.db.listSessions({ matching: ids }, ids.length, undefined, {
      tokens: false,
    }).items;
    const titles = new Map(rows.map((r) => [r.sessionId, titleFor(r)]));
    const titleOf = (id: string) => live.get(id)?.summary.title ?? titles.get(id);
    const threadsById = new Map(known.map((t) => [t.sessionId, t]));
    const threadsOf = new Map<string, ChatThread[]>(known.map((t) => [t.coordinatorId, []]));
    for (const t of known) {
      if (!nested.has(t.sessionId)) continue;
      // The owner may have renamed its chat.
      const title = titleOf(t.sessionId);
      const runningTasks = live.get(t.sessionId)?.summary.runningTasks;
      threadsOf.get(t.coordinatorId)!.push({
        ...t,
        title: title ?? t.title,
        hasChat: title !== undefined,
        ...(title === undefined && t.state === 'stopped' && { canArchive: true }),
        ...(runningTasks && { runningTasks }),
      });
    }
    return items.map((s) => {
      const threads = threadsOf.get(s.sessionId);
      const chatThread = threadsById.get(s.sessionId);
      const coordinatorId = chatThread?.coordinatorId;
      const title = coordinatorId === undefined ? undefined : titleOf(coordinatorId);
      return {
        ...s,
        ...(threads && { threads }),
        ...(coordinatorId !== undefined &&
          title !== undefined &&
          chatThread && {
            threadOf: { coordinatorId, title },
            chatThread: { ...chatThread, title: s.title, hasChat: true },
          }),
      };
    });
  }

  /**
   * The summary with its team (`agentPair`), if it has one, and both agents'
   * tokens together (`teamUsage`): a team shows as one row, its active agent's.
   */
  private withPair(summary: ChatSummary): ChatSummary {
    const agentPair = this.db.agentPair(summary.sessionId);
    if (!agentPair) return summary;
    const own = summary.totalTokens;
    const peer = this.db.getSession(agentPair.peerId)?.totalTokens;
    return {
      ...summary,
      agentPair,
      ...(own === undefined && peer === undefined
        ? {}
        : { teamUsage: { totalTokens: (own ?? 0) + (peer ?? 0) } }),
    };
  }

  /**
   * One page in the `stable` order: every chat by its `sortAt`, whatever its
   * status, keyset-paged on `sidebar_order`'s index. A live or external chat
   * that is indexed comes at its index row's place with its live summary; one
   * not indexed yet is merged in by the same key. A status change moves
   * nothing, and `sortAt` only rises, so a chat can move above a cursor (it
   * shows on the next reload, which its change event brings) but never shows
   * twice or drops out of the pages still to come.
   */
  private stablePage(
    place: Place,
    snap: Snapshot,
    limit: number,
    cursor: string | undefined,
    keep: Keep | undefined,
    nesting: Nesting | undefined,
  ): Page {
    const turns = this.db.unreadTurns();
    const overlay = nesting?.overlay ?? this.overlay(turns);
    const matches = (s: ChatSummary): boolean => !keep || keep(s.sessionId, s.title, s.projectId);
    if (place.kind === 'needsYou') {
      return { items: cursor ? [] : this.needsYouList(overlay, turns, 'stable').filter(matches) };
    }
    if (place.kind === 'running') {
      return {
        items: cursor ? [] : this.overlayFor(place, overlay, snap.hidden, 'stable').filter(matches),
      };
    }
    const kind = keep ? STABLE_KINDS.query : STABLE_KINDS.list;
    const after = decodeStableCursor(cursor, kind);
    const filter = this.dbFilter(place, [], snap.hidden, nesting);
    if (keep) {
      filter.matching = snap.rows
        .filter(
          (r) =>
            this.inPlace(place, r.projectId, r.bucket, snap.hidden) &&
            keep(r.sessionId, r.title, r.projectId),
        )
        .map((r) => r.sessionId);
    }
    const rows = this.db.listSessions(filter, limit, after && `${after.at}:${after.id}`, {
      order: 'sidebar',
    });
    const indexed = rows.items.map(
      (r) => overlay.get(r.sessionId)?.summary ?? fromRow(r, turns.has(r.sessionId)),
    );
    const beyond = (s: ChatSummary): boolean =>
      !after ||
      sidebarTime(s) < after.at ||
      (sidebarTime(s) === after.at && s.sessionId > after.id);
    const unindexed = [...overlay.values()].flatMap((e) =>
      !e.indexed &&
      !nesting?.nested.has(e.summary.sessionId) &&
      this.inPlace(place, e.summary.projectId, e.summary.bucket, snap.hidden) &&
      matches(e.summary) &&
      beyond(e.summary)
        ? [e.summary]
        : [],
    );
    const merged = unindexed.length ? [...unindexed, ...indexed].sort(compareChats) : indexed;
    const items = merged.slice(0, limit);
    const last = items.at(-1);
    return last && (rows.nextCursor !== undefined || merged.length > limit)
      ? { items, nextCursor: `${kind}:${sidebarTime(last)}:${last.sessionId}` }
      : { items };
  }

  /**
   * One page in the `status` order. The first page (no cursor) starts with
   * the whole live/external overlay; later pages are DB rows only,
   * keyset-paged and excluding the overlay ids captured in the cursor (Ruling
   * R15), so a status change between pages can neither duplicate nor skip a row.
   */
  private statusPage(
    place: Place,
    snap: Snapshot,
    limit: number,
    cursor: string | undefined,
    nesting: Nesting | undefined,
  ): Page {
    const turns = this.db.unreadTurns();
    const first = cursor === undefined;
    const overlay = first ? (nesting?.overlay ?? this.overlay(turns)) : new Map<string, Entry>();
    if (place.kind === 'needsYou') {
      return { items: first ? this.needsYouList(overlay, turns, 'status') : [] };
    }
    const over = first
      ? this.overlayFor(place, overlay, snap.hidden, 'status').filter(
          (s) => !nesting?.nested.has(s.sessionId),
        )
      : [];
    if (place.kind === 'running') return { items: over };

    const page = decodeCursor(cursor, 'd');
    const excluded = first ? [...overlay.keys()] : page.ids;
    const filter = this.dbFilter(place, excluded, snap.hidden, nesting);
    const rows = this.db.listSessions(filter, limit, page.key);
    const items = [...over, ...rows.items.map((r) => fromRow(r, turns.has(r.sessionId)))];
    return rows.nextCursor
      ? { items, nextCursor: encodeCursor('d', excluded, rows.nextCursor) }
      : { items };
  }

  /** One chat's summary (live/external overlay first, else the index); undefined if unknown. */
  summary(sessionId: string): ChatSummary | undefined {
    return this.summariesOf([sessionId])[0];
  }

  /** The summaries of `sessionIds` in that order (see `summary`); unknown and away chats are left out. */
  summaries(sessionIds: readonly string[]): ChatSummary[] {
    return this.summariesOf(sessionIds.filter((id) => !this.isAway(id)));
  }

  /**
   * The summary with the chat's estimated cost, for the reads that show one
   * chat (`chat.open`, `sessions.summaries`); list rows do without it. None
   * until the chat's replies have all been gathered: a part would mislead.
   */
  withCost(s: ChatSummary): ChatSummary {
    if (this.db.statsVersion(s.sessionId) < STATS_VERSION) return s;
    const own = this.db.modelTokens(s.sessionId);
    const estimatedCost = estimateOf(own);
    const out = estimatedCost ? { ...s, estimatedCost } : s;
    // A team: both agents together, once the peer's replies are all gathered too.
    const peer = s.agentPair?.peerId;
    if (peer === undefined || this.db.statsVersion(peer) < STATS_VERSION) return out;
    const team = estimateOf([...own, ...this.db.modelTokens(peer)]);
    if (!team) return out;
    // Both agents may have used the same unpriced model: named once.
    const unpriced = team.unpricedModels && [...new Set(team.unpricedModels)];
    const teamCost = { usd: team.usd, ...(unpriced ? { unpricedModels: unpriced } : {}) };
    return { ...out, teamUsage: { ...out.teamUsage, estimatedCost: teamCost } };
  }

  private summariesOf(sessionIds: readonly string[]): ChatSummary[] {
    const turns = this.db.unreadTurns();
    const overlay = this.overlay(turns, true);
    return sessionIds
      .flatMap((id) => {
        const o = overlay.get(id);
        if (o) return [o.summary];
        const row = this.db.getSession(id);
        return row ? [fromRow(row, turns.has(id))] : [];
      })
      .map((item) => this.withPair(item));
  }

  /**
   * `needsYou` counts the chats waiting on the user, the unread ones (v1.1)
   * and those back from hold (v1.2); the buckets count what their places
   * list (hidden projects left out); `all` is `active` for older UIs.
   */
  counts(nest = false): {
    needsYou: number;
    running: number;
    all: number;
    active: number;
    onHold: number;
    archived: number;
  } {
    const { hidden } = this.snapshot();
    const turns = this.db.unreadTurns();
    const overlay = this.overlay(turns);
    let running = 0;
    const unindexed = nest && this.threads?.any() ? unindexedIn(overlay) : undefined;
    const nested = unindexed?.length ? this.db.nestedThreads(unindexed, unindexed) : undefined;
    const buckets = this.db.countBuckets(hidden, unindexed);
    for (const e of overlay.values()) {
      if (isRunning(e.summary)) running++;
      // Indexed chats are counted by the query, with the same bucket.
      if (
        !e.indexed &&
        !nested?.has(e.summary.sessionId) &&
        !hidden.includes(e.summary.projectId)
      ) {
        buckets[e.summary.bucket]++;
      }
    }
    const needsYou = this.needsYouList(overlay, turns, 'status').length;
    return { needsYou, running, all: buckets.active, ...buckets };
  }

  /** The live and external chats right now (see `overlay`). */
  overlaySummaries(): ChatSummary[] {
    return [...this.overlay(this.db.unreadTurns()).values()].map((e) => e.summary);
  }

  /**
   * Pinned first, then the newest `sortAt` of their chats (spec 6.1, v1.1 §4):
   * a project rises when the user writes in one of its chats or one hands over,
   * not while replies stream. `lastActivity` is the newest activity, live
   * chats included. `counts.needsYou` includes unread chats.
   */
  projects(): Project[] {
    const activity = this.db.projectActivity();
    const sortAts = this.db.projectSortAts();
    const turns = this.db.unreadTurns();
    const byId = this.overlay(turns);
    const overlay = [...byId.values()];
    const needsYouBy = new Map<string, number>();
    for (const s of this.needsYouList(byId, turns, 'status')) {
      needsYouBy.set(s.projectId, (needsYouBy.get(s.projectId) ?? 0) + 1);
    }
    const list = this.db.listProjects().map((p) => {
      let lastActivity = activity.get(p.projectId) ?? 0;
      let sortAt = sortAts.get(p.projectId) ?? 0;
      let running = 0;
      for (const { summary: s, indexed } of overlay) {
        if (s.projectId !== p.projectId) continue;
        lastActivity = Math.max(lastActivity, s.lastActivity);
        // An indexed chat's `sortAt` is in `sortAts` already.
        if (!indexed) sortAt = Math.max(sortAt, sidebarTime(s));
        if (isRunning(s)) running++;
      }
      return {
        projectId: p.projectId,
        path: p.path,
        displayName: p.displayName,
        pinned: p.pinned,
        hidden: p.hidden,
        lastActivity,
        sortAt,
        counts: { needsYou: needsYouBy.get(p.projectId) ?? 0, running },
        exists: this.folderExists(p.path),
      };
    });
    list.sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        sidebarTime(b) - sidebarTime(a) ||
        a.displayName.localeCompare(b.displayName),
    );
    this.lastProjectOrder = list.map((p) => p.projectId).join('\n');
    return list;
  }

  /**
   * True when the project order differs from what `projects()` last returned
   * (to a client, or to the previous call of this); used to send
   * `projects.changed` when live activity reorders projects.
   */
  projectOrderChanged(): boolean {
    const before = this.lastProjectOrder;
    this.projects();
    return before !== this.lastProjectOrder;
  }

  /**
   * Titles and project names of every known session, for quick search. The
   * indexed part is cached until `invalidate()`; unindexed live/external
   * chats are added fresh (a handful of rows).
   */
  corpus(): CorpusRow[] {
    const snap = this.snapshot();
    const extra: CorpusRow[] = [];
    for (const e of this.overlay(new Map()).values()) {
      if (e.indexed) continue;
      const s = e.summary;
      extra.push({
        sessionId: s.sessionId,
        title: s.title,
        projectId: s.projectId,
        projectName: snap.names.get(s.projectId) ?? baseName(s.cwd),
        lastActivity: s.lastActivity,
        bucket: s.bucket,
      });
    }
    return extra.length ? [...extra, ...snap.rows] : snap.rows;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private snapshot(): Snapshot {
    if (this.cache) return this.cache;
    const projects = this.db.listProjects();
    const names = new Map(projects.map((p) => [p.projectId, p.displayName]));
    const rows = this.db
      .listSessions({ excludeIds: this.db.inactiveAgents() }, 1_000_000, undefined, {
        tokens: false,
      })
      .items.map((r) => ({
        sessionId: r.sessionId,
        title: titleFor(r),
        projectId: r.projectId,
        projectName: names.get(r.projectId) ?? baseName(r.cwd ?? r.projectId),
        lastActivity: r.lastModified,
        bucket: r.bucket,
      }));
    this.cache = {
      names,
      hidden: projects.filter((p) => p.hidden).map((p) => p.projectId),
      rows,
    };
    return this.cache;
  }

  /** The project a folder belongs to (its git repository, else the folder). */
  projectIdOfCwd(cwd: string): string {
    return this.projectIdOf(undefined, cwd);
  }

  private projectIdOf(sessionId: string | undefined, cwd: string): string {
    // Not cached: a thread's folder may be another thread's later.
    const thread = this.threadProject(sessionId, cwd);
    if (thread !== undefined) return thread;
    let id = this.projectIds.get(cwd);
    if (id === undefined) {
      id = projectIdFor(cwd, this.platform, this.gitCommonDir);
      this.projectIds.set(cwd, id);
    }
    return id;
  }

  /**
   * Live and external sessions by id. A live Threadgarden chat wins over an external
   * entry (that is Threadgarden's own process); an external entry wins over a paused
   * or failed Threadgarden chat, which has no process — it is running in a terminal.
   */
  private overlay(turns: Turns, includeInactive = false): Map<string, Entry> {
    const inactive = new Set(includeInactive ? [] : this.db.inactiveAgents());
    const sessions = this.live.list().filter((l) => !this.isAway(l.sessionId));
    const owned = sessions.filter((l) => !inactive.has(l.sessionId));
    const externals = this.externals();
    for (const peer of sessions) {
      if (!inactive.has(peer.sessionId) || !peer.live) continue;
      const busy = BUSY.has(peer.status);
      if (!busy && !peer.runningTasks) continue;
      const activeId = this.db.agentPair(peer.sessionId)?.activeId;
      if (!activeId || this.isAway(activeId)) continue;
      const slot = owned.findIndex((l) => l.sessionId === activeId);
      // List rows represent the pair, even before either chat is opened.
      // Keep native summaries separate for chat.open and sessions.summaries.
      const active = owned[slot];
      // A peer that is only idle with tasks doesn't hide a failed member, or one
      // running in a terminal: their rows say more than its idle one would.
      if (
        !busy &&
        !active?.live &&
        (active?.status === 'failed' || externals.some((e) => e.sessionId === activeId))
      )
        continue;
      const showActive = active?.live && (!busy || active.status === 'needsYou');
      const entry = {
        ...(showActive ? active : peer),
        sessionId: activeId,
        runningTasks: (active?.live ? (active.runningTasks ?? 0) : 0) + (peer.runningTasks ?? 0),
        backgroundAgents:
          (active?.live ? (active.backgroundAgents ?? 0) : 0) + (peer.backgroundAgents ?? 0),
      };
      if (slot < 0) owned.push(entry);
      else owned[slot] = entry;
    }
    const liveIds = new Set(owned.filter((l) => l.live).map((l) => l.sessionId));
    // Only sessions with an id can be listed (and opened); the rest are visible via the poller.
    const ext = externals.flatMap((e) =>
      e.sessionId !== undefined &&
      !inactive.has(e.sessionId) &&
      !liveIds.has(e.sessionId) &&
      !this.isAway(e.sessionId)
        ? [{ ...e, sessionId: e.sessionId }]
        : [],
    );
    const extIds = new Set(ext.map((e) => e.sessionId));
    const live = owned.filter((l) => !extIds.has(l.sessionId));
    const out = new Map<string, Entry>();
    const ids = [...live.map((l) => l.sessionId), ...ext.map((e) => e.sessionId)];
    if (ids.length === 0) return out;
    const rows = new Map(
      this.db.listSessions({ ids }, ids.length, undefined).items.map((r) => [r.sessionId, r]),
    );
    // A chat not indexed yet may have a `sortAt` already (its first message).
    const sortAts = this.db.sortAtsOf(ids.filter((id) => !rows.has(id)));
    for (const l of live) {
      const row = rows.get(l.sessionId);
      const summary: ChatSummary = {
        ...this.base(l.sessionId, l.cwd, row, undefined),
        status: l.status,
        live: l.live,
        ...(l.waitingFor === undefined ? {} : { waitingFor: l.waitingFor }),
        ...(l.lastActivity === undefined
          ? {}
          : { lastActivity: Math.max(row?.lastModified ?? 0, l.lastActivity) }),
        // Only a chat with a process has tasks.
        ...(l.live && (l.runningTasks ?? 0) > 0 ? { runningTasks: l.runningTasks } : {}),
        ...(l.live && l.loop ? { loop: true } : {}),
        ...(l.live && (l.backgroundAgents ?? 0) > 0
          ? { backgroundAgents: l.backgroundAgents }
          : {}),
      };
      summary.sortAt = row?.sortAt ?? sortAts.get(l.sessionId) ?? summary.lastActivity;
      flag(summary, turns);
      out.set(l.sessionId, { indexed: row !== undefined, summary });
    }
    for (const e of ext) {
      const row = rows.get(e.sessionId);
      const base = this.base(e.sessionId, e.cwd, row, e.name);
      const summary: ChatSummary = {
        ...base,
        status: externalStatus(e),
        external: externalInfo(e),
        lastActivity: Math.max(row?.lastModified ?? 0, e.startedAt) || base.lastActivity,
        ...(e.waitingFor === undefined ? {} : { waitingFor: e.waitingFor }),
      };
      summary.sortAt = row?.sortAt ?? sortAts.get(e.sessionId) ?? summary.lastActivity;
      flag(summary, turns);
      out.set(e.sessionId, { indexed: row !== undefined, summary });
    }
    return out;
  }

  private base(
    sessionId: string,
    cwd: string,
    row: SessionRow | undefined,
    title: string | undefined,
  ): ChatSummary {
    if (row) return fromRow(row);
    const { pinned, ...meta } = this.db.metaOf(sessionId);
    return {
      sessionId,
      // Threadgarden's own titles (v1.2 C1); an external session's name is Claude Code's.
      title: titleFor({ ...meta, sdkTitle: title }),
      projectId: this.projectIdOf(sessionId, cwd),
      cwd,
      status: 'unknown',
      preview: '',
      lastActivity: this.now(),
      pinned,
      live: false,
      external: null,
      unread: false,
      ...bucketFields(meta),
    };
  }

  /**
   * The Needs you place (v1.1): chats waiting on the user (display order),
   * then unread chats and (v1.2) chats back from hold, most recent turn end
   * or return first. Such chats the host and the poller do not hold come from
   * the index; unknown ids are left out. Every bucket counts: an archived chat
   * that waits on the user stays here, even a pid-less background one.
   */
  private needsYouList(overlay: Map<string, Entry>, turns: Turns, order: ListOrder): ChatSummary[] {
    const waiting = [...overlay.values()]
      .map((e) => e.summary)
      .filter((s) => s.status === 'needsYou')
      .sort(order === 'stable' ? compareChats : compareChatsByStatus);
    const backs = this.db.backFromHold();
    if (turns.size === 0 && backs.size === 0) return waiting;
    const since = new Map(turns);
    for (const [id, at] of backs) since.set(id, Math.max(at, since.get(id) ?? at));
    for (const id of this.db.inactiveAgents()) since.delete(id);
    const missing = [...since.keys()].filter((id) => !overlay.has(id) && !this.isAway(id));
    const rows = new Map(
      missing.length === 0
        ? []
        : this.db
            .listSessions({ ids: missing }, missing.length, undefined)
            .items.map((r) => [r.sessionId, r]),
    );
    const recent = [...since].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const flagged = recent.flatMap(([id]) => {
      const o = overlay.get(id);
      if (o) return o.summary.unread || o.summary.backFromHold ? [o.summary] : [];
      const row = rows.get(id);
      return row ? [fromRow(row, turns.has(id))] : [];
    });
    if (order === 'status') return [...waiting, ...flagged];
    // Machines' lists merge on `sortAt`: a chat back from hold counts from its return.
    for (const s of flagged) s.sortAt = Math.max(sidebarTime(s), backs.get(s.sessionId) ?? 0);
    return [...waiting, ...flagged.sort(compareChats)];
  }

  /** The overlay rows that belong to `place`, in display order. */
  private overlayFor(
    place: Place,
    overlay: Map<string, Entry>,
    hidden: string[],
    order: ListOrder,
  ): ChatSummary[] {
    const picked = [...overlay.values()]
      .map((e) => e.summary)
      .filter((s) => {
        switch (place.kind) {
          case 'needsYou':
            return s.status === 'needsYou';
          case 'running':
            return isRunning(s);
          default:
            return this.inPlace(place, s.projectId, s.bucket, hidden);
        }
      });
    return picked.sort(order === 'stable' ? compareChats : compareChatsByStatus);
  }

  /**
   * Whether a chat of `projectId` in `bucket` belongs to a bucket place or a
   * project (the same rule `dbFilter` puts in SQL).
   */
  private inPlace(place: Place, projectId: string, bucket: Bucket, hidden: string[]): boolean {
    if (place.kind === 'project' && projectId !== place.projectId) return false;
    if (place.kind !== 'project' && hidden.includes(projectId)) return false;
    return bucketsOf(place)?.includes(bucket) ?? true;
  }

  /** The index rows of a project or bucket place, except the overlay's `excludeIds`. */
  private dbFilter(
    place: Place,
    excludeIds: string[],
    hidden: string[],
    nesting: Nesting | undefined,
  ): SessionFilter {
    const buckets = bucketsOf(place);
    return {
      ...(place.kind === 'project'
        ? { projectId: place.projectId }
        : { excludeProjectIds: hidden }),
      ...(buckets ? { buckets } : {}),
      excludeIds: [...excludeIds, ...this.db.inactiveAgents()],
      ...(nesting ? { withoutNested: nesting.unindexed } : {}),
    };
  }

  /**
   * What a query keeps: titles and project names (substring, from the cached
   * corpus) plus full-text content hits (at most `CONTENT_HIT_CAP`; queries
   * under 3 characters have no content hits).
   */
  private matcher(q: string, snap: Snapshot): Keep {
    const needle = q.toLowerCase();
    const fts = new Set(this.db.searchFts(q, CONTENT_HIT_CAP).map((h) => h.sessionId));
    for (const id of this.db.inactiveAgents())
      if (fts.has(id)) fts.add(this.db.agentPair(id)!.activeId);
    return (id, title, projectId) =>
      title.toLowerCase().includes(needle) ||
      (snap.names.get(projectId) ?? '').toLowerCase().includes(needle) ||
      fts.has(id);
  }

  /**
   * A query's page in the `status` order, with the same rules as `statusPage`:
   * overlay on the first page, then corpus rows by keyset.
   */
  private statusSearch(
    place: Place,
    keep: Keep,
    snap: Snapshot,
    limit: number,
    cursor: string | undefined,
    nesting: Nesting | undefined,
  ): Page {
    const turns = this.db.unreadTurns();
    const first = cursor === undefined;
    const overlay = first ? (nesting?.overlay ?? this.overlay(turns)) : new Map<string, Entry>();
    if (place.kind === 'needsYou') {
      const all = first ? this.needsYouList(overlay, turns, 'status') : [];
      return { items: all.filter((s) => keep(s.sessionId, s.title, s.projectId)) };
    }
    const over = first
      ? this.overlayFor(place, overlay, snap.hidden, 'status').filter((s) =>
          keep(s.sessionId, s.title, s.projectId),
        )
      : [];
    if (place.kind === 'running') return { items: over };

    const page = decodeCursor(cursor, 'q');
    const excluded = new Set(first ? overlay.keys() : page.ids);
    const after = page.key ? parseKey(page.key) : undefined;
    const ids: string[] = [];
    let more = false;
    for (const r of snap.rows) {
      if (
        after &&
        !(r.lastActivity < after.at || (r.lastActivity === after.at && r.sessionId > after.id))
      ) {
        continue;
      }
      if (excluded.has(r.sessionId)) continue;
      if (!this.inPlace(place, r.projectId, r.bucket, snap.hidden)) continue;
      if (!keep(r.sessionId, r.title, r.projectId)) continue;
      if (ids.length === limit) {
        more = true;
        break;
      }
      ids.push(r.sessionId);
    }
    const found = new Map(
      this.db.listSessions({ ids }, ids.length || 1, undefined).items.map((r) => [r.sessionId, r]),
    );
    const rows = ids.flatMap((id) => {
      const r = found.get(id);
      return r ? [r] : [];
    });
    const items = [...over, ...rows.map((r) => fromRow(r, turns.has(r.sessionId)))];
    const last = rows.at(-1);
    return more && last
      ? {
          items,
          nextCursor: encodeCursor('q', [...excluded], `${last.lastModified}:${last.sessionId}`),
        }
      : { items };
  }
}
