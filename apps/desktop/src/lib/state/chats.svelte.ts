import { foldChecklist, messagePreview, type Checklist } from '@threadgarden/protocol';
import { agentTurns } from './agent-turns';
import { peerBlockId, teamTimeline, type TeamTimelineBlock } from './team-timeline';
import { seedTeam, teamKey, type TeamSeed } from './agent-team.svelte';
import { isCodexChat } from '../runtime';
import { newChatSessionId } from './refs';
import {
  AWAY_ERROR,
  type ChatHeaderInfo,
  type ImageRef,
  type Params,
  type ChatItem,
  type ChatItemsEvent,
  type ChatStatus,
  type ChatStatusEvent,
  type ChatSummary,
  type ChatTask,
  type ChatTasksEvent,
  type ContinuationLinks,
  type MovePeer,
  type QueuedMessage,
  type Result,
  type PromptSuggestion,
  type ReturnedMessage,
  type ShellRun,
  type ShellSize,
  type ShellView,
  type EventData,
} from '@threadgarden/protocol';
import { SvelteMap } from 'svelte/reactivity';
import { RequestError, type ClientStatus } from '../service/client';
import { quietly, type Api } from './api';
import { copiedAtOf } from './copy-api';
import { ShellOutput } from './shell-output';

export const OPEN_TAIL = 200;
export const OLDER_PAGE = 200;
/** "Load whole chat": items per request, and how many are gathered before the list shows them. */
export const WHOLE_PAGE = 1000;
const WHOLE_SHOWN_AT = 5000;

type ChatEvent = ChatItemsEvent | ChatStatusEvent | ChatTasksEvent;
export type ModelInfo = Result<'chat.models'>[number];
export type ResumeCheck = Result<'chat.resumeCheck'>;
export type RespondParams = Omit<Params<'chat.respond'>, 'sessionId'>;
/** How the user answered a request in this window (the item's state cannot say "always"). */
export type Decision = {
  decision: RespondParams['decision'];
  /** The answers given to an AskUserQuestion form. */
  answers?: Record<string, string>;
};

/** Statuses with a Claude process behind them: header controls apply live. */
export const LIVE_STATUSES: readonly ChatStatus[] = ['needsYou', 'working', 'idle'];

/**
 * What the message list remembers about a chat across tab switches (plain data,
 * not reactive): measured row heights and where the user was scrolled.
 */
export type ListMemory = {
  heights: Map<string, number>;
  stick: boolean;
  anchor: { key: string; delta: number } | null;
  /** Turns: each turn's own scroll box, by turn key (pruned to the turns there are). */
  turnScroll?: Map<string, TurnScroll>;
  /**
   * Turns: the turn key each row key was last shown under. A turn keeps its key
   * when an older page adds its prompt or earlier replies, or a reply streams in.
   */
  turnKeys?: Map<string, string>;
  /** Turns: the finished tasks whose summary is open, by row key. */
  openTasks?: Set<string>;
};

/**
 * Where a Turns box is scrolled: following its newest reply (`stick`), or the
 * reply at its top and how far past it (as the list's own anchor).
 */
export type TurnScroll = { stick: boolean; anchor: { key: string; delta: number } | null };
type Schedule = (cb: () => void) => void;
export type ChatsOptions = { schedule?: Schedule };

/** A task that has finished: it keeps its final status and stops counting time. */
export const taskEnded = (t: ChatTask): boolean =>
  t.endedAt !== undefined ||
  t.status === 'completed' ||
  t.status === 'failed' ||
  t.status === 'stopped';

/** A task that is doing work now (the "N running" badge): running, pending, or an unknown status that has not ended. */
export const taskRunning = (t: ChatTask): boolean =>
  t.status === 'running' ||
  t.status === 'pending' ||
  (t.status === 'unknown' && t.endedAt === undefined);

/** How many of `tasks` are running. */
export const runningTasks = (tasks: readonly ChatTask[]): number =>
  tasks.reduce((n, t) => (taskRunning(t) ? n + 1 : n), 0);

