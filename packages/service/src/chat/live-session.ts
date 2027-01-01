/**
 * One Threadgarden chat while its Claude Code process exists (§4.3): sends and
 * queues user input, runs the permission / question / plan flow through the
 * SDK's `canUseTool`, derives the chat status (§6.2) and header, and emits
 * sequenced `chat.items` / `chat.status` / `chat.tasks` events through a
 * per-session `EventLog` so reconnecting clients can replay (§4.5).
 *
 * Session id: `create` picks a UUID and passes it to the SDK (`sessionId`
 * start option), so the id is known synchronously, before `system/init`.
 *
 * Error boundary (§7): the message pump catches everything; a crashed or
 * vanished process marks only this chat `failed`.
 *
 * Streaming coalescing: the normalizer re-emits the whole accumulated text on
 * every delta, so `chat.items` emission is throttled per session to at most
 * one event per `ITEMS_COALESCE_MS` (leading + trailing edge). Buffered items
 * are merged by id (latest version wins) and flushed before any `chat.status`
 * event, snapshot or replay, so event order is preserved. Each emitted batch
 * is exactly what the log stores, so `since(seq)` replays without gaps or
 * duplicates.
 *
 * Tasks (v1.1 §2): the SDK's task lifecycle messages are folded by a
 * `TaskTracker` into the chat's task list, published as `chat.tasks` (the full
 * list) with the same throttle as `chat.items` and only when it changed. The
 * list belongs to the current process: it is emptied when the process ends.
 *
 * Messages sent while Claude works (docs/architecture.md, "Messages sent while
 * Claude works"): Claude Code reads such a message at the running turn's next
 * step, or when the turn ends, and reports that with a `command_lifecycle`
 * frame. Until then the message is *queued*: listed in `chat.status`, outside
 * the transcript; when Claude takes it up it joins the transcript there, as in
 * the terminal and in the chat's history. Until then the user can take it back
 * (`withdraw`); one Claude will never read (Stop cancelled it, the process
 * ended) is given back (`onReturned`, `messagesReturned`), as the terminal puts
 * queued messages back into its input.
 *
 * `!` commands: the chat runs one at a time in its own PTY (`PtyRun`). The run
 * belongs to the chat: ending, pausing or losing the process kills it, and a run
 * ended that way is not appended. A finished run's command and output go to
 * Claude Code as the CLI's own entries with `shouldQuery: false`: no turn, no
 * status change, no queue. Each such message makes Claude Code answer with a
 * `system/init` and an empty `result` (`num_turns` 0), which are not a turn either.
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  PermissionModeSchema,
  SHELL_ERRORS,
  unwrapPastes,
  type ChatHeaderInfo,
  type ChatItem,
  type ChatPermissionMode,
  type ChatStatus,
  type ChatTask,
  type CodexGoalAction,
  type CodexGoalResult,
  type CodexCatalogKind,
  type CodexCatalogResult,
  withoutTeamInstructions,
  type EventMsg,
  type PromptSuggestion,
  type QueuedMessage,
  type ReturnedMessage,
  type ShellRun,
  type ShellView,
  type ThreadEfforts,
} from '@threadgarden/protocol';
import type {
  AccountInfo,
  AgentAdapter,
  AgentSession,
  CanUseTool,
  McpControls,
  Effort,
  EffortReading,
  HistoryRevision,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  ModelInfo,
  SDKMessage,
  SlashCommand,
  SDKUserMessage,
  SessionStore,
  StartOptions,
} from '../sdk/adapter.js';
import { startupFailureMessage, type StartupFailureMessage } from '../sdk/startup-failure.js';
import { ServiceError } from '../server/router.js';
import { isCodexModel, isCodexSession } from '../sdk/providers.js';
import { isMcpStatusMessage } from '../mcp/state.js';
import type { PtyFactory } from '../shell/pty.js';
import { PtyRun, type ShellRunEnd } from '../shell/run.js';
import type { ShellLine } from '../shell/shell-line.js';
import { ECHOES, bashEntry } from '../shell/terminal-text.js';
import { EventLog, type ChatEvent, type ChatEventDraft } from './event-log.js';
import { Normalizer, deriveStatus, type PushResult } from './normalize.js';
import { ScheduleTracker, type ScheduleChange } from './schedule.js';
import type { TimelineObservation } from './timeline-activity.js';
import { TaskTracker, agentRunning, runningCount, taskEnded, taskRunning } from './tasks.js';
import type { ThreadgardenContext } from './tg-tools.js';
import { processToolName } from './process-tools.js';
import {
  approvedPlan,
  declinedPlan,
  PROPOSE_THREADS,
  type ThreadApproval,
  type ThreadGuard,
} from './thread-tools.js';
import type { ProcessGuard } from '../processes/agent.js';

/** Threadgarden's record of which sessions have a live process (Task 6 backs it with the db). */
export interface LiveRegistry {
  markLive(sessionId: string, cwd: string): void;
  markEnded(sessionId: string): void;
  listLive(): { sessionId: string; cwd: string }[];
}

/** What a chat tells about its `/loop` timers and scheduled prompts, and asks (`Loops`). */
export type LoopHooks = {
  changed: (sessionId: string, change: ScheduleChange) => void;
  started: (sessionId: string) => void;
  crashed: (sessionId: string) => void;
  /** `inProcess`: the process holds a timer. */
  pending: (sessionId: string, inProcess: boolean) => boolean;
  /** The chat has a loop, also one that can't run now. */
  has: (sessionId: string) => boolean;
  /** The process about to start can have timers that may not run: it asks `mayRun`. */
  guards: (sessionId: string) => boolean;
  mayRun: (sessionId: string, prompt: string) => boolean;
};

/** Injected timer functions so throttling and reclaim are testable without real waits. */
export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

/** Node timers; intervals are unref'd (housekeeping never keeps the process alive). */
export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
  setInterval: (fn, ms) => setInterval(fn, ms).unref(),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
};

export type UserInput = {
  agentContext?: string;
  /** Called once when the agent will never read the message: `agentContext` was lost with it. */
  onUnread?: () => void;
  text: string;
  /** Written by the service, not the user: never given back to their draft (`onAutomaticReturned`). */
  automatic?: true;
  /** `number`: the image's `[Image #N]` tag in `text`, when it has one. */
  images?: { mediaType: string; dataBase64: string; number?: number }[];
};

export type PermissionDecision = {
  decision: 'allow' | 'allowAlways' | 'deny';
  reason?: string;
  suggestionIndex?: number;
  /** Replaces the tool input (e.g. AskUserQuestion answers); passed through as-is. */
  updatedInput?: unknown;
};

/** What the user chose for this chat; carried over when the host resumes it. */
export type SessionChoices = {
  model?: string;
  effort?: Effort;
  permissionMode?: PermissionMode;
};

export type LiveSessionDeps = {
  adapter: AgentAdapter;
  registry: LiveRegistry;
  claudePath: string;
  env: Record<string, string | undefined>;
  /** The "Suggest my next reply" setting when the session was created or resumed; default off. */
  promptSuggestions?: boolean;
  /** Event sink (the WebSocket broadcast). Must not throw; a throw is ignored. */
  emit(e: EventMsg): void;
  now(): number;
  timers?: Timers;
  /** Title and project name for the `needsYou` notification; defaults to first message / cwd basename. */
  describe?: (sessionId: string, cwd: string) => { title?: string; projectName?: string };
  /**
   * Receives failures of injected dependencies (registry, describe) and of the
   * message pump, which are contained so they never crash the service (§7).
   * Default: `console.error`. Must not throw; a throw is ignored.
   */
  onError?: (err: unknown, context: string) => void;
  // ── v1.1 T2 ──
  /**
   * A turn ended (a `result` that is not a startup failure and leaves no
   * queued user input, Ruling R28), at `at`; called
   * after the status changed and before `chatFinished` is emitted. A throw is
   * reported through `onError`. `ok`: the `result` was a success (not an error,
   * a limit or a failed sign-in). `yourTurn`: the chat is the user's now;
   * false while its end waits for the chat's agents (`onYourTurn` follows).
   */
  onTurnEnded?: (sessionId: string, at: number, ok: boolean, yourTurn: boolean) => void;
  /**
   * The wait for its agents of the turn that ended at `at` is over (they are
   * done, or the process was closed between turns): the chat is the user's.
   * Called before `chatFinished` is emitted. A throw is reported.
   */
  onYourTurn?: (sessionId: string, at: number) => void;
  /**
   * The turn the user (or the service) interrupted is over, and nothing queued
   * follows it: `onTurnEnded` does not tell of it. A throw is reported.
   */
  onTurnStopped?: (sessionId: string) => void;
  /**
   * The user sent a message (queued or not), at `at`: the chat moves up the
   * sidebar. Streamed output never calls it. A throw is reported.
   */
  onUserMessage?: (sessionId: string, at: number) => void;
  /**
   * Entries went to Claude Code without a turn (a `!` command and its output),
   * so the chat has a transcript now. A throw is reported.
   */
  onAppended?: (sessionId: string) => void;
  /**
   * The chat started waiting on the user (a permission request or a
   * question), at `at`: a handoff, which moves it up like a turn that ended.
   * A throw is reported.
   */
  onNeedsYou?: (sessionId: string, at: number) => void;
  /**
   * Ruling R29: the number of running background tasks changed (published
   * with the `chat.tasks` event that changed it), or a `!` command started or
   * ended; `count` includes a running command. A throw is reported and
   * changes nothing.
   */
  onRunningTasks?: (sessionId: string, count: number) => void;
  /**
   * The chat did something (a message sent, an SDK message received); called
   * very often while a reply streams, so it must be cheap. A throw is reported.
   */
  onActivity?: (sessionId: string) => void;
  // ── v1.3 B: usage limits ──
  /** A `rate_limit_event` arrived (its `rate_limit_info`, unparsed). A throw is reported. */
  onRateLimit?: (sessionId: string, info: unknown) => void;
  /** The session's `accountInfo()` answer (the current session only). A throw is reported. */
  onAccount?: (info: AccountInfo, sessionId?: string) => void;
  /** An assistant message carried the API error `rate_limit` (the turn was refused). */
  onLimitError?: (sessionId: string) => void;
  /** Assistant output, including streaming response starts, for reconciling a previous API refusal. */
  onAssistantMessage?: (sessionId: string, message: unknown) => void;
  /**
   * Every SDK message of the process, with the chat's folder, before anything
   * else looks at it (files in a chat snapshot a file an edit call is about
   * to change). Must be cheap; a throw is reported.
   */
  onMessage?: (sessionId: string, cwd: string, m: SDKMessage) => void;
  /**
   * A `result` arrived (every turn end, before `onTurnEnded`); `stopped`: the user
   * pressed Stop; `own`: it names messages sent by Threadgarden that it answers, so no
   * timer of the process started the turn; `worked`: the model answered, without an
   * error. A throw is reported.
   */
  onTurnResult?: (
    sessionId: string,
    turn: { stopped: boolean; own: boolean; worked: boolean },
  ) => void;
  /** Keeps the chat's `/loop` timers, and carries them on in its next process (`Loops`). */
  loops?: LoopHooks;
  /**
   * A `result` reported the context window's size, for the API model of the
   * last reply when known: remembered so the header can show the context bar
   * of a chat no process runs. A throw is reported.
   */
  onContextWindow?: (sessionId: string, model: string | undefined, tokens: number) => void;
  /** Remembers the effective mode, including changes reported by Claude itself. */
  onPermissionMode?: (sessionId: string, mode: ChatPermissionMode) => void;
  /**
   * The `[Image #N]` number of each image a message was sent with, kept by the
   * message's uuid: the transcript keeps the images but not which tag each is.
   * A throw is reported (from `get`, the message's images stay unnumbered).
   */
  sentImages?: {
    set(sessionId: string, uuid: string, numbers: readonly number[]): void;
    get(uuid: string): readonly number[] | undefined;
  };
  /**
   * Queued messages Claude will never read came back (Stop cancelled them, or
   * the process ended), oldest first; called before `messagesReturned` is
   * emitted, so they are in the saved draft first. A throw is reported.
   */
  onReturned?: (sessionId: string, messages: ReturnedMessage[]) => void;
  /** The same for messages the service wrote (`UserInput.automatic`): none of the user's draft. */
  onAutomaticReturned?: (sessionId: string) => void;
  /**
   * Folders beyond its own a Claude chat's process may read without asking
   * (`additionalDirectories`), asked each time a process starts: a continuation
   * target keeps its history's folder until the history is gone.
   */
  readableDirs?: (sessionId: string) => string[] | undefined;
  /**
   * The paths of the chat's files open in Threadgarden (its connections'
   * `files.watch` sets), for the `threadgarden` tools' `open_tabs`.
   */
  openTabs?: (sessionId: string) => readonly string[];
  /**
   * What else the chat's `threadgarden` tools may use: its folder's Processes
   * panel, its scheduled sends and its threads (`ThreadgardenContext`), asked at each start.
   */
  tgTools?: (
    sessionId: string,
    cwd: string,
  ) => Pick<ThreadgardenContext, 'processes' | 'followUps' | 'threads'>;
  // ── MCP servers ──
  /** A process started (`system/init`): its MCP servers may have changed. A throw is reported. */
  onMcpChange?: (sessionId: string) => void;
  // ── signing in to Claude ──
  /** This machine's own name (default "this machine"), for the "isn't signed in on ‹machine›" line. */
  machineName?: () => string;
  /**
   * A turn failed because Claude Code is not signed in (`false`), or the first
   * turn that worked after such a failure ran (`true`). A throw is reported.
   */
  onLogin?: (sessionId: string, ok: boolean) => void;
  // ── ! commands ──
  /** The PTY and the shell line `!` commands run with; without it a chat has none. */
  shell?: { pty: PtyFactory; line: (command: string) => ShellLine };
};