/** A new chat's title until its machine names it: its first line, as the service makes it. */
const titleFrom = (text: string): string => {
  text = messagePreview(text);
  const line = text
    .split('\n')
    .find((l) => l.trim())
    ?.trim();
  if (!line) return 'Chat';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

const draftKey = (sessionId: string, requestId: string): string => `${sessionId}\n${requestId}`;

/**
 * Whether a kept card draft has the shape of the card's own fresh one: the
 * same fields, of the same kinds, lists as long. The same request id can come
 * back as another request (a Codex chat resumed under a new app-server counts
 * its ids from 1 again), which a draft of the old one must not fill.
 */
const sameShape = (kept: object, fresh: object): boolean => {
  const k = kept as Record<string, unknown>;
  const f = fresh as Record<string, unknown>;
  const keys = Object.keys(f);
  return (
    keys.length === Object.keys(k).length &&
    keys.every((key) => {
      const a = k[key];
      const b = f[key];
      if (Array.isArray(b)) return Array.isArray(a) && a.length === b.length;
      return !Array.isArray(a) && typeof a === typeof b && (a === null) === (b === null);
    })
  );
};

/**
 * The wait before a chat on screen whose `chat.open` timed out is opened
 * again; it doubles with each timeout in a row, up to `OPEN_RETRY_MAX_MS`.
 */
export const OPEN_RETRY_MIN_MS = 5_000;
const OPEN_RETRY_MAX_MS = 60_000;

/** How long a message whose answer was lost (a drop, a timeout) is asked for again. */
export const SEND_RETRY_MS = 120_000;

/**
 * What became of `api`'s link after a send was refused for a drop: `open` at
 * its next open; `gone` once it will not open again (closed, incompatible)
 * or, for a send that never left (`unsent`), once it no longer reads `open`
 * (the drop outlasted its grace); `late` once `deadline` has passed.
 */
const afterDrop = (
  api: Api,
  deadline: number,
  unsent: boolean,
): Promise<'open' | 'gone' | 'late'> =>
  new Promise((resolve) => {
    const gone = (s: ClientStatus): boolean =>
      s === 'closed' || s === 'incompatible' || (unsent && s !== 'open');
    if (gone(api.status)) return resolve('gone');
    const end = (r: 'open' | 'gone' | 'late'): void => {
      clearTimeout(timer);
      offOpen();
      offStatus();
      resolve(r);
    };
    const timer = setTimeout(() => end('late'), Math.max(0, deadline - Date.now()));
    const offOpen = api.onOpen(() => end('open'));
    const offStatus = api.onStatus((s) => {
      if (gone(s)) end('gone');
    });
  });

/**
 * `chat.send` with its `messageId`, asked again after a lost answer. On a weak
 * network a message can arrive while its answer is lost to a drop or a
 * timeout; given up then, it would stay in the composer although Claude got
 * it. A send with an id the machine already took changes nothing (protocol
 * 11), so it is asked again with the same id once the link answers, until
 * `SEND_RETRY_MS`. Only what was asked of the link itself: one that went to
 * an away machine's copy was queued there under an id of its own.
 *
 * A link whose drop is still within its grace reads `open` but takes nothing:
 * a send refused then never left (`unsent`). It goes once the link is back,
 * or, once the drop outlasts the grace, as any send to a link that is not open
 * does (an away machine's copy queues it; otherwise it fails), never waiting
 * as one that may have arrived.
 */
const sendSurely = async (
  api: Api,
  p: Params<'chat.send'> & { messageId: string },
): Promise<Result<'chat.send'>> => {
  const deadline = Date.now() + SEND_RETRY_MS;
  for (;;) {
    const viaLink = api.status === 'open';
    try {
      return await api.request('chat.send', p);
    } catch (err) {
      const lost =
        err instanceof RequestError && (err.code === 'DISCONNECTED' || err.code === 'TIMEOUT');
      if (!lost || !viaLink || Date.now() >= deadline) throw err;
      // Timed out: asked again at once (the same id waits on the first try's
      // work there, or is answered as taken).
      if (err.code === 'TIMEOUT') continue;
      // Down: asked again once it is back. One that never left also goes when
      // the link is declared gone, as a send to a link that is not open.
      const next = await afterDrop(api, deadline, err.unsent);
      if (next === 'late' || (next === 'gone' && !err.unsent)) throw err;
    }
  }
};

/** Upserts `incoming` into `items` by id: known ids are replaced in place, new ids are appended. */
export const upsertItems = (items: ChatItem[], incoming: ChatItem[]): ChatItem[] => {
  const next = items.slice();
  const index = new Map<string, number>();
  next.forEach((it, i) => index.set(it.id, i));
  for (const it of incoming) {
    const at = index.get(it.id);
    if (at === undefined) {
      index.set(it.id, next.length);
      next.push(it);
    } else {
      next[at] = it;
    }
  }
  return next;
};

/** One open chat. Items use `$state.raw`: the array is replaced once per frame, never mutated. */
export class ChatState {
  items = $state.raw<ChatItem[]>([]);
  summary = $state.raw<ChatSummary | null>(null);
  peer = $state.raw<ChatState | null>(null);
  switchTarget: string | null = null;
  private turns = $derived(
    this.peer ? agentTurns(this, this.peer, this.summary?.agentPair?.firstId) : undefined,
  );
  conversationItems = $derived(this.turns?.items ?? this.items);
  providers = $derived(this.turns?.providers);
  header = $state.raw<ChatHeaderInfo>({});
  status = $state<ChatStatus>('unknown');
  waitingFor = $state<string | undefined>(undefined);
  seq = $state(0);
  hasMore = $state(false);
  moreTurns = $derived(this.hasMore || !!this.peer?.hasMore);
  /** Consecutive chat.open timeouts control the retry delay. */
  openTimeouts = 0;
  loaded = $state(false);
  /** True while `chat.since` is in flight: live events are buffered until it is merged. */
  resyncing = $state(false);
  loadingOlder = $state(false);
  olderRequest: Promise<void> | null = null;
  /** The size of the saved history on disk; null from an older service. */
  historyBytes = $state<number | null>(null);
  /** "Load whole chat" is under way: the part of the history read so far (0 to 1), once known. */
  whole = $state.raw<{ done: number | null } | null>(null);
  wholeStopped = false;
  error = $state<string | null>(null);
  /** `chat.models` for this chat; null until loaded. */
  models = $state.raw<ModelInfo[] | null>(null);
  modelsFromLive = $state(false);
  /**
   * The chat's SDK tasks (subagents, background shells, monitors) as the
   * service last sent them (`chat.open`, then every `chat.tasks` event replaces
   * the list). Empty for chats Threadgarden does not run.
   */
  tasks = $state.raw<ChatTask[]>([]);
  conversationTasks = $derived(this.peer ? [...this.tasks, ...this.peer.tasks] : this.tasks);
  /**
   * The agent's to-do list as `chat.open` folded it from the whole history;
   * null from an older service or for a chat that never made one.
   */
  checklistBase = $state.raw<Checklist | null>(null);
  /** That list with the items held here (the tail, older pages, live ones) folded on top. */
  checklist = $derived(foldChecklist(this.checklistBase, this.items));
  promptSuggestion = $state.raw<PromptSuggestion | null>(null);
  /** Kept across composer remounts and replay so a dismissed prediction stays dismissed. */
  dismissedSuggestionId: string | null = null;

  dismissSuggestion = (): void => {
    this.dismissedSuggestionId = this.promptSuggestion?.id ?? this.dismissedSuggestionId;
    this.promptSuggestion = null;
  };
  /**
   * Where the chat went when it was moved away (protocol 9): this copy is
   * read-only. Null for a chat that is here.
   */
  movedTo = $state.raw<MovePeer | null>(null);
  /**
   * When the copy this chat was read from was made, while its machine is away
   * (away machine spec); null for a chat read from the machine itself.
   */
  copiedAt = $state<number | null>(null);
  /**
   * A new chat whose first message still waits on this device for its machine
   * (away machine spec): the machine hasn't made it yet, so there is nothing to
   * read, from the machine or the copy. It is read from the machine once the
   * message has gone out (`ChatsState.made`).
   */
  fromQueue = $state(false);
  /** The chat's `!` command, running or the last one that ended (protocol 13); null when none. */
  shell = $state.raw<ShellRun | null>(null);
  /** The shown command's output; replaced for each run (a plain field: the terminal listens to it). */
  shellOutput = new ShellOutput();
  /** A `shell.get` is in flight (one read at a time). */
  shellSyncing = false;
  /** Ids of the runs this chat has shown: late news of one that was replaced is ignored. */
  knownRuns = new Set<string>();
  /** One session's tasks and its own running command. */
  ownRunning = $derived(
    runningTasks(this.tasks) + (this.shell && this.shell.state !== 'ended' ? 1 : 0),
  );
  /** The shared conversation has one badge for both members. */
  running = $derived(this.ownRunning + (this.peer?.ownRunning ?? 0));
  /** Message list geometry, kept while the chat is resident. */
  view: ListMemory = { heights: new Map(), stick: true, anchor: null };
  /** The same for Turns, a list of its own. */
  conciseView: ListMemory = { heights: new Map(), stick: true, anchor: null };
  /** Bumped by `stickToBottom`: a shown message list jumps to the bottom (v1.1 §5). */
  stickRequests = $state(0);

  /**
   * True while a Claude process runs this chat (header pickers apply live).
   * A copy shows the status it last had, but nothing runs it here and now;
   * a chat only in the queue has no process yet.
   */
  get live(): boolean {
    return this.copiedAt === null && !this.fromQueue && LIVE_STATUSES.includes(this.status);
  }

  /**
   * True while Threadgarden's own process runs this chat: messages go straight to it.
   * Otherwise (history, paused, failed, external) sending resumes the session
   * and needs the resume-safety check first (spec §4.4).
   */
  get ownedLive(): boolean {
    return this.live && !this.summary?.external;
  }

  /** Answers given here, by request id (shows "Always allowed" / the chosen answers). */
  readonly decisions = new SvelteMap<string, Decision>();
  /**
   * Messages sent while Claude was working that it has not read yet, as the
   * service last listed them (`chat.open`, then every `chat.status`). Each
   * joins `items` where Claude reads it.
   */
  queuedMessages = $state.raw<QueuedMessage[]>([]);

  /** Requests outside the initial page. An older page or a live answer supersedes them by id. */
  pendingBeforeTail = $state.raw<ChatItem[]>([]);
  pendingRequests = $derived.by(() => {
    const items = this.pendingBeforeTail.length
      ? upsertItems(
          this.pendingBeforeTail,
          this.items.filter((i) => i.kind === 'permissionRequest'),
        )
      : this.items;
    return items.filter((i) => i.kind === 'permissionRequest' && i.state === 'pending');
  });

  /** Events that arrived while `chat.open` was in flight. */
  buffered: ChatEvent[] = [];
  /** `chat.items` events received but not yet applied (applied once per frame). */
  queued: ChatItemsEvent[] = [];

  /** The chats this one continued from and in, on its machine (protocol 16). */
  continuationLinks = $state<ContinuationLinks>({ to: [] });
  /** The chat a Continue in … not yet confirmed as done goes to (reused by a retry); null when none. */
  continuationTarget: string | null = null;

  constructor(readonly sessionId: string) {}
}

/**
 * Summary fields that differ only in what the open chat and its tab do not
 * show (last activity, preview): a re-indexed chat is not re-rendered for them.
 */
const NOT_SHOWN = new Set(['lastActivity', 'preview']);
const sameShown = (a: ChatSummary, b: ChatSummary): boolean => {
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (!NOT_SHOWN.has(k) && JSON.stringify(x[k]) !== JSON.stringify(y[k])) return false;
  }
  return true;
};

const defaultSchedule: Schedule = (cb) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => cb());
  else setTimeout(cb, 16);
};

/** Chat (the conversation), Turns (each turn condensed) or Timeline. */
export type ChatViewMode = 'conversation' | 'concise' | 'timeline';

export class ChatsState {
  readonly byId = new SvelteMap<string, ChatState>();
  /**
   * Summaries of open tabs whose chat is not loaded yet (restored tabs in the
   * background): enough for the tab's title and status, kept current by
   * `chat.status` events. A chat is loaded only when its tab is first shown.
   */
  private readonly peeks = new SvelteMap<string, ChatSummary>();
  private readonly peeking = new Set<string>();
  /** Chats whose `chat.open` is in flight. */
  private readonly opening = new Set<string>();
  /**
   * Chats whose open failed because the client was not connected, or timed out:
   * opened again by the next `sync` (a scope syncs on every open of its
   * client). A relay client's first open is no reconnect, so `resync` would not
   * catch them.
   */
  private readonly offline = new Set<string>();
  /** The open tabs' chats, as the last `sync` named them. */
  private wanted = new Set<string>();
  /** Those on screen, as the last `sync` named them. */
  private shown = new Set<string>();
  /** Chats a reconnect has yet to catch up (`resync`). */
  private readonly behind = new Set<ChatState>();
  /**
   * Chats shown as Turns or their Timeline instead of the conversation,
   * remembered for this run of the app. Per chat: switching one does not
   * change the others, and a chat opens as Chat unless it was switched.
   */
  private readonly views = new SvelteMap<string, Exclude<ChatViewMode, 'conversation'>>();

  /**
   * What the user chose and typed in waiting requests' cards, by chat and
   * request id, until the answer went: a card shown again (its machine back
   * from a drop, Chat and Turns switched, the tab closed and opened) goes on
   * where they were. Each is a `$state` object the card reads and writes.
   * Dropped once the request is no longer pending, however it ended
   * (`dropEnded`): its id may be used again.
   */
  private readonly requestDrafts = new Map<string, object>();

  /** Drops the drafts of the requests among `items` that ended (answered anywhere, cancelled). */
  private dropEnded = (sessionId: string, items: readonly ChatItem[]): void => {
    if (this.requestDrafts.size === 0) return;
    for (const i of items) {
      if (i.kind === 'permissionRequest' && i.state !== 'pending') {
        this.requestDrafts.delete(draftKey(sessionId, i.requestId));
      }
    }
  };

  private api: Api | null = null;
  private schedule: Schedule = defaultSchedule;
  private flushScheduled = false;

  init = (api: Api, opts: ChatsOptions = {}): void => {
    this.api = api;
    if (opts.schedule) this.schedule = opts.schedule;
    api.on('chat.items', (e) => this.onItems(e));
    api.on('chat.status', (e) => this.onStatus(e));
    api.on('chat.tasks', (e) => this.onTasks(e));
    api.on('shell.run', (e) => this.onShellRun(e));
    api.on('shell.output', (e) => this.onShellOutput(e));
    // Protocol 16: a continuation started from or into an open chat (here or on another device).
    api.on('chat.continuation', (e) => {
      const chat = this.byId.get(e.sessionId);
      if (chat) chat.continuationLinks = e.links;
    });
    // v1.2: the bucket (and hold) of an open chat shows in its header.
    api.on('sessions.changed', (e) => this.refreshSummaries(e.sessionIds));
    api.onReconnect(() => this.resync());
  };

  private readonly staleSummaries = new Set<string>();
  private refreshing = false;

  /**
   * Re-reads the summaries of the open chats among `sessionIds` (title,
   * bucket, hold, unread). Overlapping calls coalesce into one trailing read.
   */
  private refreshSummaries = (sessionIds: readonly string[]): void => {
    for (const id of sessionIds) {
      if (this.byId.get(id)?.summary || this.peeks.has(id)) this.staleSummaries.add(id);
    }
    // Renaming or deleting a coordinator also changes the link in open children.
    const changed = new Set(sessionIds);
    for (const [id, chat] of this.byId) {
      const parent = chat.summary?.threadOf;
      if (parent && changed.has(parent.coordinatorId)) this.staleSummaries.add(id);
    }
    if (this.refreshing || this.staleSummaries.size === 0) return;
    const api = this.api;
    if (!api) return;
    this.refreshing = true;
    void (async () => {
      try {
        while (this.staleSummaries.size > 0) {
          const ids = [...this.staleSummaries];
          this.staleSummaries.clear();
          const { items } = await api.request('sessions.summaries', { sessionIds: ids });
          for (const s of items) {
            const chat = this.byId.get(s.sessionId);
            if (chat?.summary) {
              if (!sameShown(chat.summary, s)) {
                chat.summary = s;
                if (s.agentPair && !chat.peer && !this.opening.has(s.agentPair.peerId))
                  quietly(this.open(s.agentPair.peerId));
                if (!s.agentPair) chat.peer = null;
              }
            } else {
              const peek = this.peeks.get(s.sessionId);
              if (peek && !sameShown(peek, s)) this.peeks.set(s.sessionId, s);
            }
          }
        }
      } catch {
        // The next change (or reopening the chat) reads them again.
        this.staleSummaries.clear();
      } finally {
        this.refreshing = false;
      }
    })();
  };

  get = (sessionId: string): ChatState | undefined => this.byId.get(sessionId);