/**
 * A turn Claude Code refused because it is not signed in, or its sign-in is dead
 * (spike L3): an assistant message with `error: 'authentication_failed'`. The
 * English text differs ("Not logged in", "Failed to authenticate: …") and is not read.
 */
export function isLoginFailure(m: SDKMessage): boolean {
  const x: unknown = m;
  return isRec(x) && x.type === 'assistant' && x.error === 'authentication_failed';
}

/** What Claude Code calls a prompt of the process's own timers (`CronCreate`, `ScheduleWakeup`). */
const TIMER_SOURCES = new Set(['schedule_wakeup', 'loop_wakeup']);

/** The `result` of something that made no request: a command like `/effort`, a blocked prompt. */
const asksNoOne = (m: SDKMessage): boolean => (m as { num_turns?: unknown }).num_turns === 0;

export const defaultOnError = (err: unknown, context: string): void => {
  console.error(`Threadgarden: ${context}:`, err);
};

export type LiveSessionOptions = LiveSessionDeps &
  SessionChoices & {
    /** For `create`: the new session's id (default: a random UUID). */
    sessionId?: string;
    /** An earlier instance's log, so sequence numbers continue across a resume. */
    log?: EventLog;
    /** For `resume`: the store a chat moved here lives in (`move/store.ts`). */
    sessionStore?: SessionStore;
  };

export type LiveSnapshot = {
  items: ChatItem[];
  hasMore: boolean;
  seq: number;
  status: ChatStatus;
  header: ChatHeaderInfo;
  waitingFor?: string;
  /** Tasks of the running process (empty when there is none). */
  tasks: ChatTask[];
  promptSuggestion: PromptSuggestion | null;
  /** Messages sent while Claude worked that it has not read yet, oldest first. */
  queued: QueuedMessage[];
};

/** Why Claude Code refused to start this session (§6.4); `setup` asks for the setup screen. */
export type StartupFailure = StartupFailureMessage & { reason: string; detail?: string };

export const ITEMS_COALESCE_MS = 33;
/**
 * How long after the last agent a finished turn waited for ends, with no
 * turn started, the turn end is announced anyway. Claude Code normally wakes
 * the main thread with the agent's notification at once (the woken turn's
 * `system/init` ends the wait); this only covers an end it starts no turn for.
 */
export const AGENT_WAKE_GRACE_MS = 30_000;
export const DEFAULT_DENY_MESSAGE = 'Denied by user in Threadgarden';
/** What the id of a request about a plan of threads begins with. */
const PLAN_REQUEST = 'threads-';

type PermissionItem = Extract<ChatItem, { kind: 'permissionRequest' }>;
type UserItem = Extract<ChatItem, { kind: 'user' }>;
type Pending = {
  item: PermissionItem;
  suggestions: PermissionUpdate[];
  what: string;
  /** Only a plan raised by threadGuard needs its answer checked before publication. */
  checkPlan?: (input: unknown) => ThreadApproval;
  settle(r: PermissionResult): void;
};
type Rec = Record<string, unknown>;

/**
 * A suggested rule that would switch the session to bypassPermissions. Never offered:
 * bypass is chosen only in the permission mode picker, not by answering a request.
 */
const isBypassSuggestion = (u: unknown): boolean =>
  isRec(u) && u.type === 'setMode' && u.mode === 'bypassPermissions';

const PROVIDERS: Record<string, string> = {
  bedrock: 'Amazon Bedrock',
  vertex: 'Google Vertex AI',
  foundry: 'Microsoft Foundry',
  gateway: 'Gateway',
};

/**
 * The header's authentication label from `accountInfo()` (§5.5; observed
 * shapes in docs/architecture.md). An API key wins: with `ANTHROPIC_API_KEY`
 * set the CLI still reports `tokenSource: "claude.ai"` from the stored login,
 * but the key is what the session runs on. Then a claude.ai login, then a
 * third-party provider.
 */
export const authLabel = (info: AccountInfo): NonNullable<ChatHeaderInfo['auth']> => {
  const keySource = str(info.apiKeySource);
  if (keySource && keySource !== 'none') {
    return {
      kind: 'apiKey',
      label: keySource === 'ANTHROPIC_API_KEY' ? 'API key' : `API key (${keySource})`,
    };
  }
  const plan = str(info.subscriptionType)?.trim();
  if (plan) {
    return {
      kind: 'subscription',
      label: `${plan[0]!.toUpperCase()}${plan.slice(1)} subscription`,
    };
  }
  if (str(info.tokenSource) === 'claude.ai') return { kind: 'subscription', label: 'Subscription' };
  const provider = str(info.apiProvider);
  if (provider && provider !== 'firstParty') {
    return { kind: 'other', label: PROVIDERS[provider] ?? provider };
  }
  return { kind: 'other', label: 'Unknown' };
};

/**
 * Whether a process on this account runs on a claude.ai sign-in: no API key
 * (the header's auth is not `apiKey`) and Anthropic's own API, not a cloud provider.
 */
const onClaudeSignIn = (info: AccountInfo): boolean => {
  const provider = str(info.apiProvider);
  return authLabel(info).kind !== 'apiKey' && (!provider || provider === 'firstParty');
};

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
/** The main thread's `system/init`, which starts each of its turns (not a subagent's). */
const isMainInit = (m: SDKMessage): boolean => {
  const x: unknown = m;
  return isRec(x) && x.type === 'system' && x.subtype === 'init' && !x.parent_tool_use_id;
};
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A turn is (or may be) in progress: new input is queued rather than starting a turn. */
const BUSY: ReadonlySet<ChatStatus> = new Set(['working', 'needsYou', 'unknown']);
/** How Claude Code answers a control request it does not know (as of 2.1.330). */
const UNSUPPORTED_CONTROL = /^Unsupported control request subtype\b/;
/** Failed effort reads in a row after which the CLI counts as unable to answer. */
const EFFORT_READ_ATTEMPTS = 3;
/**
 * Minutes of reply timing kept per item live: with `MAX_OBSERVATIONS` items, the
 * map stays within a few MB (a reply streaming longer keeps its first/last time).
 */
const LIVE_MINUTES = 60;

export class LiveSession {
  private id = '';
  private dir = '';
  private session: AgentSession | null = null;
  /** Cancels the process and thread tool calls of the turn. */
  private guardedCalls = new AbortController();
  private normalizer: Normalizer;
  /**
   * Reply timing, recorded as messages stream in (a few numbers per reply, at
   * most `MAX_OBSERVATIONS` items, `LIVE_MINUTES` minutes each): the transcript is read once while
   * Threadgarden holds the chat, so this is the only record of its live turns.
   * Shared by each process's normalizer, so a restart keeps it.
   */
  private readonly timing = new Map<string, TimelineObservation>();
  private promptSuggestion: PromptSuggestion | null = null;
  /** Only accept the prediction following an uninterrupted result with no queued input. */
  private awaitingSuggestion = false;
  private readonly log: EventLog;
  private readonly timers: Timers;
  private readonly chosen: SessionChoices;
  /** The mode last handed to `onPermissionMode`, so an unchanged one is not written again. */
  private recordedMode: ChatPermissionMode | undefined;
  /** Every item published by this instance, by id, in first-seen order. */
  private readonly items = new Map<string, ChatItem>();
  private readonly pending = new Map<string, Pending>();
  private statusValue: ChatStatus = 'history';
  private headerValue: ChatHeaderInfo = {};
  private automaticEfforts: ThreadEfforts = {};
  /**
   * Bumped by every effort change and runtime report: a `getEffort` read
   * counts only if nothing newer arrived while it was under way.
   */
  private effortRevision = 0;
  /**
   * Picks whose `/effort` command has not run yet, oldest first. A command
   * waits behind the running turn, queued messages and earlier picks, so reads
   * in between still answer an older level: until the last command's
   * `completed` frame or the `result` listing it, a read can only confirm it.
   */
  private effortWait:
    | {
        session: AgentSession;
        commands: { uuid: string; value: string }[];
        /** The chosen effort before the oldest of them, restored when they are cancelled. */
        before: Effort | undefined;
        /**
         * A CLI that reports neither lifecycle frames nor uuids: `result`s still
         * to come before the last command has run, and the queued messages
         * already counted in them.
         */
        results: number;
        counted: Set<string>;
      }
    | undefined;
  /** A session whose CLI does not support `get_settings`: it is not asked again. */
  private effortUnreadable: AgentSession | null = null;
  /** Failed reads in a row, per process; a few in a row count as unsupported. */
  private effortReadFailures: { session: AgentSession; count: number } | null = null;
  /** The session whose first `system/init` was handled; later ones (one per turn) read nothing. */
  private effortReadAtStart: AgentSession | null = null;
  /** Set only by `reclaim`: the history fingerprint the chat's own runtime left. */
  private idleResumeValue: HistoryRevision | undefined;
  private idleSinceValue: number | null = null;
  private lastActivityValue: number | null = null;
  /**
   * Messages sent while Claude was busy that it has not taken up yet, by the
   * uuid they were sent under, oldest first (Ruling R28 counts these): the
   * `user` items they become.
   */
  private readonly waiting = new Map<string, UserItem & { ts: number; delivering?: boolean }>();
  /**
   * A turn ended while a message waited, so the chat stayed working (R28).
   * Ends at the next `result`, or once every message taken up since then has
   * completed without one (`heldOpen`).
   */
  private holding = false;
  /** Messages taken up while `holding` that have not completed yet. */
  private readonly heldOpen = new Set<string>();
  /** Queued messages the user is taking back (`withdraw`): their `cancelled` frame gives nothing back. */
  private readonly withdrawing = new Set<string>();
  /** While a Stop is under way: the queued messages it cancelled, given back once it is done. */
  private stopping: UserItem[] | null = null;
  /**
   * The last message sent while nothing ran, until the runtime takes it up. It
   * shows at once, but Codex may still be preparing its turn (starting up, say):
   * one Stop cancels before then never reached the model and goes back as a
   * queued one does. Its bubble stays: the transcript has no way to drop an item.
   */
  private sentDirect?: UserItem;
  /** `UserInput.onUnread` of the messages that weren't read yet, by message id. */
  private readonly unreadCalls = new Map<string, () => void>();
  /** Messages the service wrote (`UserInput.automatic`). */
  private readonly automatic = new WeakSet<UserItem>();
  /** The one of them that went straight to the agent, until there is a sign that it was read. */
  private unread?: UserItem;
  /**
   * This Claude Code reports when it takes up each message (`command_lifecycle`).
   * Without that (an older CLI) queued messages join the transcript at the
   * next `result`, the turn boundary where such a CLI takes them up.
   */
  private lifecycleFrames = false;
  /** The user stopped the turn in progress from Threadgarden (Stop, Esc): its result is not a finish. */
  private interruptRequested = false;
  private completedTurn: { success: boolean } | undefined;

  get lastCompletedTurn() {
    return this.completedTurn;
  }
  private published = '';
  /**
   * The newest user message or handoff of this run, and whether the next
   * `chat.status` is the first since it rose: only that one carries it as
   * `sortAt`, so a list moves (or refetches for) the chat once per rise and
   * not on every header update of a streaming turn.
   */
  private sortAtValue: number | undefined;
  private sortAtRaised = false;
  private firstText: string | undefined;
  private contextUsed: number | undefined;
  private skillNames: readonly string[] | undefined;
  private startupFailureValue: StartupFailure | undefined;
  private failedOnLoginValue = false;
  /**
   * False once the process's account says it uses an API key or a cloud provider:
   * its `authentication_failed` (a bad key, say) is not a missing sign-in.
   */
  private onSignIn = true;
  /** The process whose account info was requested (once per process, after init). */
  private authAskedOf: AgentSession | null = null;
  private ended: Promise<void> = Promise.resolve();
  private exited: Promise<void> = Promise.resolve();
  // chat.items coalescing
  private readonly buffered = new Map<string, ChatItem>();
  private bufferedReplace = false;
  private flushTimer: unknown = undefined;
  private lastFlushAt = Number.NEGATIVE_INFINITY;
  // chat.tasks coalescing
  private readonly tracker: TaskTracker;
  private readonly schedule: ScheduleTracker;
  private tasksDirty = false;
  private tasksTimer: unknown = undefined;
  private lastTasksFlushAt = Number.NEGATIVE_INFINITY;
  /** The task list last published (JSON), so an unchanged list is not sent again. */
  private publishedTasks = '[]';
  /** How many of the published tasks are running (Ruling R29). */
  private publishedRunning = 0;
  /**
   * The last turn ended while agents ran, so its end waits for them
   * (`resultArrived`): until the next turn starts or ends, Stop, or the grace
   * after the last of them ended (`wakeTimer`, `agentsMayBeDone`).
   */
  private endAwaitsAgents = false;
  /** When the turn that waits for its agents ended. */
  private awaitedEndAt = 0;
  private wakeTimer: unknown = undefined;
  /**
   * The agents already running when the user's own message started the
   * current turn (none: Claude started it, e.g. woken by an agent's end).
   */
  private userTurnAgents: ReadonlySet<string> | undefined;
  /** The `!` command running, or the last one that ended, in this instance. */
  private run: PtyRun | undefined;
  /**
   * Uuids of the `shouldQuery: false` entries sent whose empty `result` has not
   * arrived yet: the frames Claude Code answers them with are not a turn.
   */
  private readonly appended = new Set<string>();
  /** A timer's run Claude Code just took up, and is about to ask for (`mayRun`). */
  private timerRun: { id: string | undefined; source: string } | undefined;
  /** The run refused last; `over` once its empty `result` arrived (`isBlockedRun`). */
  private blockedRun: { id: string | undefined; over: boolean } | undefined;

  constructor(private readonly deps: LiveSessionOptions) {
    this.log = deps.log ?? new EventLog();
    this.timers = deps.timers ?? realTimers;
    this.normalizer = this.newNormalizer();
    this.tracker = new TaskTracker({ now: deps.now });
    this.schedule = new ScheduleTracker(deps.now, (change) =>
      this.guard('loops', () => deps.loops?.changed(this.id, change)),
    );
    this.chosen = {
      ...(deps.model === undefined ? {} : { model: deps.model }),
      ...(deps.effort === undefined ? {} : { effort: deps.effort }),
      ...(deps.permissionMode === undefined ? {} : { permissionMode: deps.permissionMode }),
    };
    if (deps.effort !== undefined) this.headerValue.effort = deps.effort;
    if (deps.permissionMode !== undefined) this.headerValue.permissionMode = deps.permissionMode;
  }

  /** Starts a new chat (new SDK session) and sends its first message. */
  static create(
    cwd: string,
    firstMessage: UserInput | undefined,
    opts: LiveSessionOptions,
  ): LiveSession {
    const s = new LiveSession(opts);
    s.id = opts.sessionId ?? `${isCodexModel(opts.model) ? 'codex-' : ''}${randomUUID()}`;
    s.dir = cwd;
    s.startProcess({ sessionId: s.id });
    if (firstMessage) s.send(firstMessage);
    else s.setStatus('idle');
    return s;
  }

  /** Continues an existing session (SDK `resume`, same id); idle until a message is sent. */
  static resume(sessionId: string, cwd: string, opts: LiveSessionOptions): LiveSession {
    const s = new LiveSession(opts);
    s.id = sessionId;
    s.dir = cwd;
    s.startProcess({
      resume: sessionId,
      ...(opts.sessionStore === undefined ? {} : { sessionStore: opts.sessionStore }),
    });
    s.setStatus('idle');
    return s;
  }

  /** A chat with no process, in `status`, optionally with one system line (crash recovery). */
  static restore(
    sessionId: string,
    cwd: string,
    status: ChatStatus,
    opts: LiveSessionOptions,
    note?: { level: 'info' | 'warning' | 'error'; text: string },
  ): LiveSession {
    const s = new LiveSession(opts);
    s.id = sessionId;
    s.dir = cwd;
    if (note) s.pushItems([{ kind: 'system', id: `local:${randomUUID()}`, ...note }], false);
    s.setStatus(status);
    return s;
  }

  // ── state ───────────────────────────────────────────────────────────────

  get sessionId(): string {
    return this.id;
  }

  get cwd(): string {
    return this.dir;
  }

  get status(): ChatStatus {
    return this.statusValue;
  }

  /** When the chat last became idle (no turn, nothing pending); null while not idle. */
  get idleSince(): number | null {
    return this.idleSinceValue;
  }

  /** When this chat last sent or received anything (null: nothing yet in this instance). */
  get lastActivity(): number | null {
    return this.lastActivityValue;
  }

  /**
   * A Codex chat's history fingerprint from its idle reclaim (`HistoryRevision`);
   * undefined after any other stop, or when its runtime could not give one.
   */
  get idleResumeInfo(): HistoryRevision | undefined {
    return this.idleResumeValue && { ...this.idleResumeValue };
  }

  /** True while the Claude Code process exists. */
  get live(): boolean {
    return this.session !== null;
  }

  get header(): ChatHeaderInfo {
    return { ...this.headerValue };
  }

  get seq(): number {
    return this.log.seq;
  }

  /** The event log, so a resumed instance continues its sequence numbers. */
  get eventLog(): EventLog {
    return this.log;
  }

  /** True from a turn that failed on login until the next turn that works. */
  get failedOnLogin(): boolean {
    return this.failedOnLoginValue;
  }

  /** Set when the last process refused to start (a result with `startup_failure_reason`). */
  get startupFailure(): StartupFailure | undefined {
    return this.startupFailureValue ? { ...this.startupFailureValue } : undefined;
  }

  get choices(): SessionChoices {
    return { ...this.chosen };
  }

  setPausedChoices({ model, effort }: Pick<SessionChoices, 'model' | 'effort'>): void {
    if (this.live) throw new Error('Cannot replace choices on a running chat');
    if (model) this.chosen.model = model;
    if (effort) this.chosen.effort = effort;
    else delete this.chosen.effort;
  }

  /** The store a chat moved here lives in; undefined for a local chat. */
  get sessionStore(): SessionStore | undefined {
    return this.deps.sessionStore;
  }

  /** The current process's tasks (subagents, background shells, …). */
  tasks(): ChatTask[] {
    return this.tracker.list();
  }

  /** When this chat's replies streamed, for its Timeline (bounded, kept across process restarts). */
  activityTimes(): ReadonlyMap<string, TimelineObservation> {
    return this.timing;
  }

  /**
   * How many published tasks are running, plus a running `!` command (Ruling R29:
   * such a chat counts as Running).
   */
  get runningTasks(): number {
    return this.publishedRunning + (this.runningCommand ? 1 : 0);
  }

  /**
   * Running tasks that are not background shells (dev servers, watchers): they do not
   * keep a machine awake. A running `!` command does.
   */
  get runningAgents(): number {
    return this.backgroundAgents + (this.runningCommand ? 1 : 0);
  }

  /** Running tasks that are agents: no background shells, no `!` command. They use the plan. */
  get backgroundAgents(): number {
    return this.tracker.list().filter((t) => taskRunning(t) && t.kind !== 'shell').length;
  }

  /** An agent or workflow of this process is running (a turn ending now waits for it). */
  private get agentsAtWork(): boolean {
    return this.tracker.list().some(agentRunning);
  }

  /** The running agents and workflows of this process, by task id. */
  private runningAgentIds(): ReadonlySet<string> {
    return new Set(
      this.tracker
        .list()
        .filter(agentRunning)
        .map((t) => t.taskId),
    );
  }

  /**
   * A finished `!` command's entries were sent and Claude Code hasn't answered
   * them yet, so they may not be saved to the chat.
   */
  get appending(): boolean {
    return this.appended.size > 0;
  }

  /**
   * The chat has a `/loop` wake-up or a scheduled prompt, in its process or
   * carried on from an earlier one, that can run: the process is neither
   * reclaimed nor restarted, and its machine stays awake.
   */
  get scheduled(): boolean {
    if (this.session === null) return false;
    const held = this.schedule.pending;
    return this.deps.loops?.pending(this.id, held) ?? held;
  }

  /** Like `scheduled`, also while it waits for a usage limit or the sign-in. */
  get hasLoop(): boolean {
    if (this.session === null) return false;
    return this.schedule.pending || this.deps.loops?.has(this.id) === true;
  }

  /** A `!` command is running in this chat. */
  get runningCommand(): boolean {
    return this.run?.running === true;
  }

  /** The `!` command running, or the last one that ended in this instance, with its scrollback. */
  command(): ShellView | undefined {
    const run = this.run;
    return run ? { run: run.info, ...run.view() } : undefined;
  }

  /** This chat's `!` run with id `runId` (for input, resize and stop). */
  commandRun(runId: string): PtyRun | undefined {
    return this.run?.info.runId === runId ? this.run : undefined;
  }

  pendingRequests(): ChatItem[] {
    return [...this.pending.values()].map((p) => p.item);
  }

  /**
   * v1.2 C1: the text of the first assistant reply this session holds (its
   * latest version, published or not), '' if none. Read-only: unlike
   * `snapshot` it publishes nothing.
   */
  firstReplyText(): string {
    for (const items of [this.items, this.buffered]) {
      for (const item of items.values()) {
        if (item.kind !== 'assistantText') continue;
        const latest = this.buffered.get(item.id) ?? item;
        return latest.kind === 'assistantText' ? latest.markdown : '';
      }
    }
    return '';
  }

  /** Resolves when the message pump has stopped; the process may take seconds more (`whenExited`). */
  whenEnded(): Promise<void> {
    return this.ended;
  }

  /** Resolves when the agent's process is gone, as far as its adapter can tell. */
  whenExited(): Promise<void> {
    return this.exited;
  }

  snapshot(tail: number): LiveSnapshot {
    this.flush();
    this.flushTasks();
    const all = [...this.items.values()];
    const n = Math.max(0, Math.floor(tail));
    const waitingFor = this.waitingFor();
    return {
      items: n === 0 ? [] : all.slice(-n),
      hasMore: all.length > n,
      seq: this.log.seq,
      status: this.statusValue,
      header: this.header,
      ...(waitingFor === undefined ? {} : { waitingFor }),
      tasks: this.tracker.list(),
      promptSuggestion: this.promptSuggestion,
      queued: this.queued(),
    };
  }

  /** Messages sent while Claude worked that it has not read yet, oldest first. */
  queued(): QueuedMessage[] {
    return [...this.waiting.values()].map((m) => ({
      id: m.id,
      text: m.text,
      ...(m.images?.length ? { imageCount: m.images.length } : {}),
      ts: m.ts,
      ...(m.delivering ? { delivering: true } : {}),
    }));
  }

  since(seq: number): ChatEvent[] | 'gap' {
    this.flush();
    this.flushTasks();
    return this.log.since(seq);
  }

  // ── input and controls ──────────────────────────────────────────────────

  /**
   * Sends user input. While a turn is in progress it is queued: Claude reads
   * it at the turn's next step, and it joins the transcript then (see the
   * module doc); otherwise it starts a turn and shows at once.
   */
  send(input: UserInput, onSubmitted?: () => void): { queued: boolean } {
    const session = this.requireLive();
    const queued = BUSY.has(this.statusValue);
    const uuid = randomUUID();
    const images = (input.images ?? []).map((i) => ({
      mediaType: i.mediaType,
      data: i.dataBase64,
      ...(i.number === undefined ? {} : { number: i.number }),
    }));
    // Before sending, so the echo already finds them.
    const numbers = images.flatMap((i) => (i.number === undefined ? [] : [i.number]));
    const sentImages = this.deps.sentImages;
    if (sentImages && numbers.length > 0 && numbers.length === images.length) {
      this.guard('sentImages.set', () => sentImages.set(this.id, uuid, numbers));
    }
    session.send(toUserMessage(input, uuid), queued);
    this.capEffortWait(queued);
    onSubmitted?.(); // the message is with Claude; what follows is only our bookkeeping
    this.promptSuggestion = null;
    this.awaitingSuggestion = false;
    const visibleText = withoutTeamInstructions(input.text);
    this.firstText ??= visibleText;
    // Under the uuid sent to the SDK, the id Claude Code keeps for it in the transcript.
    const item: UserItem & { ts: number } = {
      kind: 'user',
      id: uuid,
      text: visibleText,
      ...(images.length > 0 ? { images } : {}),
      ts: this.deps.now(),
    };
    if (input.automatic) this.automatic.add(item);
    if (input.onUnread) this.unreadCalls.set(uuid, input.onUnread);
    this.raiseSortAt(item.ts);
    this.guard('onUserMessage', () => this.deps.onUserMessage?.(this.id, item.ts));
    this.noteActivity();
    if (queued) {
      this.waiting.set(uuid, item);
      this.publishStatus();
    } else {
      this.userTurnAgents = this.runningAgentIds();
      this.sentDirect = item;
      this.unread = input.automatic || input.onUnread ? item : undefined;
      this.pushItems([item], false);
      this.setStatus('working');
    }
    return { queued };
  }