  /**
   * Both sessions of a team share one tab. Read the pair from the visible
   * side: a peer whose first open timed out has no summary of its own yet.
   */
  private onScreen = (): Set<string> => {
    const ids = new Set(this.shown);
    for (const id of this.shown) {
      const peer = this.byId.get(id)?.summary?.agentPair?.peerId;
      if (peer && this.byId.has(peer)) ids.add(peer);
    }
    return ids;
  };

  /**
   * Follows the open tabs: the chats on screen (the active one, or those side
   * by side) are opened (and stay resident while their tabs are open, so
   * switching back is instant); background tabs that were never shown are not
   * read at all, only summarised; closed tabs are dropped. Restoring ten big
   * chats at launch must not mean ten full transcript reads.
   */
  sync = (sessionIds: readonly string[], shown: readonly string[]): void => {
    const wanted = new Set(sessionIds);
    for (const id of sessionIds) {
      const pair = this.byId.get(id)?.summary?.agentPair;
      if (pair) wanted.add(pair.peerId);
    }
    this.wanted = wanted;
    this.shown = new Set(shown);
    for (const id of [...this.byId.keys()]) if (!wanted.has(id)) this.drop(id);
    for (const id of [...this.peeks.keys()]) if (!wanted.has(id)) this.peeks.delete(id);
    for (const id of [...this.offline]) if (!wanted.has(id)) this.offline.delete(id);
    for (const id of this.onScreen()) {
      if (
        wanted.has(id) &&
        (!this.byId.has(id) ||
          ((this.offline.has(id) || this.copiedLinkOpen(id)) && !this.opening.has(id)))
      ) {
        quietly(this.open(id));
      }
      const chat = this.byId.get(id);
      if (chat && this.behind.has(chat)) quietly(this.catchUp(chat));
    }
    const unseen = [...wanted].filter(
      (id) => !this.byId.has(id) && !this.peeks.has(id) && !this.peeking.has(id),
    );
    if (unseen.length > 0) quietly(this.peek(unseen));
  };

  /** Read from the copy, and its machine is connected now: read it from the machine. */
  private copiedLinkOpen = (sessionId: string): boolean =>
    this.api?.status === 'open' && (this.byId.get(sessionId)?.copiedAt ?? null) !== null;

  /** The tab-bar summary of an open chat that is not loaded (yet). */
  summaryOf = (sessionId: string): ChatSummary | undefined => this.peeks.get(sessionId);

  drop = (sessionId: string): void => {
    this.byId.delete(sessionId);
    this.peeks.delete(sessionId);
    this.offline.delete(sessionId);
    this.opening.delete(sessionId);
  };

  /** Opens a chat whose `chat.open` timed out again after a while, if it is still on screen then. */
  private openLater = (chat: ChatState): void => {
    const id = chat.sessionId;
    const wait = Math.min(OPEN_RETRY_MAX_MS, OPEN_RETRY_MIN_MS * 2 ** chat.openTimeouts++);
    setTimeout(() => {
      const waits = this.byId.get(id) === chat && this.offline.has(id);
      if (waits && this.onScreen().has(id)) quietly(this.open(id));
    }, wait);
  };

  private peek = async (sessionIds: string[]): Promise<void> => {
    const api = this.api;
    if (!api) return;
    const live = api.status === 'open';
    for (const id of sessionIds) this.peeking.add(id);
    try {
      const { items } = await api.request('sessions.summaries', { sessionIds });
      for (const s of items) {
        // Loaded or closed meanwhile: the chat itself (or nothing) is the source now.
        if (this.peeking.has(s.sessionId) && !this.byId.has(s.sessionId)) {
          this.peeks.set(s.sessionId, s);
        }
      }
    } finally {
      for (const id of sessionIds) this.peeking.delete(id);
      // Asked of the copy, and the machine connected meanwhile: ask the machine.
      if (!live && api.status === 'open') {
        const again = sessionIds.filter((id) => this.wanted.has(id) && !this.byId.has(id));
        if (again.length > 0) quietly(this.peek(again));
      }
    }
  };

  /** Loads the tail of a chat; events arriving meanwhile are buffered and merged by seq. */
  open = async (sessionId: string, o: { made?: boolean } = {}): Promise<void> => {
    const api = this.api;
    if (!api) return;
    let chat = this.byId.get(sessionId);
    if (!chat) {
      chat = new ChatState(sessionId);
      this.byId.set(sessionId, chat);
    }
    chat.error = null;
    this.offline.delete(sessionId);
    this.opening.add(sessionId);
    let again = false;
    try {
      const r = await api.request('chat.open', { sessionId, tail: OPEN_TAIL });
      if (this.byId.get(sessionId) !== chat) return; // dropped meanwhile
      chat.copiedAt = copiedAtOf(r);
      chat.fromQueue = false;
      // The machine connected while the copy was read: the machine's own chat wins.
      again = chat.copiedAt !== null && api.status === 'open';
      chat.items = r.items;
      chat.pendingBeforeTail = r.pendingBeforeTail ?? [];
      chat.checklistBase = r.checklist ?? null;
      this.dropEnded(sessionId, r.items);
      chat.summary = r.summary;
      chat.header = r.header;
      chat.status = r.summary.status;
      if (!chat.ownedLive) chat.modelsFromLive = false;
      chat.waitingFor = r.summary.waitingFor;
      chat.hasMore = r.hasMore;
      chat.historyBytes = r.historyBytes ?? null;
      // An older service has no task tracking: no tasks.
      chat.tasks = Array.isArray(r.tasks) ? r.tasks : [];
      chat.promptSuggestion =
        r.promptSuggestion?.id === chat.dismissedSuggestionId ? null : (r.promptSuggestion ?? null);
      // One that predates the queue list shows a queued message in the transcript at once.
      chat.queuedMessages = r.queued ?? [];
      chat.movedTo = r.movedTo ?? null;
      chat.continuationLinks = r.continuationLinks ?? { to: [] };
      this.applyShellView(chat, r.shell ?? null);
      chat.seq = r.seq;
      chat.loaded = true;
      chat.openTimeouts = 0;
      // Queued items at or below the snapshot are already part of it; applying a stale
      // version after a newer one would revert it.
      chat.queued = chat.queued.filter((e) => e.seq > r.seq);
      const buffered = chat.buffered.sort((a, b) => a.seq - b.seq);
      chat.buffered = [];
      for (const e of buffered) this.dispatch(chat, e);
      const pair = r.summary.agentPair;
      if (pair && pair.peerId !== sessionId && chat.copiedAt === null) {
        const id = pair.peerId;
        if (!this.byId.has(id) && !this.opening.has(id)) await this.open(id);
        const peer = this.byId.get(id);
        if (peer && peer.summary?.agentPair?.peerId === sessionId) {
          chat.peer = peer;
          peer.peer = chat;
        }
      }
    } catch (err) {
      // A chat only in the queue isn't on the machine yet: it stays as it is
      // until its first message has gone out. After that (`made`), a failure is
      // one like any first open's.
      if (this.byId.get(sessionId) === chat && chat.fromQueue && o.made) {
        chat.fromQueue = false;
        chat.loaded = false;
      }
      if (this.byId.get(sessionId) === chat && !chat.fromQueue) {
        chat.error = err instanceof Error ? err.message : String(err);
        // Not connected, or away with no copy of it: opened once the machine is
        // (at once, when it connected while the copy was being read).
        if (err instanceof RequestError && err.code === AWAY_ERROR && api.status === 'open') {
          again = true;
        } else if (
          err instanceof RequestError &&
          (err.code === 'DISCONNECTED' || err.code === AWAY_ERROR || err.code === 'TIMEOUT')
        ) {
          this.offline.add(sessionId);
          if (err.code === 'TIMEOUT') this.openLater(chat);
        }
      }
    } finally {
      if (this.byId.get(sessionId) === chat) this.opening.delete(sessionId);
    }
    if (again) await this.open(sessionId);
  };