  /**
   * Takes back a queued message Claude has not read yet (to remove or edit
   * it), by its `queued` id: its text and images. `NOT_QUEUED` when Claude
   * has taken it up already (or it came back when the process ended).
   */
  async withdraw(id: string): Promise<ReturnedMessage> {
    const session = this.session;
    const message = this.waiting.get(id);
    if (!session || !message || message.delivering) throw notQueued();
    this.withdrawing.add(id);
    let cancelled: boolean;
    try {
      cancelled = await session.cancelQueued(id);
    } finally {
      this.withdrawing.delete(id);
    }
    if (!cancelled) throw notQueued();
    // Claude Code's `cancelled` frame usually came first and dropped it already.
    this.dropQueued(id);
    this.neverRead(id);
    return returned(message);
  }

  /**
   * Stops the turn in progress (Stop / Esc). The `result` that follows is not
   * a finished turn: the user stopped it from Threadgarden, so there is no
   * `chatFinished` and the chat does not become unread. Pressed while nothing
   * runs, or if the SDK refuses, the next turn end counts as usual.
   *
   * The queued messages it cancels go back to the user together, in the order
   * they were sent (Claude Code cancels them before it answers).
   */
  async interrupt(): Promise<void> {
    const session = this.session;
    if (!session) return;
    this.cancelGuardedCalls();
    // Nor is a turn end waiting for the chat's agents (`resultArrived`).
    this.stopAwaitingAgents();
    const turn = BUSY.has(this.statusValue);
    if (turn) this.interruptRequested = true;
    const cancelled: UserItem[] = [];
    this.stopping = cancelled;
    try {
      await session.interrupt();
    } catch (err) {
      if (turn) this.interruptRequested = false;
      throw err;
    } finally {
      if (this.stopping === cancelled) this.stopping = null;
      if (cancelled.length > 0) this.giveBack(cancelled);
    }
  }

  /**
   * Stops one task of the running process (SDK `stopTask`); the `stopped`
   * notification that follows updates the list. A task that already ended is
   * left alone. Errors: `NOT_LIVE`, `UNKNOWN_TASK`, `STOP_FAILED`.
   */
  async stopTask(taskId: string): Promise<void> {
    const session = this.session;
    if (!session) throw new ServiceError('NOT_LIVE', `Chat ${this.id} is not running`);
    const task = this.tracker.get(taskId);
    if (!task) throw new ServiceError('UNKNOWN_TASK', `No task ${taskId} in this chat`);
    if (taskEnded(task)) return;
    try {
      await session.stopTask(taskId);
    } catch (err) {
      throw new ServiceError('STOP_FAILED', `Could not stop the task: ${errorText(err)}`);
    }
  }

  /**
   * Runs a `!` command in the chat's folder, with the environment of its Claude
   * Code process; one at a time. Its output is appended to the chat when it ends
   * (see the module doc). Errors: `SHELL_UNSUPPORTED` (no PTY, or a Codex chat),
   * `NOT_LIVE`, `SHELL_BUSY`, `SHELL_FAILED`.
   */
  startCommand(command: string, size: { cols: number; rows: number }): ShellRun {
    const shell = this.deps.shell;
    if (!shell || isCodexSession(this.id)) {
      throw new ServiceError(SHELL_ERRORS.unsupported, '! commands are for Claude chats');
    }
    if (!this.session) throw new ServiceError('NOT_LIVE', `Chat ${this.id} is not running`);
    if (this.runningCommand) {
      throw new ServiceError(SHELL_ERRORS.busy, 'A command is already running in this chat');
    }
    const run: PtyRun = new PtyRun(
      {
        runId: randomUUID(),
        sessionId: this.id,
        command,
        cwd: this.dir,
        cols: size.cols,
        rows: size.rows,
        env: this.deps.env,
      },
      {
        pty: shell.pty,
        line: shell.line,
        emit: (e) => this.out(e),
        now: this.deps.now,
        timers: this.timers,
        onEnd: (end) => this.commandEnded(run, end),
      },
    );
    this.run = run;
    if (this.idleSinceValue !== null) this.idleSinceValue = this.deps.now();
    this.noteRunning();
    return run.info;
  }

  /** Closes the process; the chat returns to history (§4.3 End session). */
  end(): void {
    this.stop('history');
  }

  /**
   * Closes the process between turns; the next message resumes it. Used for a
   * restart, which must not leave an idle-resume checkpoint behind (`reclaim`).
   */
  pause(): void {
    this.idleResumeValue = undefined;
    this.stop('paused');
  }

  /**
   * Closes the process after idle reclaim; the next message resumes it. An idle
   * Codex chat first records its history fingerprint, so resuming it unchanged
   * need not ask "Continue this chat here?" again (`SessionHost.canResumeAutomatically`).
   */
  reclaim(): void {
    this.idleResumeValue = undefined;
    if (this.statusValue === 'idle')
      this.guard('idle resume checkpoint', () => {
        const info = this.session?.historyInfo?.();
        if (
          info &&
          Number.isFinite(info.lastModified) &&
          info.lastModified > 0 &&
          Number.isFinite(info.fileSize) &&
          info.fileSize >= 0
        ) {
          this.idleResumeValue = {
            lastModified: info.lastModified,
            fileSize: info.fileSize,
            ...(typeof info.lastTurnId === 'string' ? { lastTurnId: info.lastTurnId } : {}),
          };
        }
      });
    this.stop('paused');
  }

  respond(requestId: string, d: PermissionDecision): void {
    const p = this.pending.get(requestId);
    if (!p) throw new Error(`No pending request ${requestId}`);
    if (d.decision === 'allowAlways') {
      const chosen = p.suggestions[d.suggestionIndex ?? 0];
      if (d.suggestionIndex !== undefined && chosen === undefined) {
        throw new ServiceError(
          'INVALID_PARAMS',
          `No suggestion ${d.suggestionIndex} to allow always`,
        );
      }
      // Defence in depth: bypass suggestions are filtered out when the request arrives.
      if (isBypassSuggestion(chosen)) {
        throw new ServiceError(
          'INVALID_PARAMS',
          'Threadgarden does not apply bypassPermissions rules',
        );
      }
    }
    if (d.decision === 'deny') {
      const message = d.reason?.trim() ? d.reason : DEFAULT_DENY_MESSAGE;
      this.finish(requestId, 'denied', { behavior: 'deny', message });
      return;
    }
    // Check the raw input: omitted means "as proposed", malformed must stay invalid.
    const approval = p.checkPlan?.(d.updatedInput);
    if (approval && 'refused' in approval) {
      this.finish(requestId, 'denied', { behavior: 'deny', message: approval.refused });
      return;
    }
    const r: PermissionResult = { behavior: 'allow' };
    if (isRec(d.updatedInput)) r.updatedInput = d.updatedInput;
    if (d.decision === 'allowAlways') {
      const chosen = p.suggestions[d.suggestionIndex ?? 0];
      if (chosen) r.updatedPermissions = [chosen];
    }
    this.finish(requestId, 'allowed', r);
  }

  async setModel(value: string): Promise<void> {
    await this.requireLive().setModel(value);
    this.chosen.model = value;
    this.headerValue.model = value;
    this.publishStatus();
    // A model can change the effective effort (its own default, or no effort at
    // all), so what Claude Code reports now outranks a pick still waiting.
    this.effortWait = undefined;
    void this.refreshEffort();
  }

  async setPermissionMode(value: string): Promise<void> {
    const mode = value as PermissionMode;
    await this.requireLive().setPermissionMode(mode);
    this.rememberPermissionMode(mode);
    this.publishStatus();
  }

  /**
   * Codex has a native control. Claude's effort is set with the `/effort`
   * command, like the terminal, so Claude Code also saves the pick as the
   * model's default (it outlives this process, a restart, a fork or a move).
   * It runs only after the current turn and anything queued before it.
   */
  async setEffort(value: string): Promise<void> {
    const session = this.requireLive();
    if (session.setEffort) {
      await session.setEffort(value as Effort);
      this.effortWait = undefined;
    } else {
      const uuid = randomUUID();
      const wait = this.effortWait?.session === session ? this.effortWait : undefined;
      const ahead = [...this.waiting.keys()].filter((id) => !wait?.counted.has(id));
      session.send(toUserMessage({ text: `/effort ${value}` }, uuid));
      this.effortWait = {
        session,
        commands: [...(wait?.commands ?? []), { uuid, value }],
        before: wait ? wait.before : this.chosen.effort,
        // Its own `result` follows those of everything ahead of it: the running
        // turn and earlier picks (in `wait.results`), and queued messages.
        results: (wait ? wait.results : BUSY.has(this.statusValue) ? 1 : 0) + ahead.length + 1,
        counted: new Set([...(wait?.counted ?? []), ...ahead]),
      };
    }
    this.chosen.effort = value as Effort;
    this.showEffort(value);
    this.publishStatus();
  }

  /** The skills the last `system/init` listed; undefined before the first one. */
  get skills(): readonly string[] | undefined {
    return this.skillNames;
  }

  /** Slash commands of the running process (`supportedCommands()`). */
  supportedCommands(): Promise<SlashCommand[]> {
    return this.requireLive().supportedCommands();
  }

  /** Models the running process offers (`supportedModels()`). */
  supportedModels(): Promise<ModelInfo[]> {
    return this.requireLive().supportedModels();
  }

  async codexCatalog(kind: CodexCatalogKind): Promise<CodexCatalogResult> {
    const session = this.requireLive();
    if (!session.codexCatalog)
      throw new ServiceError(
        'CODEX_CATALOG_UNSUPPORTED',
        'This runtime does not list Codex integrations.',
      );
    try {
      return await session.codexCatalog(kind);
    } catch {
      // Catalog errors may include a configured endpoint, command line or path.
      throw new ServiceError(
        'CODEX_CATALOG_FAILED',
        'Codex could not load this list. Check the installed CLI version and try again.',
      );
    }
  }

  async codexGoal(action: CodexGoalAction): Promise<CodexGoalResult> {
    const session = this.requireLive();
    if (!session.codexGoal)
      throw new ServiceError(
        'CODEX_GOAL_UNSUPPORTED',
        'This runtime does not support Codex goals.',
      );
    try {
      return await session.codexGoal(action);
    } catch (error) {
      throw new ServiceError('CODEX_GOAL_FAILED', errorText(error));
    }
  }

  /** The id of the item rendering SDK message `uuid` in this process, if seen. */
  resolveItemId(uuid: string): string | undefined {
    return this.normalizer.resolveItemId(uuid);
  }

  /** The SDK message uuid behind `itemId` (streamed items map to their final message). */
  messageUuidOf(itemId: string): string {
    return this.normalizer.messageUuidOf(itemId);
  }

  /** Auth label for the header (from the session's account info, see `authLabel`). */
  /**
   * v1.3 B: the SDK's experimental usage reading of this chat's process;
   * undefined when there is none or it does not offer the reading.
   */
  readUsage(): (() => Promise<unknown>) | undefined {
    const session = this.session;
    const usage = session?.usage;
    return usage ? () => usage.call(session) : undefined;
  }

  /** The running process's MCP controls. `NOT_LIVE` without a process, `MCP_UNSUPPORTED` without MCP. */
  mcpControls(): McpControls {
    const session = this.session;
    if (!session) throw new ServiceError('NOT_LIVE', `Chat ${this.id} is not running`);
    if (!session.mcp) throw new ServiceError('MCP_UNSUPPORTED', 'MCP servers are for Claude chats');
    return session.mcp;
  }

  /** Adds a line of Threadgarden's own to the chat (e.g. a scheduled message that went out late). */
  note(level: 'info' | 'warning' | 'error', text: string): void {
    this.pushItems([{ kind: 'system', id: `local:${randomUUID()}`, level, text }], false);
  }

  setAuth(auth: ChatHeaderInfo['auth']): void {
    if (auth === undefined) delete this.headerValue.auth;
    else this.headerValue.auth = auth;
    this.publishStatus();
  }

  private updateThreadStart(
    mode: NonNullable<ChatHeaderInfo['threadStart']>['mode'],
    efforts?: ThreadEfforts,
  ): void {
    this.automaticEfforts = mode === 'auto' ? { ...efforts } : {};
    this.headerValue.threadStart = { mode, revision: randomUUID() };
  }

  /** This owner's opt-in lasts only for the current agent process. */
  setThreadStartMode(
    mode: NonNullable<ChatHeaderInfo['threadStart']>['mode'],
    efforts?: ThreadEfforts,
  ): void {
    this.updateThreadStart(mode, efforts);
    this.publishStatus();
  }

  // ── process ─────────────────────────────────────────────────────────────

  private startProcess(extra: Pick<StartOptions, 'sessionId' | 'resume' | 'sessionStore'>): void {
    const { adapter, claudePath, env, promptSuggestions } = this.deps;
    // Asked at every start (a create, a resume, a restart), so a grant ends with its reason.
    const dirs = isCodexSession(this.id) ? undefined : this.deps.readableDirs?.(this.id);
    this.timerRun = undefined;
    this.blockedRun = undefined;
    let guarded = false;
    this.guard('loops', () => {
      guarded = !isCodexSession(this.id) && this.deps.loops?.guards(this.id) === true;
    });
    const tools = this.deps.tgTools?.(this.id, this.dir);
    const session: AgentSession = adapter.start({
      cwd: this.dir,
      env,
      claudePath,
      canUseTool: this.canUseTool,
      threadgarden: {
        openTabs: () => this.deps.openTabs?.(this.id) ?? [],
        ...tools,
        processGuard: (signal) => this.processGuard(session, signal),
        threadGuard: (signal) => this.threadGuard(session, signal),
      },
      ...(promptSuggestions === true ? { promptSuggestions } : {}),
      ...(dirs?.length ? { additionalDirectories: dirs } : {}),
      ...(guarded ? { mayRun: this.mayRun } : {}),
      ...this.chosen,
      ...extra,
    });
    this.session = session;
    // A missing mode keeps older Codex chats ineligible even after Threads is toggled on.
    if (tools?.threads && session.hasThreadTools !== false)
      this.updateThreadStart(tools.threads.refusal() === undefined ? 'ask' : 'off');
    else delete this.headerValue.threadStart;
    if (this.chosen.permissionMode !== undefined)
      this.rememberPermissionMode(this.chosen.permissionMode);
    this.startupFailureValue = undefined;
    this.normalizer = this.newNormalizer();
    // The SDK's task state is per process: a new process starts with none.
    this.forgetTasks();
    this.guard('registry.markLive', () => this.deps.registry.markLive(this.id, this.dir));
    this.guard('loops', () => this.deps.loops?.started(this.id));
    this.ended = this.pump(session).catch((err: unknown) => this.report(err, 'message pump'));
    this.exited = this.ended
      .then(() => session.exited?.())
      .catch((err: unknown) => this.report(err, 'process exit'));
  }

  private async pump(session: AgentSession): Promise<void> {
    let error: unknown;
    let failed = false;
    try {
      for await (const m of session.messages) {
        if (this.session !== session) break;
        this.handle(m);
      }
    } catch (err) {
      error = err;
      failed = true;
    }
    if (this.session !== session) return; // closed on purpose (end / pause / stop all)
    this.run?.kill(); // first, so nothing is appended
    this.session = null;
    if (this.headerValue.threadStart) this.updateThreadStart('off');
    this.schedule.clear();
    this.cancelAllPending();
    this.forgetTasks();
    this.guard('registry.markEnded', () => this.deps.registry.markEnded(this.id));
    this.guard('loops', () => this.deps.loops?.crashed(this.id));
    if (this.startupFailureValue) {
      this.abandonQueued();
      this.setStatus('failed'); // already explained by the startup-failure line
      return;
    }
    const text = failed
      ? `Session failed: ${errorText(error)}`
      : 'The session process ended unexpectedly';
    this.pushItems([{ kind: 'system', id: `local:${randomUUID()}`, level: 'error', text }], false);
    this.abandonQueued();
    this.setStatus('failed');
  }

  private stop(final: ChatStatus): void {
    // Closed between turns (a restart, a reclaim): nothing will wake a turn
    // end that waits for the chat's agents, so it is the user's turn now.
    if (final === 'paused' && this.endAwaitsAgents) this.endAwaitingAgents();
    this.run?.kill(); // first, so nothing is appended
    this.appended.clear();
    const session = this.session;
    if (session) {
      this.session = null;
      if (this.headerValue.threadStart) this.updateThreadStart('off');
      this.schedule.clear();
      this.cancelAllPending();
      this.forgetTasks();
      this.abandonQueued();
      try {
        session.close();
      } catch {
        // The process is going away either way.
      }
      this.guard('registry.markEnded', () => this.deps.registry.markEnded(this.id));
    }
    this.setStatus(final);
  }

  private requireLive(): AgentSession {
    if (!this.session) throw new Error(`Session ${this.id} is not live`);
    return this.session;
  }

  /**
   * Claude Code asks before it runs a prompt. Only a timer's is ever refused: what
   * started it is in the question or, with 2.1.335, in the frame just before it.
   */
  private readonly mayRun = async (prompt: string, source?: string): Promise<boolean> => {
    // That frame may still be on its way through the message pump.
    await new Promise((read) => setImmediate(read));
    const run = this.timerRun;
    this.timerRun = undefined;
    const by = source ?? run?.source;
    if (by === undefined || !TIMER_SOURCES.has(by)) return true;
    let may = true;
    this.guard('loops', () => {
      may = this.deps.loops?.mayRun(this.id, prompt) ?? true;
    });
    if (!may) this.blockedRun = { id: run?.id, over: false };
    return may;
  };

  /**
   * A frame about a timer's run and not about a turn: its start (what follows
   * shows the turn, if it may run) and, when it may not, all there is of it: an
   * `init`, a line saying that a hook blocked it, an empty `result`, its end.
   */
  private isBlockedRun(m: SDKMessage): boolean {
    const x: unknown = m;
    if (!isRec(x)) return false;
    const blocked = this.blockedRun;
    if (x.type === 'command_lifecycle') {
      const id = str(x.command_uuid);
      if (x.state === 'completed') return blocked !== undefined && id === blocked.id;
      if (x.state !== 'started') return false;
      const source = str(x.wakeup_source);
      this.timerRun = source === undefined ? undefined : { id, source };
      if (source !== undefined) this.lifecycleFrames = true;
      return source !== undefined;
    }
    if (x.type === 'result') this.timerRun = undefined;
    if (!blocked || blocked.over) return false;
    if (x.type === 'system')
      return x.subtype === 'init' || (x.subtype === 'informational' && !!x.prompt_submit_outcome);
    const answers = Array.isArray(x.user_message_uuids) && x.user_message_uuids.length > 0;
    if (x.type !== 'result' || answers) return false;
    blocked.over = true;
    return asksNoOne(m);
  }

  private handle(m: SDKMessage): void {
    if (this.isAppendEcho(m) || this.isBlockedRun(m)) return;
    if (m.type === 'result') this.cancelGuardedCalls();
    if (this.deps.onMessage)
      this.guard('onMessage', () => this.deps.onMessage!(this.id, this.cwd, m));
    // Task tracking does not depend on rendering: a message the normalizer
    // cannot handle still updates the task list.
    this.guard('task tracking', () => {
      if (!this.tracker.apply(m)) return;
      this.scheduleTasks();
      this.agentsMayBeDone();
    });
    // A turn started (woken by an agent's end, say): its own `result` decides.
    if (isMainInit(m)) this.stopAwaitingAgents();
    this.guard('usage limits', () => this.noteLimits(m));
    this.guard('schedule', () => this.schedule.apply(m));
    if (isMcpStatusMessage(m)) this.guard('onMcpChange', () => this.deps.onMcpChange?.(this.id));
    // Before the normalizer: a message the `result` lists as read goes before the result item.
    this.guard('message queue', () => this.noteQueue(m));
    try {
      this.noteActivity();
      this.updateHeader(m);
      this.requestAuth(m);
      this.noteEffortCommand(m);
      this.requestEffort(m);
      this.noteSuggestion(m);
      // A login failure shows the sign-in line instead of the raw error text; on
      // an API key or a provider it is Claude Code's own error.
      const r =
        this.onSignIn && isLoginFailure(m) ? this.noteLoginFailure() : this.normalizer.push(m);
      this.syncLastReply();
      if (r.items.length > 0) this.pushItems(r.items, r.replace);
      if (this.noteStartupFailure(m)) {
        this.setStatus('failed');
      } else {
        this.setStatus(this.nextStatus(m));
        if ((m as { type?: unknown }).type === 'result') {
          const res = m as { is_error?: unknown; subtype?: unknown };
          this.resultOk = res.is_error !== true && (res.subtype ?? 'success') === 'success';
          this.noteLoginRecovered(m);
          const answers = (m as { user_message_uuids?: unknown }).user_message_uuids;
          this.resultArrived(
            Array.isArray(answers) && answers.length > 0,
            this.resultOk && !this.failedOnLoginValue && !asksNoOne(m),
          );
        }
      }
    } catch (err) {
      // Defensive: one odd message must not take the chat down.
      this.pushItems(
        [
          {
            kind: 'system',
            id: `local:${randomUUID()}`,
            level: 'warning',
            text: `A message could not be processed: ${errorText(err)}`,
          },
        ],
        false,
      );
    }
  }

  /**
   * A prediction counts only after a turn that succeeded, was not stopped, and
   * left no message waiting (`noteQueue` has already taken out the ones this
   * turn read): Claude goes straight on to a waiting message, so nothing is
   * the user's to reply to yet.
   */
  private noteSuggestion(m: SDKMessage): void {
    const x: unknown = m;
    if (!isRec(x)) return;
    if (x.type === 'result') {
      this.awaitingSuggestion =
        x.subtype === 'success' &&
        x.is_error === false &&
        !this.interruptRequested &&
        this.waiting.size === 0;
    } else if (
      x.type === 'prompt_suggestion' &&
      this.awaitingSuggestion &&
      this.statusValue === 'idle'
    ) {
      const text = str(x.suggestion)?.trim();
      const id = str(x.uuid);
      if (!text || !id) return;
      this.awaitingSuggestion = false;
      this.promptSuggestion = { id, text };
    }
  }

  /** v1.3 B: rate-limit events and refused turns, for the account's usage state. */
  private noteLimits(m: SDKMessage): void {
    const x: unknown = m;
    if (!isRec(x)) return;
    if (x.type === 'rate_limit_event') this.deps.onRateLimit?.(this.id, x.rate_limit_info);
    else if (x.type === 'assistant' || x.type === 'stream_event') {
      if (x.error === 'rate_limit') this.deps.onLimitError?.(this.id);
      this.deps.onAssistantMessage?.(this.id, m);
    }
  }

  /** The sign-in line for a login failure; the raw error is not shown. */
  private noteLoginFailure(): PushResult {
    const first = !this.failedOnLoginValue;
    this.failedOnLoginValue = true;
    if (first) this.guard('onLogin', () => this.deps.onLogin?.(this.id, false));
    let machine = 'this machine';
    this.guard('machineName', () => {
      machine = this.deps.machineName?.() ?? machine;
    });
    const text = `Claude Code isn't signed in on ${machine}, or its sign-in expired.`;
    return {
      items: [{ kind: 'system', id: `local:${randomUUID()}`, level: 'error', text, signIn: true }],
      replace: false,
    };
  }

  /** A turn that worked after a login failure: signed in again. */
  private noteLoginRecovered(m: SDKMessage): void {
    if (!this.failedOnLoginValue || asksNoOne(m)) return;
    const x: unknown = m;
    if (!isRec(x) || x.is_error === true || str(x.subtype)?.startsWith('error')) return;
    this.failedOnLoginValue = false;
    this.guard('onLogin', () => this.deps.onLogin?.(this.id, true));
  }

  /** Maps a startup-failure result to an explained error line; true when `m` was one. */
  private noteStartupFailure(m: SDKMessage): boolean {
    const x: unknown = m;
    if (!isRec(x) || x.type !== 'result') return false;
    const reason = str(x.startup_failure_reason);
    if (reason === undefined) return false;
    const errors = Array.isArray(x.errors) ? x.errors.filter((e) => typeof e === 'string') : [];
    const detail = errors.join('\n').trim();
    const message = startupFailureMessage(reason);
    this.startupFailureValue = { reason, ...message, ...(detail ? { detail } : {}) };
    const text = `${message.title}: ${message.body}${detail ? `\n\nDetails: ${detail}` : ''}`;
    const id = `local:${randomUUID()}`;
    // `setup` lets the UI show its setup screen (install/update Claude Code) for this chat.
    this.pushItems(
      [{ kind: 'system', id, level: 'error', text, ...(message.setup ? { setup: true } : {}) }],
      false,
    );
    return true;
  }

  private nextStatus(m: SDKMessage): ChatStatus {
    if (this.pending.size > 0) return 'needsYou'; // an open request wins over stream activity
    const next = deriveStatus(m, this.statusValue);
    const type = (m as { type?: unknown }).type;
    // A turn ended with a message still queued: Claude Code starts on it straight away.
    if (type === 'result' && this.lifecycleFrames && this.waiting.size > 0) return 'working';
    // Output while idle means a turn started (e.g. a background task's notification).
    if (next === 'idle' && this.statusValue === 'idle') {
      if (
        (type === 'assistant' || type === 'stream_event') &&
        !(m as { parent_tool_use_id?: unknown }).parent_tool_use_id &&
        (m as { codex_activity_only?: unknown }).codex_activity_only !== true
      )
        return 'working';
    }
    return next;
  }

  // ── header ──────────────────────────────────────────────────────────────