  /** How chat `sessionId` is shown: its conversation (the default), Turns or its Timeline. */
  viewOf = (sessionId: string): ChatViewMode => this.views.get(sessionId) ?? 'conversation';

  setView = (sessionId: string, view: ChatViewMode): void => {
    if (view === 'conversation') this.views.delete(sessionId);
    else this.views.set(sessionId, view);
  };

  /** The peer session each team chat's Timeline also read, to close it with the chat. */
  private timelinePeers = new Map<string, string>();

  /** A team chat's Timeline shows both agents: its peer session is read too. */
  timeline = async (
    sessionId: string,
  ): Promise<{ blocks: TeamTimelineBlock[]; pending?: true }> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    const api = this.api;
    const peer = this.byId.get(sessionId)?.peer?.sessionId;
    if (!peer) return api.request('chat.timeline', { sessionId });
    this.timelinePeers.set(sessionId, peer);
    const [own, theirs] = await Promise.all([
      api.request('chat.timeline', { sessionId }),
      api.request('chat.timeline', { sessionId: peer }),
    ]);
    return teamTimeline({ sessionId, ...own }, { sessionId: peer, ...theirs });
  };

  /**
   * The chat's Timeline is no longer shown: the machine drops its waiting reads
   * (its peer's too). Best effort: a machine without the method (METHOD_NOT_FOUND)
   * lets them lapse.
   */
  timelineClose = (sessionId: string): void => {
    const peer = this.timelinePeers.get(sessionId);
    this.timelinePeers.delete(sessionId);
    if (!this.api) return;
    quietly(this.api.request('chat.timelineClose', { sessionId }));
    if (peer) quietly(this.api.request('chat.timelineClose', { sessionId: peer }));
  };

  /** A block's messages, from the session it came from (`teamTimeline`). */
  timelineDetail = async (
    sessionId: string,
    blockId: string,
    offset = 0,
  ): Promise<Result<'chat.timelineDetail'>> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    const own = peerBlockId(blockId);
    const peer = own === undefined ? undefined : this.timelinePeers.get(sessionId);
    if (own !== undefined && peer)
      return this.api.request('chat.timelineDetail', { sessionId: peer, blockId: own, offset });
    return this.api.request('chat.timelineDetail', { sessionId, blockId, offset });
  };

  loadOlder = async (sessionId: string): Promise<void> => {
    const peer = this.byId.get(sessionId)?.peer;
    await Promise.all([
      this.loadNativeOlder(sessionId),
      peer ? this.loadNativeOlder(peer.sessionId) : undefined,
    ]);
  };

  private loadNativeOlder = async (sessionId: string): Promise<void> => {
    const chat = this.byId.get(sessionId);
    if (chat?.olderRequest) return chat.olderRequest;
    const api = this.api;
    const first = chat?.items[0];
    if (!api || !chat || !first || !chat.hasMore) return;
    chat.loadingOlder = true;
    // List pagination and composer recall may need the same page concurrently.
    chat.olderRequest = Promise.resolve().then(async () => {
      try {
        const r = await api.request('chat.older', {
          sessionId,
          beforeItemId: first.id,
          limit: OLDER_PAGE,
        });
        if (!this.startsAt(sessionId, chat, first.id)) return;
        this.prepend(chat, r.items);
        chat.hasMore = r.hasMore;
      } catch (err) {
        chat.error = err instanceof Error ? err.message : String(err);
      } finally {
        chat.loadingOlder = false;
        chat.olderRequest = null;
      }
    });
    return chat.olderRequest;
  };

  /** The chat is still held and starts where it did: a reload meanwhile gave it a new start. */
  private startsAt = (sessionId: string, chat: ChatState, firstId: string): boolean =>
    this.byId.get(sessionId) === chat && chat.items[0]?.id === firstId;

  private prepend = (chat: ChatState, older: ChatItem[]): void => {
    const known = new Set(chat.items.map((i) => i.id));
    chat.items = [...older.filter((i) => !known.has(i.id)), ...chat.items];
  };

  /**
   * Loads everything before what is shown, to the chat's first message. What was
   * read is kept when it is stopped (`stopWhole`) or fails.
   */
  loadWhole = async (sessionId: string): Promise<void> => {
    const peer = this.byId.get(sessionId)?.peer;
    await Promise.all([
      this.loadNativeWhole(sessionId),
      peer ? this.loadNativeWhole(peer.sessionId) : undefined,
    ]);
  };

  stopWhole = (sessionId: string): void => {
    const chat = this.byId.get(sessionId);
    for (const c of [chat, chat?.peer]) if (c?.whole) c.wholeStopped = true;
  };

  private loadNativeWhole = async (sessionId: string): Promise<void> => {
    const chat = this.byId.get(sessionId);
    const api = this.api;
    if (!api || !chat || chat.whole) return;
    chat.wholeStopped = false;
    chat.whole = { done: null };
    await chat.olderRequest;
    let first = chat.items[0]?.id;
    if (first === undefined || !chat.hasMore || !this.startsAt(sessionId, chat, first)) {
      chat.whole = null;
      return;
    }
    // Scrolling and composer recall wait for this instead of asking for pages of their own.
    chat.loadingOlder = true;
    chat.olderRequest = Promise.resolve().then(async () => {
      let pages: ChatItem[][] = [];
      let gathered = 0;
      let hasMore = true;
      /** Shows what was gathered; false when the chat was reloaded meanwhile. */
      const show = (): boolean => {
        if (first === undefined || !this.startsAt(sessionId, chat, first)) return false;
        this.prepend(chat, pages.reverse().flat());
        chat.hasMore = hasMore;
        first = chat.items[0]?.id;
        pages = [];
        gathered = 0;
        return true;
      };
      let before = first;
      try {
        while (hasMore && !chat.wholeStopped && before !== undefined) {
          const r = await api.request('chat.older', {
            sessionId,
            beforeItemId: before,
            limit: WHOLE_PAGE,
          });
          if (first === undefined || !this.startsAt(sessionId, chat, first)) return;
          hasMore = r.hasMore && r.items.length > 0;
          pages.push(r.items);
          gathered += r.items.length;
          before = r.items[0]?.id ?? before;
          if (r.leftBytes !== undefined && chat.historyBytes)
            chat.whole = { done: Math.min(1, Math.max(0, 1 - r.leftBytes / chat.historyBytes)) };
          if (gathered >= WHOLE_SHOWN_AT && !show()) return;
        }
        show();
      } catch (err) {
        show();
        if (this.byId.get(sessionId) === chat)
          chat.error = err instanceof Error ? err.message : String(err);
      } finally {
        chat.whole = null;
        chat.loadingOlder = false;
        chat.olderRequest = null;
      }
    });
    return chat.olderRequest;
  };

  /** Refresh a remembered list once the chat can report its own models. */
  loadModels = async (sessionId: string): Promise<void> => {
    const chat = this.byId.get(sessionId);
    if (!this.api || !chat) return;
    const live = chat.ownedLive;
    const models = await this.api.request('chat.models', { sessionId });
    if (this.byId.get(sessionId) !== chat || live !== chat.ownedLive) return;
    chat.models = models;
    chat.modelsFromLive = live;
  };

  /** Starts a chat's Claude Code process without sending a message (MCP dialog's Wake the chat). */
  wake = async (sessionId: string): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request('chat.wake', { sessionId });
  };

  /** Stops one background task (Activity panel); its `stopped` status arrives as `chat.tasks`. */
  stopTask = async (sessionId: string, taskId: string): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request('chat.stopTask', { sessionId, taskId });
  };

  /** Changes a header setting of a live chat; the header shows the new value once applied. */
  private setHeader = async (
    method: 'chat.setModel' | 'chat.setEffort' | 'chat.setPermissionMode',
    field: 'model' | 'effort' | 'permissionMode',
    sessionId: string,
    value: string,
  ): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request(method, { sessionId, value });
    const chat = this.byId.get(sessionId);
    if (!chat) return;
    const resetEffort =
      field === 'model' &&
      !chat.ownedLive &&
      isCodexChat(sessionId) &&
      !chat.models
        ?.find((m) => m.value === value)
        ?.supportedEffortLevels?.includes(chat.header.effort ?? '');
    // A picked level names itself: no "No effort"/"Custom" state may outlive it.
    chat.header = {
      ...chat.header,
      [field]: value,
      ...(resetEffort ? { effort: '', effortState: 'default' } : {}),
      ...(field === 'effort' ? { effortState: '' } : {}),
    };
  };

  setModel = (sessionId: string, value: string): Promise<void> =>
    this.setHeader('chat.setModel', 'model', sessionId, value);

  setEffort = (sessionId: string, value: string): Promise<void> =>
    this.setHeader('chat.setEffort', 'effort', sessionId, value);

  setPermissionMode = (sessionId: string, value: string): Promise<void> =>
    this.setHeader('chat.setPermissionMode', 'permissionMode', sessionId, value);

  /**
   * Scrolls the chat's messages to the bottom and follows new output again, even
   * if the user had scrolled up (v1.1 §5: sending, or answering a request that
   * resumes work). Scrolling up afterwards pauses following as usual.
   */
  stickToBottom = (sessionId: string): void => {
    const chat = this.byId.get(sessionId);
    if (!chat) return;
    chat.view.stick = true;
    chat.view.anchor = null;
    chat.conciseView.stick = true;
    chat.conciseView.anchor = null;
    chat.stickRequests += 1;
  };

  /**
   * Sends a message; resolves to whether the service queued it behind the
   * running turn (it then shows in `queuedMessages` until Claude reads it).
   */
  send = async (sessionId: string, text: string, images?: ImageRef[]): Promise<boolean> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    this.stickToBottom(sessionId);
    const r = await sendSurely(this.api, {
      sessionId,
      text,
      ...(images?.length ? { images } : {}),
      messageId: crypto.randomUUID(),
    });
    return r.queued;
  };

  /**
   * Takes a queued message back before Claude reads it (to remove or edit it):
   * its text and images. Rejects (`NOT_QUEUED`) once Claude has taken it up.
   */
  withdraw = async (sessionId: string, messageId: string): Promise<ReturnedMessage> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    return this.api.request('chat.withdraw', { sessionId, messageId });
  };

  switchAgent = async (sessionId: string, interrupt = false): Promise<string> => {
    const source = this.byId.get(sessionId);
    if (!source || !this.api || this.api.status !== 'open')
      throw new Error('Connect to this chat’s machine before switching agents.');
    source.switchTarget =
      source.summary?.agentPair?.peerId ??
      source.switchTarget ??
      newChatSessionId(isCodexChat(sessionId) ? undefined : 'codex:default');
    const result = await this.api.request('chat.switchAgent', {
      sessionId,
      targetSessionId: source.switchTarget,
      interrupt,
    });
    source.switchTarget = null;
    const target = result.sessionId;
    if (source.summary)
      source.summary = {
        ...source.summary,
        agentPair: {
          peerId: target,
          activeId: target,
          firstId: source.summary.agentPair?.firstId ?? sessionId,
        },
      };
    const existing = this.byId.get(target);
    if (existing?.summary)
      existing.summary = {
        ...existing.summary,
        agentPair: {
          peerId: sessionId,
          activeId: target,
          firstId: source.summary?.agentPair?.firstId ?? sessionId,
        },
      };
    if ((!existing || !existing.loaded) && !this.opening.has(target)) await this.open(target);
    return target;
  };

  /** A confirmed, same-machine handoff; never queue it while the service is offline. */
  continueWith = async (sessionId: string, targetSessionId: string): Promise<string> => {
    if (!this.api || this.api.status !== 'open')
      throw new Error("Connect to this chat's machine before continuing with another agent");
    const result = await this.api.request('chat.continue', {
      sessionId,
      targetSessionId,
      stopSource: true,
    });
    const source = this.byId.get(sessionId);
    if (source?.continuationTarget === targetSessionId) source.continuationTarget = null;
    if (source && !source.continuationLinks.to.includes(result.sessionId))
      source.continuationLinks = {
        ...source.continuationLinks,
        to: [...source.continuationLinks.to, result.sessionId],
      };
    return result.sessionId;
  };

  /** Starts a chat in `cwd` with its first message; resolves to the new chat's id. */
  create = async (p: Params<'chat.create'>): Promise<string> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    const params = { ...p };
    if (!params.images?.length) delete params.images;
    // Its machine is away: the message waits on this device (the copy API's
    // `away.queue`). The chat's id is chosen here, so the machine makes it under
    // the same one and its tab never changes.
    const queued = this.api.status !== 'open';
    if (queued) params.sessionId ??= newChatSessionId(params.model);
    const { sessionId } = await this.api.request('chat.create', params);
    if (queued) this.waitingNew(sessionId, params);
    // A new chat's list starts at the bottom anyway; this covers one already resident.
    this.stickToBottom(sessionId);
    return sessionId;
  };

  /**
   * A new Claude + Codex team (`chat.createTeam`), opened on its lead. Never
   * queued for a machine that isn't connected. The team's settings are seeded
   * first, so its controls show them as soon as the chat opens.
   */
  createTeam = async (
    p: Params<'chat.createTeam'>,
    machineId: string,
    seed: TeamSeed,
  ): Promise<string> => {
    if (this.api?.status !== 'open') throw new Error('Connect to this machine to start a team.');
    seedTeam(teamKey(machineId, p.claude.sessionId, p.codex.sessionId), seed);
    const { sessionId } = await this.api.request('chat.createTeam', p);
    this.stickToBottom(sessionId);
    await this.open(sessionId);
    return sessionId;
  };

  /**
   * A new chat whose first message waits on this device: shown at once, with
   * nothing read from anywhere, until the machine has made it (`made`). Also
   * for a tab restored for such a chat, from its row in the queue.
   */
  waitingNew = (sessionId: string, first: { cwd: string; text: string }): void => {
    const known = this.byId.get(sessionId);
    if (known?.loaded && !known.fromQueue) return;
    const chat = known ?? new ChatState(sessionId);
    chat.fromQueue = true;
    chat.error = null;
    chat.items = [];
    chat.summary = {
      sessionId,
      title: titleFrom(first.text),
      projectId: '',
      cwd: first.cwd,
      status: 'idle',
      preview: first.text,
      lastActivity: Date.now(),
      pinned: false,
      live: false,
      external: null,
      unread: false,
      bucket: 'active',
      backFromHold: false,
    };
    chat.status = 'idle';
    chat.loaded = true;
    this.byId.set(sessionId, chat);
    this.peeks.delete(sessionId);
    // Asking now would only be answered "not there yet".
    this.offline.delete(sessionId);
  };

  /** A chat only in the queue went out to its machine, which is connected: read it from there. */
  made = (sessionId: string): void => {
    if (this.byId.get(sessionId)?.fromQueue && this.api?.status === 'open') {
      quietly(this.open(sessionId, { made: true }));
    }
  };

  /** Stops the current turn (Stop button / Esc). */
  interrupt = async (sessionId: string): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request('chat.interrupt', { sessionId });
  };

  /** Answers a permission request, question or plan approval. */
  respond = async (
    sessionId: string,
    p: RespondParams,
    answers?: Record<string, string>,
  ): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    this.stickToBottom(sessionId);
    try {
      await this.api.request('chat.respond', { sessionId, ...p });
    } catch (error) {
      // The other device may have answered, or only our acknowledgement was lost.
      // Refresh a pending proposal before allowing a retry. Never resend it automatically.
      const chat = this.byId.get(sessionId);
      if (
        p.requestId.startsWith('threads-') &&
        this.api.status === 'open' &&
        !this.opening.has(sessionId) &&
        !chat?.resyncing &&
        chat?.pendingRequests.some(
          (item) => item.kind === 'permissionRequest' && item.requestId === p.requestId,
        )
      ) {
        // Buffer the winner's event while refreshing, as on a gap in chat.since.
        chat.loaded = false;
        await this.open(sessionId);
      }
      throw error;
    }
    this.requestDrafts.delete(draftKey(sessionId, p.requestId));
    this.byId
      .get(sessionId)
      ?.decisions.set(p.requestId, { decision: p.decision, ...(answers ? { answers } : {}) });
  };

  /**
   * The kept answers of request `requestId` in the chat (`requestDrafts`);
   * `init` makes them the first time, and again for kept ones of another
   * shape (`sameShape`).
   */
  requestDraft = <T extends object>(sessionId: string, requestId: string, init: () => T): T => {
    const key = draftKey(sessionId, requestId);
    const kept = this.requestDrafts.get(key);
    const fresh = init();
    if (kept && sameShape(kept, fresh)) return kept as T;
    const draft = $state(fresh);
    this.requestDrafts.set(key, draft);
    return draft;
  };

  /** Whether this chat may be resumed here (spec §4.4). */
  resumeCheck = async (sessionId: string): Promise<ResumeCheck> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    return this.api.request('chat.resumeCheck', { sessionId });
  };

  /** Ends the chat's Claude process (the chat stays open as history). */
  end = async (sessionId: string): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request('chat.end', { sessionId });
  };

  /** Stops a background session that Claude Code's own background service runs (`claude stop <id>`). */
  stopExternal = async (sessionId: string): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request('external.stop', { sessionId });
  };

  /** Forks the chat up to (and including) a user message; resolves to the new chat's id. */
  fork = async (sessionId: string, upToItemId: string): Promise<string> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    const r = await this.api.request('chat.fork', { sessionId, upToItemId });
    return r.sessionId;
  };

  /** Uses this chat scope's service; summary events refresh the title after success. */
  regenerateTitle = async (
    sessionId: string,
    apply?: boolean,
  ): Promise<{ title: string; changed: boolean }> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    return this.api.request('chat.regenerateTitle', {
      sessionId,
      ...(apply === undefined ? {} : { apply }),
    });
  };

  /** The terminal command that continues this chat (`claude --resume <id>` or `claude attach`). */
  resumeCommand = async (sessionId: string): Promise<string> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    return (await this.api.request('chat.resumeCommand', { sessionId })).command;
  };

  /**
   * After a reconnect: catches every resident chat up. Those on screen go
   * first, the others one at a time after them (or once shown, `sync`): after a
   * night's sleep each may have a lot to read, and on a slow link all at once
   * would hold up the chat the user looks at, and what they send.
   */
  resync = async (): Promise<void> => {
    if (!this.api) return;
    this.refreshSummaries([...this.byId.keys()]);
    for (const chat of this.byId.values()) {
      this.behind.add(chat);
      // Applied before its turn, a live event would hide what was missed before it.
      if (chat.loaded && !chat.fromQueue && chat.copiedAt === null) chat.resyncing = true;
    }
    const shown = this.onScreen();
    const first = [...this.behind].filter((chat) => shown.has(chat.sessionId));
    await Promise.all(first.map(this.catchUp));
    for (const chat of this.behind) await this.catchUp(chat);
  };

  /** Catches one chat up from its last seq; `GAP` falls back to a fresh open. */
  private catchUp = async (chat: ChatState): Promise<void> => {
    this.behind.delete(chat);
    const api = this.api;
    // Its tab was closed meanwhile.
    if (!api || this.byId.get(chat.sessionId) !== chat) return;
    // An open already under way (e.g. started by a sync on this open) brings it
    // in; a chat read from the copy has no log here to catch up from, and
    // one only in the queue is read once its first message went out (`made`).
    if (chat.fromQueue) return;
    if (!chat.loaded || chat.copiedAt !== null) {
      return this.opening.has(chat.sessionId) ? undefined : this.open(chat.sessionId);
    }
    chat.resyncing = true;
    try {
      const r = await api.request('chat.since', { sessionId: chat.sessionId, seq: chat.seq });
      if (this.byId.get(chat.sessionId) !== chat) return;
      for (const e of [...r.events].sort((a, b) => a.seq - b.seq)) this.apply(chat, e);
      chat.seq = Math.max(chat.seq, r.seq);
      // Live events that arrived meanwhile follow the merged history.
      chat.resyncing = false;
      const buffered = chat.buffered.sort((a, b) => a.seq - b.seq);
      chat.buffered = [];
      for (const e of buffered) this.dispatch(chat, e);
      this.flush();
      // A command may have started, or its output moved on, while we were away.
      if (chat.live || (chat.shell && chat.shell.state !== 'ended')) {
        await this.syncShell(chat);
      }
    } catch (err) {
      chat.resyncing = false;
      // (AWAY: the link was given up before this chat's turn came.)
      if (err instanceof RequestError && (err.code === 'DISCONNECTED' || err.code === AWAY_ERROR)) {
        // The next reconnect resyncs from chat.seq; buffered events would leave a hole.
        chat.buffered = [];
        return;
      }
      // GAP (or anything unexpected): the log cannot help, start over from the tail
      // (open() merges the buffered live events above its snapshot).
      chat.loaded = false;
      await this.open(chat.sessionId);
    } finally {
      chat.resyncing = false;
    }
  };

  /** Makes `view` (the service's command and scrollback, or none) the chat's. */
  private applyShellView = (chat: ChatState, view: ShellView | null): void => {
    if (!view) {
      chat.shell = null;
      chat.shellOutput = new ShellOutput();
      return;
    }
    if (chat.shell?.runId !== view.run.runId) {
      // A view of an older run must not replace a newer one.
      if (chat.shell && view.run.startedAt < chat.shell.startedAt) return;
      chat.shellOutput = new ShellOutput();
    }
    chat.knownRuns.add(view.run.runId);
    chat.shell = view.run;
    chat.shellOutput.reset(view.output, view.offset);
  };

  /** Reads the chat's command and scrollback again (after a gap or a reconnect); one read at a time. */
  private syncShell = async (chat: ChatState): Promise<void> => {
    if (!this.api || chat.shellSyncing) return;
    chat.shellSyncing = true;
    try {
      const { view } = await this.api.request('shell.get', { sessionId: chat.sessionId });
      if (this.byId.get(chat.sessionId) === chat) this.applyShellView(chat, view);
    } catch {
      // The next gap or reconnect reads it again.
    } finally {
      chat.shellSyncing = false;
    }
  };

  /** A command started or changed; a different run replaces the shown one and its output. */
  private setShellRun = (chat: ChatState, run: ShellRun): void => {
    if (chat.shell?.runId !== run.runId) {
      // An older run's late news must not replace a newer one.
      if (chat.shell && run.startedAt < chat.shell.startedAt) {
        chat.knownRuns.add(run.runId);
        return;
      }
      chat.shellOutput = new ShellOutput();
    } else if (chat.shell?.state === 'ended' && run.state !== 'ended') {
      // A late `shell.start` reply must not bring an ended run back to life.
      return;
    }
    chat.knownRuns.add(run.runId);
    chat.shell = run;
  };

  private onShellRun = (run: EventData<'shell.run'>): void => {
    const chat = this.byId.get(run.sessionId);
    if (chat) this.setShellRun(chat, run);
  };

  private onShellOutput = (e: EventData<'shell.output'>): void => {
    const chat = this.byId.get(e.sessionId);
    if (!chat) return;
    if (chat.shell?.runId !== e.runId) {
      if (chat.knownRuns.has(e.runId)) return;
      // A run we haven't been told about (started while away, or elsewhere): load it.
      quietly(this.syncShell(chat));
      return;
    }
    if (chat.shellOutput.push(e.offset, e.data) === 'gap') quietly(this.syncShell(chat));
  };

  /** Runs `command` (a `!` line) in the chat's folder; the terminal is `size` big. */
  startCommand = async (sessionId: string, command: string, size: ShellSize): Promise<ShellRun> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    const run = await this.api.request('shell.start', { sessionId, command, ...size });
    const chat = this.byId.get(sessionId);
    if (chat) this.setShellRun(chat, run);
    return run;
  };

  /** Keystrokes for the running command (a password too: it goes nowhere else). */
  commandInput = async (runId: string, data: string): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request('shell.input', { runId, data });
  };

  commandResize = async (runId: string, size: ShellSize): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request('shell.resize', { runId, ...size });
  };

  commandStop = async (runId: string): Promise<void> => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    await this.api.request('shell.stop', { runId });
  };

  private onItems = (e: ChatItemsEvent): void => {
    const chat = this.byId.get(e.sessionId);
    if (chat) this.dispatch(chat, e);
  };

  private onTasks = (e: ChatTasksEvent): void => {
    const chat = this.byId.get(e.sessionId);
    if (chat) this.dispatch(chat, e);
  };

  private onStatus = (e: ChatStatusEvent): void => {
    const chat = this.byId.get(e.sessionId);
    if (chat) {
      this.dispatch(chat, e);
      return;
    }
    const peek = this.peeks.get(e.sessionId);
    if (peek) {
      const next: ChatSummary = { ...peek, status: e.status };
      if (LIVE_STATUSES.includes(e.status)) {
        next.external = null;
        next.live = true;
      }
      if (e.waitingFor === undefined) delete next.waitingFor;
      else next.waitingFor = e.waitingFor;
      this.peeks.set(e.sessionId, next);
    }
  };

  /** Routes one event; events at or below the chat's seq are duplicates and ignored. */
  private dispatch = (chat: ChatState, e: ChatEvent): void => {
    if (!chat.loaded || chat.resyncing) {
      chat.buffered.push(e);
      return;
    }
    this.apply(chat, e);
  };

  private apply = (chat: ChatState, e: ChatEvent): void => {
    if (e.seq <= chat.seq) return;
    chat.seq = e.seq;
    if ('items' in e) {
      chat.queued.push(e);
      this.scheduleFlush();
    } else if ('tasks' in e) {
      chat.tasks = e.tasks;
    } else {
      chat.status = e.status;
      if (!chat.ownedLive) chat.modelsFromLive = false;
      // These events come from the service's owned LiveSession. A pre-takeover
      // summary may still call it external until the next history refresh.
      if (LIVE_STATUSES.includes(e.status) && chat.summary?.external) {
        chat.summary = { ...chat.summary, external: null, live: true, status: e.status };
      }
      chat.promptSuggestion =
        e.status === 'idle' && e.promptSuggestion?.id !== chat.dismissedSuggestionId
          ? (e.promptSuggestion ?? null)
          : null;
      chat.waitingFor = e.waitingFor;
      const queued = e.queued ?? [];
      // A message leaving the queue joined the items just before this event: show
      // them now, not a frame later, so it never vanishes for a frame.
      if (queued.length < chat.queuedMessages.length && chat.queued.length > 0) this.flush();
      chat.queuedMessages = queued;
      if (e.header) chat.header = { ...chat.header, ...e.header };
    }
  };

  private scheduleFlush = (): void => {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.schedule(() => this.flush());
  };

  /** Applies everything queued, one array replacement per chat. */
  flush = (): void => {
    this.flushScheduled = false;
    for (const chat of this.byId.values()) {
      if (chat.queued.length === 0) continue;
      const incoming = chat.queued.flatMap((e) => e.items);
      chat.queued = [];
      chat.items = upsertItems(chat.items, incoming);
      this.dropEnded(chat.sessionId, incoming);
    }
  };
}

export const chats = new ChatsState();