  private rememberPermissionMode(value: string): void {
    this.headerValue.permissionMode = value;
    const parsed = PermissionModeSchema.safeParse(value);
    if (!parsed.success) return;
    this.chosen.permissionMode = parsed.data;
    // `system/init` and every `system/status` repeat the mode: record only a change.
    if (parsed.data === this.recordedMode) return;
    this.recordedMode = parsed.data;
    this.guard('permission mode', () => this.deps.onPermissionMode?.(this.id, parsed.data));
  }

  private updateHeader(m: SDKMessage): void {
    const x: unknown = m;
    if (!isRec(x)) return;
    const h = this.headerValue;
    if (x.type === 'system' && x.subtype === 'init') {
      if (x.runtime === 'codex' || x.runtime === 'claude') h.runtime = x.runtime;
      if (str(x.runtimeVersion)) h.runtimeVersion = str(x.runtimeVersion)!;
      const model = str(x.model);
      const mode = str(x.permissionMode);
      const version = str(x.claude_code_version);
      if (model !== undefined) h.model = model;
      if (mode !== undefined) this.rememberPermissionMode(mode);
      if (version !== undefined) h.claudeVersion = version;
      if (Array.isArray(x.tools)) {
        h.todoTool = x.tools.includes('TaskCreate')
          ? 'tasks'
          : x.tools.includes('TodoWrite')
            ? 'todos'
            : 'none';
      }
      if (Array.isArray(x.skills)) {
        this.skillNames = x.skills.filter((s): s is string => typeof s === 'string');
      }
    } else if (x.type === 'system' && x.subtype === 'status') {
      const mode = str(x.permissionMode);
      if (mode !== undefined) this.rememberPermissionMode(mode);
    } else if (x.type === 'assistant' && !x.parent_tool_use_id) {
      const usage = isRec(x.message) ? x.message.usage : undefined;
      if (isRec(usage)) {
        const parts = [
          usage.input_tokens,
          usage.cache_creation_input_tokens,
          usage.cache_read_input_tokens,
          usage.output_tokens,
        ].map(num);
        if (parts.some((p) => p !== undefined)) {
          this.contextUsed = parts.reduce<number>((a, b) => a + (b ?? 0), 0);
        }
      }
    } else if (x.type === 'result') {
      const cost = num(x.total_cost_usd);
      if (cost !== undefined) h.costUsd = cost;
      const max = contextWindow(x.modelUsage, h.model);
      if (max !== undefined && this.contextUsed !== undefined) {
        h.contextUsage = { used: this.contextUsed, max };
      }
      if (max !== undefined) {
        const model = this.normalizer.lastReply()?.model;
        this.guard('context window', () => this.deps.onContextWindow?.(this.id, model, max));
      }
    }
    if (
      x.type === 'system' &&
      (x.subtype === 'init' || x.subtype === 'status') &&
      isRec(x.contextUsage)
    ) {
      const used = num(x.contextUsage.used),
        max = num(x.contextUsage.max);
      if (used !== undefined && max !== undefined && max > 0) h.contextUsage = { used, max };
    }
    if (
      x.type === 'system' &&
      (x.subtype === 'init' || x.subtype === 'status') &&
      !x.parent_tool_use_id &&
      (typeof x.effort === 'string' || x.effort === null) &&
      !this.effortStillPicked(x.effort)
    ) {
      // Codex marks the default of a model whose default it cannot name.
      if (x.effort === null && x.effort_is_default === true) this.showEffort('', 'default');
      else this.showEffort(x.effort);
    }
  }

  /**
   * Sets the header's effort and why it names no level. Both are always set:
   * UIs merge headers, so a stale level or state would otherwise linger.
   */
  private showEffort(reading: EffortReading, state = ''): void {
    const h = this.headerValue;
    if (typeof reading === 'number') [h.effort, h.effortState] = ['', 'custom'];
    else if (reading === null) [h.effort, h.effortState] = ['', 'off'];
    else [h.effort, h.effortState] = [reading ?? '', state];
    this.effortRevision++;
  }

  /**
   * True while `/effort` commands wait and `reading` is not the last one's
   * level: the reading predates it and must not replace the pick. With one
   * command waiting, a reading equal to it confirms it; with more, it may
   * still be the level from before the first.
   */
  private effortStillPicked(reading: EffortReading): boolean {
    const wait = this.effortWait;
    if (!wait || wait.session !== this.session) return false;
    if (reading !== wait.commands.at(-1)?.value) return true;
    if (wait.commands.length === 1) this.effortWait = undefined;
    return false;
  }

  /**
   * Follows the waiting `/effort` commands: each `completed` frame or `result`
   * listing one means it and those before it have run. On a CLI that reports
   * neither, `result`s are counted down instead. A cancelled command (Stop)
   * never ran, so its pick is taken back, also from what a restart would use.
   */
  private noteEffortCommand(m: SDKMessage): void {
    const wait = this.effortWait;
    const x: unknown = m;
    if (!wait || !isRec(x)) return;
    let ran: unknown[] = [];
    let cancelled: unknown;
    if (x.type === 'command_lifecycle') {
      if (x.state === 'completed') ran = [x.command_uuid];
      else if (x.state === 'cancelled') cancelled = x.command_uuid;
    } else if (x.type === 'result' && Array.isArray(x.user_message_uuids)) {
      ran = x.user_message_uuids;
    } else if (x.type === 'result' && !x.parent_tool_use_id && !this.lifecycleFrames) {
      if (--wait.results <= 0) ran = wait.commands.map((c) => c.uuid);
    }
    const last = wait.commands.at(-1);
    for (const id of ran) {
      const at = wait.commands.findIndex((c) => c.uuid === id);
      if (at < 0) continue;
      wait.before = wait.commands[at]!.value as Effort;
      wait.commands.splice(0, at + 1);
    }
    const at = wait.commands.findIndex((c) => c.uuid === cancelled);
    if (at >= 0) wait.commands.splice(at, 1);
    if (wait.commands.length > 0 && wait.commands.at(-1) === last) return;
    this.effortWait = wait.commands.length > 0 ? wait : undefined;
    if (at >= 0) {
      const back = wait.commands.at(-1)?.value ?? wait.before;
      if (back === undefined) delete this.chosen.effort;
      else this.chosen.effort = back as Effort;
      this.showEffort(back ?? '');
      this.publishStatus();
    }
    // A `result` reads anyway; nothing may follow a lifecycle frame.
    if (this.effortWait === undefined && x.type === 'command_lifecycle') void this.refreshEffort();
  }

  /**
   * A message sent now runs after every waiting `/effort`, so on a CLI that
   * reports neither lifecycle nor uuids the wait ends by its `result` at the
   * latest: a count that took messages read mid-turn as turns of their own
   * cannot keep an old pick shown.
   */
  private capEffortWait(queued: boolean): void {
    const wait = this.effortWait;
    if (!wait || this.lifecycleFrames) return;
    // Before this message joins `waiting`; it adds its own result.
    const bound = (queued ? 1 : 0) + this.waiting.size + wait.commands.length + 1;
    wait.results = Math.min(wait.results, bound);
  }

  /**
   * One read per turn, on its `result`, plus one on a session's first
   * `system/init` so a new chat shows its level before the first turn ends.
   * Later inits and status frames carry no effort outside Remote Control.
   */
  private requestEffort(m: SDKMessage): void {
    const x: unknown = m;
    if (!isRec(x) || x.parent_tool_use_id) return;
    if (x.type === 'result') {
      void this.refreshEffort();
    } else if (
      x.type === 'system' &&
      x.subtype === 'init' &&
      this.effortReadAtStart !== this.session
    ) {
      this.effortReadAtStart = this.session;
      if (typeof x.effort !== 'string' && x.effort !== null) void this.refreshEffort();
    }
  }

  private async refreshEffort(): Promise<void> {
    const session = this.session;
    if (!session?.getEffort || this.effortUnreadable === session) return;
    const revision = ++this.effortRevision;
    let effort: EffortReading;
    try {
      effort = await session.getEffort();
      this.effortReadFailures = null;
    } catch (err) {
      // A CLI without this read is reported once and not asked again; any
      // other failure (a session closing, say) only skips this reading.
      if (this.effortUnreadable === session) return;
      const unsupported = UNSUPPORTED_CONTROL.test(errorText(err));
      const failures = this.effortReadFailures;
      const count = (failures?.session === session ? failures.count : 0) + 1;
      this.effortReadFailures = { session, count };
      if (!unsupported && count < EFFORT_READ_ATTEMPTS) return;
      this.effortUnreadable = session;
      this.report(err, `read effort (session ${this.id})`);
      return;
    }
    if (this.session !== session || revision !== this.effortRevision || effort === undefined)
      return;
    if (this.effortStillPicked(effort)) return;
    this.showEffort(effort);
    this.publishStatus();
  }

  /** The header's `lastReply` follows the normalizer's (when, and the cache's lifetime). */
  private syncLastReply(): void {
    const last = this.normalizer.lastReply();
    const h = this.headerValue;
    if (last?.at === undefined) return;
    const next = {
      at: last.at,
      cacheTtlMs: last.cacheTtlMs,
      ...(last.compacted ? { compacted: true as const } : {}),
    };
    const prev = h.lastReply;
    if (
      prev?.at === next.at &&
      prev.cacheTtlMs === next.cacheTtlMs &&
      prev.compacted === next.compacted
    ) {
      return;
    }
    h.lastReply = next;
  }

  /** After the first `system/init` of a process, asks once for its account info (§5.5). */
  private requestAuth(m: SDKMessage): void {
    const x: unknown = m;
    const session = this.session;
    if (!isRec(x) || x.type !== 'system' || x.subtype !== 'init') return;
    if (!session || this.authAskedOf === session) return;
    this.authAskedOf = session;
    let asked: Promise<AccountInfo>;
    try {
      asked = session.accountInfo();
    } catch (err) {
      this.report(err, `accountInfo (session ${this.id})`);
      return;
    }
    asked.then(
      (info) => {
        if (this.session !== session) return;
        this.onSignIn = onClaudeSignIn(info);
        this.setAuth(authLabel(info));
        try {
          this.deps.onAccount?.(info, this.id);
        } catch (err) {
          this.report(err, `onAccount (session ${this.id})`);
        }
      },
      (err: unknown) => this.report(err, `accountInfo (session ${this.id})`),
    );
  }

  // ── permissions ─────────────────────────────────────────────────────────

  private cancelGuardedCalls(): void {
    this.guardedCalls.abort();
    this.guardedCalls = new AbortController();
  }

  /** Ends a tool call of `session` with its turn, its process or (`upstream`) the call itself. */
  private callSignal(session: AgentSession, upstream?: AbortSignal): AbortSignal {
    const local =
      this.session === session && !this.interruptRequested
        ? this.guardedCalls.signal
        : AbortSignal.abort();
    return upstream ? AbortSignal.any([local, upstream]) : local;
  }

  /** Only the owner's separate grant here can skip a card, regardless of SDK permissions. */
  private threadGuard(session: AgentSession, upstream?: AbortSignal): ThreadGuard {
    const signal = this.callSignal(session, upstream);
    return {
      signal,
      automatic: () =>
        this.session === session && this.headerValue.threadStart?.mode === 'auto'
          ? this.automaticEfforts
          : undefined,
      approve: async (proposal) => {
        const requestId = `${PLAN_REQUEST}${randomUUID()}`;
        const count = proposal.threads.length;
        let checked: ThreadApproval | undefined;
        const answer = await this.askPermission(
          PROPOSE_THREADS,
          proposal,
          {
            requestId,
            toolUseID: requestId,
            signal,
            title: `Start ${count} ${count === 1 ? 'thread' : 'threads'}?`,
          },
          (input) => (checked = approvedPlan(proposal, input)),
        );
        // A validation refusal belongs to the service, not to the owner's feedback.
        if (checked) return checked;
        const said = answer.behavior === 'deny' ? answer.message : undefined;
        return declinedPlan(said === DEFAULT_DENY_MESSAGE ? undefined : said);
      },
    };
  }

  /** Process tools always ask here, even when the SDK bypasses permission prompts. */
  private processGuard(session: AgentSession, upstream?: AbortSignal): ProcessGuard {
    const signal = this.callSignal(session, upstream);
    return {
      signal,
      writable: () => {
        const mode = this.headerValue.permissionMode ?? 'default';
        return (
          (mode === 'default' && !isCodexSession(this.id)) ||
          mode === 'acceptEdits' ||
          mode === 'auto' ||
          mode === 'bypassPermissions'
        );
      },
      approve: async (action, input, approvalSignal) => {
        const requestId = `process-${randomUUID()}`;
        const verb = {
          start_process: 'Start',
          stop_process: 'Stop',
          restart_process: 'Restart',
          process_output: 'Share recent output from',
        }[action];
        const answer = await this.canUseTool(processToolName(action), input, {
          requestId,
          toolUseID: requestId,
          signal: approvalSignal,
          title: `${verb} ${input.name}?`,
          decisionReason:
            action === 'process_output'
              ? 'Terminal output may contain secrets. The agent will receive this excerpt in the chat.'
              : "This affects the process in Threadgarden. It runs code from this folder that the agent can edit, outside the agent's sandbox.",
        });
        // This approval covers only the resolved target. No updated input or permission rule.
        if (answer?.behavior === 'deny') throw new ServiceError('INVALID_PARAMS', answer.message);
        return answer?.behavior === 'allow' && !approvalSignal.aborted;
      },
    };
  }

  private readonly canUseTool: CanUseTool = (toolName, input, options) =>
    this.askPermission(toolName, input, options);

  private askPermission(
    toolName: string,
    input: Rec,
    options: Parameters<CanUseTool>[2],
    checkPlan?: Pending['checkPlan'],
  ): Promise<PermissionResult> {
    const { requestId, signal } = options;
    const cancelled: PermissionResult = { behavior: 'deny', message: 'Request cancelled' };
    if (!this.session || signal.aborted) return Promise.resolve(cancelled);
    // A repeated request id supersedes the earlier one.
    this.finish(requestId, 'cancelled', cancelled);

    const variant =
      toolName === 'AskUserQuestion' ? 'question' : toolName === 'ExitPlanMode' ? 'plan' : 'tool';
    // A "switch to bypassPermissions" rule is never offered (isBypassSuggestion).
    const suggestions = (options.suggestions ?? []).filter((u) => !isBypassSuggestion(u));
    const item: PermissionItem = {
      kind: 'permissionRequest',
      id: `permission:${requestId}`,
      requestId,
      toolName,
      input,
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.decisionReason === undefined ? {} : { decisionReason: options.decisionReason }),
      suggestions,
      state: 'pending',
      variant,
    };
    const what = describeRequest(variant, toolName, input, options.title, options.displayName);

    return new Promise<PermissionResult>((resolve) => {
      const onAbort = () => this.finish(requestId, 'cancelled', cancelled);
      this.pending.set(requestId, {
        item,
        suggestions,
        what,
        ...(checkPlan && { checkPlan }),
        settle: (r) => {
          signal.removeEventListener('abort', onAbort);
          resolve(r);
        },
      });
      signal.addEventListener('abort', onAbort, { once: true });
      this.pushItems([item], false);
      this.setStatus('needsYou');
      this.out({ event: 'needsYou', data: { ...this.describeChat(), what } });
    });
  }

  /** Session id, title and project name for notifications (`describe`, else first message / cwd). */
  private describeChat(): { sessionId: string; title: string; projectName: string } {
    const d = this.guard('describe', () => this.deps.describe?.(this.id, this.dir)) ?? {};
    return {
      sessionId: this.id,
      title: d.title ?? titleFrom(this.firstText),
      projectName: d.projectName ?? (basename(this.dir) || this.dir),
    };
  }

  // ── ! commands ──────────────────────────────────────────────────────────

  /**
   * A `!` command ended. Unless the session ended it, its entries go to Claude
   * Code without starting a turn, and into the chat (the stream does not echo
   * them, `ECHOES`). Status, the queue and turn ends stay as they are.
   */
  private commandEnded(run: PtyRun, end: ShellRunEnd): void {
    // Idle reclaim counts from the command's end, not from before it ran.
    if (this.idleSinceValue !== null) this.idleSinceValue = this.deps.now();
    this.noteRunning();
    const session = this.session;
    if (end.reason === 'session' || !session || this.run !== run) return;
    const ids: string[] = [];
    for (const text of bashEntry(run.info.command, end.transcript)) {
      const uuid = randomUUID();
      ids.push(uuid);
      const m: SDKUserMessage = {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
        uuid,
        shouldQuery: false,
      };
      this.appended.add(uuid);
      session.send(m);
      if (!ECHOES) {
        const r = this.normalizer.push(m);
        if (r.items.length > 0) this.pushItems(r.items, r.replace);
      }
    }
    this.noteActivity();
    if (ids.length > 0) this.guard('onAppended', () => this.deps.onAppended?.(this.id));
    const [entryId, outputId] = ids;
    if (entryId !== undefined) run.markAppended(entryId, outputId);
  }

  /** Tells `onRunningTasks` the running count (tasks and a `!` command). */
  private noteRunning(): void {
    const count = this.runningTasks;
    this.guard('onRunningTasks', () => this.deps.onRunningTasks?.(this.id, count));
  }

  /**
   * The `system/init` or empty `result` (`num_turns` 0) Claude Code answers
   * `shouldQuery: false` entries with, listing only such entries: not a turn,
   * so it changes nothing (no status, no result line, no cost, no turn end).
   * Any `result` listing entries ends their wait (one taken into a running turn
   * is listed by that turn's own `result`).
   */
  private isAppendEcho(m: SDKMessage): boolean {
    if (this.appended.size === 0) return false;
    const x: unknown = m;
    if (!isRec(x) || !Array.isArray(x.user_message_uuids)) return false;
    const isInit = x.type === 'system' && x.subtype === 'init';
    const isResult = x.type === 'result';
    if (!isInit && !isResult) return false;
    const uuids: unknown[] = x.user_message_uuids;
    const onlyAppends =
      uuids.length > 0 && uuids.every((u) => typeof u === 'string' && this.appended.has(u));
    if (isResult) for (const u of uuids) if (typeof u === 'string') this.appended.delete(u);
    return onlyAppends && (isInit || x.num_turns === 0);
  }

  // ── v1.1 T2: turn ends and activity ─────────────────────────────────────

  /** Records the activity time and tells `onActivity`. */
  private noteActivity(): void {
    this.lastActivityValue = this.deps.now();
    if (this.deps.onActivity) this.guard('onActivity', () => this.deps.onActivity?.(this.id));
  }

  /**
   * Ruling R28: a `result` while a queued message is still unread is not a
   * finished turn: Claude goes straight on to that message, so the chat is not
   * waiting for the user. A message Claude read during the turn (at a step)
   * does not count: nothing is left for it to do. A CLI that reports no
   * lifecycle takes up everything queued at this boundary, so its queued
   * messages join the transcript here and the next `result` decides.
   *
   * Every `result` also ends the turn's foreground tasks that got no end edge
   * (`TaskTracker.endForeground`), so none shows as running forever.
   *
   * A Claude chat's `result` while an agent of the chat still runs in the
   * background ends the turn (`onTurnEnded`), but the chat is not the user's
   * yet: Claude Code wakes the main thread when the agent ends. The turn the
   * last agent's end wakes decides (its `system/init` ends the wait);
   * failing that, `agentsMayBeDone` ends it. Background shells do not count,
   * and nothing waits after an error, or after a turn the user's own message
   * started that started no agent itself (`awaitsAgents`).
   */
  private resultArrived(own: boolean, worked: boolean): void {
    this.guard('onTurnResult', () =>
      this.deps.onTurnResult?.(this.id, { stopped: this.interruptRequested, own, worked }),
    );
    this.guard('task tracking', () => {
      if (this.tracker.endForeground()) this.scheduleTasks();
    });
    this.stopAwaitingAgents();
    const userAgents = this.userTurnAgents;
    this.userTurnAgents = undefined;
    const interrupted = this.interruptRequested;
    this.completedTurn = { success: worked && !interrupted };
    this.interruptRequested = false;
    this.heldOpen.clear();
    this.holding = this.lifecycleFrames && this.waiting.size > 0;
    if (this.waiting.size > 0) {
      // Claude goes straight on to the user's queued message.
      this.userTurnAgents = this.runningAgentIds();
      if (!this.lifecycleFrames) this.takeUp(this.waiting.keys());
      return;
    }
    if (interrupted) {
      this.guard('onTurnStopped', () => this.deps.onTurnStopped?.(this.id));
      return;
    }
    this.turnEnded(this.awaitsAgents(userAgents));
  }

  /**
   * The turn that ended waits for the chat's agents: a Claude chat's (nothing
   * is known to wake a Codex chat), a success, with an agent running that
   * the user's message did not find running when it started the turn.
   */
  private awaitsAgents(userAgents: ReadonlySet<string> | undefined): boolean {
    if (!this.resultOk || isCodexSession(this.id)) return false;
    const agents = this.runningAgentIds();
    if (userAgents === undefined) return agents.size > 0;
    return [...agents].some((id) => !userAgents.has(id));
  }

  /**
   * The tasks changed while a finished turn waits for its agents: once none
   * runs, its end is announced after `AGENT_WAKE_GRACE_MS` unless a turn has
   * started meanwhile (whose own `result` then decides).
   */
  private agentsMayBeDone(): void {
    if (!this.endAwaitsAgents || this.wakeTimer !== undefined || this.agentsAtWork) return;
    this.wakeTimer = this.timers.setTimeout(() => {
      this.wakeTimer = undefined;
      if (this.statusValue !== 'idle' || this.agentsAtWork) return;
      this.endAwaitingAgents();
    }, AGENT_WAKE_GRACE_MS);
  }

  /** The wait for the chat's agents is over: the turn that waited is the user's now. */
  private endAwaitingAgents(): void {
    const at = this.awaitedEndAt;
    this.stopAwaitingAgents();
    this.guard('onYourTurn', () => this.deps.onYourTurn?.(this.id, at));
    this.out({ event: 'chatFinished', data: this.describeChat() });
  }

  private stopAwaitingAgents(): void {
    this.endAwaitsAgents = false;
    if (this.wakeTimer === undefined) return;
    this.timers.clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
  }

  // ── messages sent while Claude works ────────────────────────────────────

  /**
   * Follows what Claude Code reports about the messages it was sent: a
   * `command_lifecycle` frame per message (`started` when a turn takes it up,
   * then `completed` or `cancelled`), and the lists of messages a turn has read
   * on `system/status` and `result` frames, which also cover a lost frame.
   */
  private noteQueue(m: SDKMessage): void {
    const x: unknown = m;
    if (!isRec(x)) return;
    this.noteRead(x);
    if (x.type === 'command_lifecycle') {
      this.lifecycleFrames = true;
      const id = str(x.command_uuid);
      if (id === undefined) return;
      // Not Claude Code's: an adapter handing the message to the running turn (Codex),
      // or putting it back in the queue when that turn could not take it.
      if (x.state === 'delivering' || x.state === 'queued') {
        const waiting = this.waiting.get(id);
        const delivering = x.state === 'delivering';
        if (waiting && waiting.delivering !== delivering) {
          if (delivering) waiting.delivering = true;
          else delete waiting.delivering;
          this.publishStatus();
        }
        return;
      }
      if (this.sentDirect?.id === id && x.state !== 'cancelled') this.sentDirect = undefined;
      if (x.state === 'started' && this.holding && this.waiting.has(id)) this.heldOpen.add(id);
      if (x.state === 'started' || x.state === 'completed') this.takeUp([id]);
      else if (x.state === 'cancelled') this.cancelQueued(id);
      if (x.state === 'completed' || x.state === 'cancelled') this.closeHeld(id);
      return;
    }
    const listed = x.type === 'result' || (x.type === 'system' && x.subtype === 'status');
    if (listed && Array.isArray(x.user_message_uuids)) {
      this.takeUp(x.user_message_uuids.filter((u): u is string => typeof u === 'string'));
    }
  }

  /**
   * Whether `unread` was read: Claude Code says so (`command_lifecycle`). A
   * version without those frames shows it by its turn's output, and any turn's
   * end counts: better one unread report lost than one acted on twice.
   */
  private noteRead(x: Rec): void {
    const unread = this.unread;
    if (!unread) return;
    const isTaken =
      x.type === 'command_lifecycle'
        ? x.command_uuid === unread.id && (x.state === 'started' || x.state === 'completed')
        : x.type === 'result'
          ? x.startup_failure_reason === undefined
          : (x.type === 'assistant' || x.type === 'stream_event') &&
            !this.lifecycleFrames &&
            !x.parent_tool_use_id &&
            x.codex_activity_only !== true;
    if (!isTaken) return;
    this.unread = undefined;
    this.unreadCalls.delete(unread.id);
  }

  /** The message `id` is lost to the agent, and with it what the service had put in it. */
  private neverRead(id: string): void {
    const call = this.unreadCalls.get(id);
    this.unreadCalls.delete(id);
    if (call) this.guard('onUnread', call);
  }

  /**
   * A message taken up after a turn ended with it waiting has completed. Each
   * such message ends with a `result` of its own (with Claude Code 2.1.319,
   * slash commands too), which ends the hold first; if every one of them
   * completed without one and nothing waits, the chat is done all the same,
   * rather than working forever.
   */
  private closeHeld(id: string): void {
    if (this.heldOpen.delete(id)) this.endHoldIfDone();
  }

  /**
   * Ends a hold once nothing is queued or in progress any more: every message
   * taken up since completed, and none waits (one was cancelled or taken back
   * rather than started, which no `result` follows).
   */
  private endHoldIfDone(): void {
    if (!this.holding || this.heldOpen.size > 0 || this.waiting.size > 0) return;
    this.holding = false;
    if (this.statusValue === 'working') this.setStatus('idle');
    this.resultArrived(true, false); // what it held for were messages of ours
  }

  /** Queued messages Claude took up join the transcript here, in the order they were sent. */
  private takeUp(uuids: Iterable<string>): void {
    const taken = new Set(uuids);
    const items: ChatItem[] = [];
    for (const [id, item] of this.waiting) {
      if (!taken.has(id)) continue;
      this.waiting.delete(id);
      this.unreadCalls.delete(id);
      items.push(item);
    }
    if (items.length === 0) return;
    this.pushItems(items, false);
    this.publishStatus();
  }

  /**
   * Claude Code cancelled a queued message (Stop, or the user took it back), or
   * the runtime one sent directly before it took it up (`sentDirect`).
   */
  private cancelQueued(id: string): void {
    const direct = this.sentDirect?.id === id ? this.sentDirect : undefined;
    if (direct) this.sentDirect = undefined;
    if (this.unread?.id === id) this.unread = undefined; // given back below
    this.neverRead(id);
    const message = this.waiting.get(id) ?? direct;
    if (!message) return;
    this.dropQueued(id);
    if (this.withdrawing.has(id)) return; // `withdraw` hands it over
    if (this.stopping) this.stopping.push(message);
    else this.giveBack([message]);
  }

  /** A queued message left the queue without Claude reading it. */
  private dropQueued(id: string): void {
    if (!this.waiting.delete(id)) return;
    this.publishStatus();
    this.endHoldIfDone();
  }

  /**
   * The service is stopping without ending this process: messages the service
   * wrote that weren't read yet are given back now, the user's stay as they are.
   */
  returnAutomatic(): void {
    const messages = [...(this.unread ? [this.unread] : []), ...this.waiting.values()];
    this.unread = undefined;
    for (const id of [...this.unreadCalls.keys()]) this.neverRead(id);
    const automatic = messages.filter((m) => this.automatic.has(m));
    if (automatic.length > 0) this.giveBack(automatic);
  }

  /** The process is gone: what Claude never read goes back to the user. */
  private abandonQueued(): void {
    this.holding = false;
    this.heldOpen.clear();
    // The user's own stays in the chat, where they see that nothing answered it.
    const direct = this.unread && this.automatic.has(this.unread) ? [this.unread] : [];
    const messages = [...direct, ...this.waiting.values()];
    this.unread = undefined;
    for (const id of [...this.unreadCalls.keys()]) this.neverRead(id);
    if (messages.length === 0) return;
    this.waiting.clear();
    this.publishStatus();
    this.giveBack(messages);
  }

  /** Messages Claude will never read: into the saved draft, then to the UI's message box. */
  private giveBack(messages: UserItem[]): void {
    const own = messages.filter((m) => !this.automatic.has(m));
    if (own.length < messages.length)
      this.guard('onAutomaticReturned', () => this.deps.onAutomaticReturned?.(this.id));
    if (own.length === 0) return;
    const back = own.map(returned);
    this.guard('onReturned', () => this.deps.onReturned?.(this.id, back));
    this.out({ event: 'messagesReturned', data: { sessionId: this.id, messages: back } });
  }

  /** The last `result` was a success (`onTurnEnded`). */
  private resultOk = true;

  /**
   * A turn ended: `onTurnEnded` (Threadgarden's unread state, the sidebar),
   * then `chatFinished` for the UI. When it `awaits` the chat's agents, the
   * unread state and `chatFinished` wait for them (`endAwaitingAgents`).
   */
  private turnEnded(awaits: boolean): void {
    const at = this.deps.now();
    // Before `onTurnEnded`: a restart it lets go ahead ends the wait (`stop`).
    if (awaits) {
      this.endAwaitsAgents = true;
      this.awaitedEndAt = at;
    }
    // Its `sessions.changed` (unread) brings lists the turn end's `sortAt`.
    this.guard('onTurnEnded', () => this.deps.onTurnEnded?.(this.id, at, this.resultOk, !awaits));
    if (!awaits) this.out({ event: 'chatFinished', data: this.describeChat() });
  }

  private finish(requestId: string, state: PermissionItem['state'], r: PermissionResult): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    this.pushItems([{ ...p.item, state }], true);
    p.settle(r);
    if (this.pending.size === 0 && this.statusValue === 'needsYou' && this.session) {
      this.setStatus('working');
    } else {
      this.publishStatus(); // waitingFor may have moved to the next request
    }
  }

  private cancelAllPending(): void {
    this.cancelGuardedCalls();
    for (const id of [...this.pending.keys()]) {
      this.finish(id, 'cancelled', {
        behavior: 'deny',
        message: 'Session closed',
        interrupt: true,
      });
    }
  }

  /** What the chat is waiting on (first pending request) while it needs the user. */
  waitingFor(): string | undefined {
    if (this.statusValue !== 'needsYou') return undefined;
    return this.pending.values().next().value?.what;
  }

  // ── events ──────────────────────────────────────────────────────────────

  private setStatus(next: ChatStatus): void {
    if (next !== 'idle') {
      this.promptSuggestion = null;
      this.awaitingSuggestion = false;
    }
    if (next === 'idle') this.idleSinceValue ??= this.deps.now();
    else this.idleSinceValue = null;
    const previous = this.statusValue;
    this.statusValue = next;
    if (next === 'needsYou' && previous !== next) {
      const at = this.deps.now();
      this.raiseSortAt(at);
      this.guard('onNeedsYou', () => this.deps.onNeedsYou?.(this.id, at));
    }
    this.publishStatus();
  }

  private raiseSortAt(at: number): void {
    if (this.sortAtValue !== undefined && at <= this.sortAtValue) return;
    this.sortAtValue = at;
    this.sortAtRaised = true;
  }

  /** Emits `chat.status` when status, waitingFor, header, prediction or the queue changed. */
  private publishStatus(): void {
    const waitingFor = this.waitingFor();
    // A queued message never changes, so its id stands for it.
    const key = JSON.stringify([
      this.statusValue,
      waitingFor,
      this.headerValue,
      this.promptSuggestion,
      [...this.waiting.keys()],
      this.sortAtValue,
    ]);
    if (key === this.published) return;
    this.published = key;
    this.flush(); // items emitted before this status stay before it
    this.flushTasks();
    const sortAt = this.sortAtRaised ? this.sortAtValue : undefined;
    this.sortAtRaised = false;
    this.record({
      event: 'chat.status',
      data: {
        sessionId: this.id,
        status: this.statusValue,
        header: this.header,
        promptSuggestion: this.promptSuggestion,
        ...(waitingFor === undefined ? {} : { waitingFor }),
        queued: this.queued(),
        ...(sortAt === undefined ? {} : { sortAt }),
      },
    });
  }

  private pushItems(items: ChatItem[], replace: boolean): void {
    for (const item of items) {
      if (replace || this.items.has(item.id)) this.bufferedReplace = true;
      this.buffered.set(item.id, item);
    }
    if (this.flushTimer !== undefined) return;
    const wait = this.lastFlushAt + ITEMS_COALESCE_MS - this.deps.now();
    if (wait <= 0) {
      this.flush();
    } else {
      this.flushTimer = this.timers.setTimeout(() => {
        this.flushTimer = undefined;
        this.flush();
      }, wait);
    }
  }

  private flush(): void {
    if (this.flushTimer !== undefined) {
      this.timers.clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.buffered.size === 0) return;
    const items = [...this.buffered.values()];
    const replace = this.bufferedReplace;
    this.buffered.clear();
    this.bufferedReplace = false;
    for (const item of items) this.items.set(item.id, item);
    this.lastFlushAt = this.deps.now();
    this.record({
      event: 'chat.items',
      data: { sessionId: this.id, items, ...(replace ? { replace: true } : {}) },
    });
  }

  /** Publishes the task list after a change, throttled like `pushItems`. */
  private scheduleTasks(): void {
    this.tasksDirty = true;
    if (this.tasksTimer !== undefined) return;
    const wait = this.lastTasksFlushAt + ITEMS_COALESCE_MS - this.deps.now();
    if (wait <= 0) {
      this.flushTasks();
    } else {
      this.tasksTimer = this.timers.setTimeout(() => {
        this.tasksTimer = undefined;
        this.flushTasks();
      }, wait);
    }
  }

  private flushTasks(): void {
    if (this.tasksTimer !== undefined) {
      this.timers.clearTimeout(this.tasksTimer);
      this.tasksTimer = undefined;
    }
    if (!this.tasksDirty) return;
    this.tasksDirty = false;
    const tasks = this.tracker.list();
    const key = JSON.stringify(tasks);
    if (key === this.publishedTasks) return;
    this.publishedTasks = key;
    this.lastTasksFlushAt = this.deps.now();
    this.record({ event: 'chat.tasks', data: { sessionId: this.id, tasks } });
    const running = runningCount(tasks);
    if (running !== this.publishedRunning) {
      this.publishedRunning = running;
      this.noteRunning();
    }
  }

  /**
   * Empties the task list (the process is gone or new) and publishes that at
   * once. A turn end waiting for agents goes with them: their process is gone.
   */
  private forgetTasks(): void {
    this.stopAwaitingAgents();
    if (this.tracker.clear()) this.tasksDirty = true;
    this.flushTasks();
  }

  private record(e: ChatEventDraft): void {
    const seq = this.log.append(e);
    const stamped = this.log.get(seq);
    if (stamped) this.out(stamped);
  }

  private newNormalizer(): Normalizer {
    const sentImages = this.deps.sentImages;
    return new Normalizer({
      now: this.deps.now,
      observe: true,
      observations: this.timing,
      maxMinutes: LIVE_MINUTES,
      ...(sentImages
        ? { imageNumbers: (uuid) => this.guard('sentImages.get', () => sentImages.get(uuid)) }
        : {}),
    });
  }

  /** Runs a dependency call; a throw is reported and yields `undefined`. */
  private guard<T>(context: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (err) {
      this.report(err, `${context} (session ${this.id})`);
      return undefined;
    }
  }

  private report(err: unknown, context: string): void {
    try {
      (this.deps.onError ?? defaultOnError)(err, context);
    } catch {
      // Nothing left to tell.
    }
  }

  private out(e: EventMsg): void {
    try {
      this.deps.emit(e);
    } catch {
      // A failing consumer must not break the chat; replay recovers the event.
    }
  }
}

/**
 * Every message goes out with `priority: 'next'`: Claude Code starts on it at
 * once when idle, and reads it at the running turn's next step otherwise
 * (verified with CLI 2.1.319). Without a priority a CLI may hold the message
 * until the whole turn ends (its default is `later` unless a rollout flag is
 * on), which hurts when Threadgarden sent it believing Claude idle while a
 * turn was already starting (the next queued message, a background task's
 * notification).
 */
const toUserMessage = (input: UserInput, uuid: SDKUserMessage['uuid']) => {
  // Pastes arrive as `<pasted_content>` blocks; the CLI wraps them (or not) as the terminal does.
  const { text, pastes } = unwrapPastes(input.text);
  const content: unknown[] = [];
  if (text.length > 0 || input.agentContext)
    content.push({ type: 'text', text: text + (input.agentContext ?? '') });
  for (const img of input.images ?? []) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mediaType, data: img.dataBase64 },
    });
  }
  // Never `client_composed`: `@path` mentions and `/commands` must behave as in the CLI.
  const m: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content } as SDKUserMessage['message'],
    parent_tool_use_id: null,
    uuid,
    priority: 'next',
  };
  if (pastes.length > 0) m.inline_pastes = pastes;
  return m;
};

/** A queued message given back whole: its text and images. */
const returned = (m: UserItem): ReturnedMessage => ({
  text: m.text,
  ...(m.images?.length ? { images: m.images } : {}),
});

const notQueued = (): ServiceError =>
  new ServiceError('NOT_QUEUED', 'The agent has already received this message');

const describeRequest = (
  variant: PermissionItem['variant'],
  toolName: string,
  input: Rec,
  title: string | undefined,
  displayName: string | undefined,
): string => {
  if (variant === 'plan') return 'Approve a plan';
  if (variant === 'question') {
    const first = Array.isArray(input.questions) ? input.questions[0] : undefined;
    const q = isRec(first) ? str(first.question) : undefined;
    return q ? `Answer a question: ${q}` : 'Answer a question';
  }
  return title ?? `Allow ${displayName ?? toolName}`;
};

const titleFrom = (text: string | undefined): string => {
  const line = text
    ?.split('\n')
    .find((l) => l.trim())
    ?.trim();
  if (!line) return 'Chat';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/** Context window from a result's `modelUsage`: the header model's entry, else the largest. */
const contextWindow = (modelUsage: unknown, model: string | undefined): number | undefined => {
  if (!isRec(modelUsage)) return undefined;
  const own = model === undefined ? undefined : modelUsage[model];
  const fromOwn = isRec(own) ? num(own.contextWindow) : undefined;
  if (fromOwn !== undefined) return fromOwn;
  const all = Object.values(modelUsage)
    .map((u) => (isRec(u) ? num(u.contextWindow) : undefined))
    .filter((n): n is number => n !== undefined);
  return all.length > 0 ? Math.max(...all) : undefined;
};
