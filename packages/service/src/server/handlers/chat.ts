/**
 * Router handlers for one chat (§4.3–§4.5, §6.4): open / page / replay,
 * create / send / resume, controls, permission answers, fork, stopping a
 * task (v1.1 §2), the command and model lists, the seen state behind
 * "Your turn" (v1.1 `chat.markSeen`) and "Back from hold" (v1.2), and the
 * names of the chats Threadgarden starts (v1.2 C1, `chat/titles.ts`), and
 * continuing a chat with the other agent (protocol 16, `chat.continue`).
 *
 * Validation that the protocol schema leaves open happens here: permission
 * modes are limited to what Threadgarden offers (full access requires an explicit
 * user choice), effort to the SDK's levels, models to non-empty names.
 *
 * Errors the UI acts on carry a code: `NOT_FOUND`, `NOT_LIVE`, `GAP` (the
 * client's seq is not replayable → `chat.open` again), `CLAUDE_MISSING`,
 * `RESUME_BLOCKED` (§4.4, with the reason to show), `FORK_FAILED`,
 * `UNKNOWN_TASK`, `STOP_FAILED`, `INVALID_PARAMS`; for `chat.continue` also
 * `TASKS_RUNNING`, `NO_HISTORY` and `SIGNED_OUT` (`CONTINUATION_ERRORS`); any
 * send, wake or shell for the hidden agent of a switched chat gets `INACTIVE_AGENT`.
 */
import { AgentTeams, teamReply, teamBusy, turnFinished } from '../../chat/agent-team.js';
import { stat } from 'node:fs/promises';
import { agentContext } from '../../chat/agent-context.js';
import { continuationPrompt, continuationTranscript } from '../../chat/continuation.js';
import type { Handoffs } from '../../chat/handoffs.js';
import type { MoveLocks } from './move.js';
import { CODEX_COMMANDS } from '../../sdk/codex-commands.js';
import type {
  ChatHeaderInfo,
  ChatPermissionMode,
  ChatItem,
  ChatStatus,
  ChatTask,
  ContinuationLinks,
  EventMsg,
  ImageRef,
  MovePeer,
  Params,
  PromptSuggestion,
  QueuedMessage,
  ThreadAgent,
} from '@threadgarden/protocol';
import {
  CONTINUATION_ERRORS,
  foldChecklist,
  withoutTeamInstructions,
  MOVE_ERRORS,
  PERMISSION_MODES,
  ThreadEffortSchema,
  TITLE_ERRORS,
} from '@threadgarden/protocol';
import {
  realTimers,
  type LiveSession,
  type Timers,
  type UserInput,
} from '../../chat/live-session.js';
import { Normalizer, type LastReply } from '../../chat/normalize.js';
import { projectTimeline, type TimelineProjection } from '../../chat/timeline.js';
import { observationChars, type TimelineObservation } from '../../chat/timeline-activity.js';
import { createTimelineReads } from '../../chat/timeline-reads.js';
import type { SessionHost } from '../../chat/session-host.js';
import { TitleTooSoonError, type ChatTitles, type TitleMessage } from '../../chat/titles.js';
import { titleMessages } from '../../chat/title-context.js';
import type { ResumeCheck } from '../../external/resume-safety.js';
import type { Catalog } from '../../history/catalog.js';
import type { Db } from '../../history/db.js';
import { sameFolder } from '../../history/projects.js';
import type {
  AgentAdapter,
  Effort,
  HistoryOptions,
  ModelInfo,
  PermissionMode,
  SlashCommand,
  SessionMessage,
} from '../../sdk/adapter.js';
import type { ClaudeFound, ClaudeProblem } from '../../sdk/claude-path.js';
import { ServiceError, type Router } from '../router.js';
import { isCodexModel, isCodexSession } from '../../sdk/providers.js';
import { CLAUDE_EFFORT_LEVELS } from '../../sdk/adapter.js';
import { followsCompaction, isPartial } from '../../sdk/history-reads.js';

/** Permission modes Threadgarden offers; each runtime validates its own subset. */
export { PERMISSION_MODES } from '@threadgarden/protocol';
export const EFFORT_LEVELS: readonly Effort[] = CLAUDE_EFFORT_LEVELS;

/**
 * Approximate budget (characters of item text) of the normalized-history
 * cache; least recently used chats are dropped beyond it (the most recent
 * one is always kept).
 */
export const HISTORY_CACHE_CHARS = 32 * 1024 * 1024;

/** How long an earlier part of a chat (`chat.older`) is held for the next page. */
export const EARLIER_KEPT_MS = 5 * 60_000;
/** Chats whose earlier part is held at once. */
const EARLIER_CHATS = 2;
/** A page of `chat.older` ends early past this many characters (but has an item). */
export const OLDER_PAGE_CHARS = 8 * 1024 * 1024;
/**
 * `chat.since` sends at most this many characters; missing more is a gap. Every
 * event carries its items whole, so hours of a busy chat come to many times
 * what `chat.open` sends of it, and a device back from sleep asks for all its
 * open chats, maybe on a slow link.
 */
export const SINCE_CHARS = 1024 * 1024;

/**
 * How long `chat.end` waits for the ended chat to be indexed. The index
 * queue can be busy (a first-run full sync takes minutes); the indexing
 * still finishes afterwards.
 */
export const END_INDEX_WAIT_MS = 5_000;

/** A continuation link whose target this machine has not known for this long is dropped. */
export const ORPHAN_LINK_MS = 24 * 60 * 60_000;

export type ChatHandlerDeps = {
  /** Reconciles runtime state from the history already fetched for the chat. */
  onHistoryRead?: (sessionId: string, messages: readonly SessionMessage[]) => void;
  /** A chat was let go of (`chat.end`, a move): what else is held for it can go too. */
  onReleased?: (sessionId: string) => void;
  onTeamReleased?: () => void;
  /** Continuing after a usage limit (`AutoResumes`): what the user does in the chat wins over it. */
  autoResume?: {
    /** The user stopped or ended the chat. */
    off: (sessionId: string) => void;
    whileWriting: <T>(sessionId: string, send: () => Promise<T>) => Promise<T>;
  };
  /** The user ended the chat: its `/loop` doesn't come back (`Loops`). */
  endLoop?: (sessionId: string) => void;
  hasLoop: (sessionId: string) => boolean;
  hasScheduledSend: (sessionId: string) => boolean;
  host: SessionHost;
  /** The history files `chat.continue` hands to its targets (`<dataDir>/handoffs`). */
  handoffs: Handoffs;
  /**
   * Why a runtime can't run a chat now although it is installed (not signed in),
   * when the service knows; undefined otherwise. `chat.continue` asks before it
   * stops the source.
   */
  signInProblem?: (runtime: 'claude' | 'codex') => string | undefined;
  /** The move locks: a continuation holds its source's, so sends, moves and wake-ups wait. */
  transferLocks: Pick<MoveLocks, 'lock' | 'unlock'>;
  adapter: AgentAdapter;
  db: Db;
  catalog: Catalog;
  claude: () => ClaudeFound | ClaudeProblem | undefined;
  /** Settles once a search for `claude` in progress has finished. */
  located?: () => Promise<void>;
  /**
   * True when this build runs chats only on an API key (spec §5.5) and none
   * is set: starting or resuming a chat is refused.
   */
  apiKeyMissing?: () => boolean;
  resumeCheck: (sessionId: string) => Promise<ResumeCheck>;
  /**
   * Where a chat's history is read and resumed from: Threadgarden's store for a
   * chat moved here, else Claude Code's local transcripts (default).
   */
  historyOf?: (sessionId: string) => HistoryOptions;
  /** Where a chat went when it moved away from here (protocol 9); null when it did not. */
  awayTo?: (sessionId: string) => MovePeer | null;
  /** True while a move is exporting the chat: `chat.send` answers `MOVING`. */
  isMoving?: (sessionId: string) => boolean;
  /**
   * Indexes sessions now: a fork Threadgarden just made, so it can be opened at
   * once, and a chat that ends (its index may have waited for its turn).
   */
  indexNow: (sessionIds: string[]) => Promise<void>;
  emit: (e: EventMsg) => void;
  onError: (err: unknown, context: string) => void;
  /** Overrides `HISTORY_CACHE_CHARS`. */
  historyCacheChars?: number;
  /** Clock for the seen time of `chat.markSeen` (v1.1); default `Date.now`. */
  now?: () => number;
  /** Timer for `END_INDEX_WAIT_MS`; default Node's. */
  timers?: Pick<Timers, 'setTimeout' | 'clearTimeout'>;
  // ── coordinator threads ──
  /** The user's own message is about to be handed over; gives what to call once the chat took it. */
  ownerWrites?: (sessionId: string) => () => void;
  /**
   * What goes along with the user's own message after its text, for the agent
   * only: `taken` once the chat has it, `unread` when the agent never read it.
   */
  alongWith?: (
    sessionId: string,
  ) => { text: string; taken: () => void; unread: () => void } | undefined;
  /** The user picks the chat's permission mode, told before the agent hears of it. */
  modeChosen?: (sessionId: string) => void;
  /** The user stops or ends the chat, told before that happens. */
  ownerStopped?: (sessionId: string) => void;
  /** Throws for a coordinator or thread, for what isn't available to them yet. */
  refuseThreads?: (sessionId: string) => void;
  /**
   * Rejects when the thread's folder was removed (also for another chat in that
   * folder, by `cwd`), after a removal that is under way.
   */
  requireThreadFolder?: (sessionId: string | undefined, cwd?: string) => Promise<void>;
  // ── v1.2 C1: chat titles ──
  /** Names the chats Threadgarden starts (provisional title, then a generated one). */
  titles?: ChatTitles;
  /** Format dictated text separately from chat history. */
  yap?: (p: Params<'chat.yap'>) => Promise<{ text: string }>;
  yapSave?: (p: Params<'chat.yapSave'>) => Promise<{ path: string }>;
};

/** Rough memory weight of an item: its text plus a fixed overhead. */
const itemChars = (i: ChatItem): number => {
  switch (i.kind) {
    case 'user':
    case 'thinking':
      return 100 + i.text.length;
    case 'system':
      return 100 + i.text.length + (i.detail?.length ?? 0);
    case 'assistantText':
      return 100 + i.markdown.length;
    case 'toolCall':
      return 300 + (i.resultText?.length ?? 0);
    default:
      return 300;
  }
};

type CacheEntry = {
  /** The host's session object when read while Threadgarden held the chat, else undefined. */
  owner: LiveSession | undefined;
  /** For history-only chats: the indexed `lastModified:fileSize` at read time. */
  key: string | undefined;
  items: ChatItem[];
  /** Reply timing, only once the Timeline read this chat (counted in `chars`). */
  observations?: ReadonlyMap<string, TimelineObservation>;
  /** The Timeline built from this history (counted in `chars`), for one `revision`. */
  timeline?: { revision: string; minute?: number; projection: TimelineProjection; chars: number };
  /** The history's last main-thread reply (the header's fallback). */
  lastReply: LastReply | undefined;
  /** The SDK message the history starts at, when the chat has more before it. */
  earlierThan: string | undefined;
  chars: number;
};

/**
 * Items as `chat.open` / `chat.older` send them: a history prompt saved without a
 * timestamp has no `ts` here, but a desktop from before the Timeline requires
 * one on user items (its local service rejects a copy without it, `copies.saveChat`).
 * It never shows it, so it gets 0, which every newer reader takes as unknown.
 */
const onWire = (items: ChatItem[]): ChatItem[] =>
  items.some((i) => i.kind === 'user' && i.ts === undefined)
    ? items.map((i) => (i.kind === 'user' && i.ts === undefined ? { ...i, ts: 0 } : i))
    : items;

/** A turn is under way: the history's last turn has not ended. */
const BUSY: ReadonlySet<ChatStatus> = new Set(['working', 'needsYou', 'unknown']);

type Command = {
  name: string;
  description: string;
  argumentHint: string;
  skill?: string | null;
};
type Model = {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportedEffortLevels?: string[];
  /** The model its runtime uses when none is named (protocol `chat.models`). */
  isDefault?: boolean;
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const permissionMode = (v: string | undefined): PermissionMode | undefined => {
  if (v === undefined) return undefined;
  if (!(PERMISSION_MODES as readonly string[]).includes(v)) {
    throw new ServiceError(
      'INVALID_PARAMS',
      `Unsupported permission mode "${v}" (Threadgarden offers ${PERMISSION_MODES.join(', ')})`,
    );
  }
  return v as PermissionMode;
};

const effort = (v: string | undefined, codex = false): Effort | undefined => {
  if (v === undefined) return undefined;
  if (!v.trim() || (!codex && !EFFORT_LEVELS.includes(v))) {
    throw new ServiceError(
      'INVALID_PARAMS',
      `Unsupported effort "${v}" (one of ${EFFORT_LEVELS.join(', ')})`,
    );
  }
  return v as Effort;
};

const model = (v: string | undefined): string | undefined => {
  if (v === undefined) return undefined;
  if (v.trim() === '') throw new ServiceError('INVALID_PARAMS', 'Model must not be empty');
  return v;
};

const toInput = (p: { text: string; images?: ImageRef[] | undefined }): UserInput => ({
  text: p.text,
  ...(p.images?.length
    ? {
        images: p.images.map((i) => ({
          mediaType: i.mediaType,
          dataBase64: i.data,
          ...(i.number === undefined ? {} : { number: i.number }),
        })),
      }
    : {}),
});

const toCommand = (c: SlashCommand): Command => ({
  name: c.name,
  description: c.description,
  argumentHint: c.argumentHint,
  ...(c.skill ? { skill: c.skill } : {}),
});

/**
 * Claude's commands, each marked as a skill or not from the `skills` its init
 * listed (undefined: not listed yet, so no marks). The SDK's `builtin` can't
 * tell: Claude Code's bundled skills have it, as `/model` does. Init may list
 * a skill under an alias (`office:pdf` for `/pdf`); an alias that is another
 * command's name means that command. Where one of Claude Code's own commands
 * shares its name with another row, `/name` runs Claude Code's: not marked.
 */
const claudeCommands = (
  list: readonly SlashCommand[],
  skills: readonly string[] | undefined,
): Command[] => {
  if (!skills) return list.map(toCommand);
  const listed = new Set(skills);
  const rows = new Map<string, SlashCommand[]>();
  for (const c of list) rows.set(c.name, [...(rows.get(c.name) ?? []), c]);
  const skillOf = (c: SlashCommand): string | null => {
    const same = rows.get(c.name)!;
    if (same.length > 1 && same.some((r) => r.builtin)) return null;
    if (listed.has(c.name)) return c.name;
    return c.aliases?.find((a) => listed.has(a) && !rows.has(a)) ?? null;
  };
  return list.map((c) => ({ ...toCommand(c), skill: skillOf(c) }));
};

/** The list says which commands are skills (one kept by an older version doesn't). */
const marksSkills = (list: readonly Command[] | undefined): boolean =>
  !!list?.some((c) => c.skill !== undefined);

const toModel = (m: ModelInfo): Model => ({
  value: m.value,
  ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
  displayName: m.displayName,
  description: m.description,
  ...(m.supportedEffortLevels ? { supportedEffortLevels: [...m.supportedEffortLevels] } : {}),
  ...(m.isDefault ? { isDefault: true } : {}),
});

/** A Claude model id as people say it: `claude-opus-5-5` is "Opus 5.5"; others as they are. */
export const claudeModelName = (id: string): string => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i.exec(id);
  if (!m) return id;
  const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase();
  return `${family} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
};

/**
 * Claude's rows for a picker. Claude Code lists a `default` row beside the model it
 * resolves to; the picker shows that model, marked `isDefault`, and no `default` row.
 * A default no other row covers stays, named after its model.
 */
export const claudeModels = (list: ModelInfo[]): Model[] => {
  const fallback = list.find((m) => m.value === 'default');
  const others = list.filter((m) => m !== fallback);
  const rows = others.map((m) => toModel({ ...m, isDefault: false }));
  if (!fallback) return rows;
  const target = fallback.resolvedModel;
  const i = target ? others.findIndex((m) => m.value === target || m.resolvedModel === target) : -1;
  if (i >= 0) {
    rows[i] = { ...rows[i]!, isDefault: true };
    return rows;
  }
  return [
    {
      ...toModel(fallback),
      ...(target ? { displayName: claudeModelName(target) } : {}),
      isDefault: true,
    },
    ...rows,
  ];
};

/** Where the last Claude model list is kept, so a picker has it before any chat runs. */
export const CLAUDE_MODELS_KEY = 'claudeModels';
const storedModels = (value: unknown): Model[] | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const ok = value.every(
    (m: unknown) =>
      !!m &&
      typeof m === 'object' &&
      typeof (m as Model).value === 'string' &&
      typeof (m as Model).displayName === 'string' &&
      typeof (m as Model).description === 'string',
  );
  return ok ? (value as Model[]) : undefined;
};

/** Where the last slash-command list is kept: overall, and per project (`:` + cwd). */
const COMMANDS_KEY = 'claudeCommands';
const storedCommands = (value: unknown): Command[] | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const ok = value.every(
    (c: unknown) =>
      !!c &&
      typeof c === 'object' &&
      typeof (c as Command).name === 'string' &&
      typeof (c as Command).description === 'string' &&
      typeof (c as Command).argumentHint === 'string' &&
      typeof ((c as Command).skill ?? '') === 'string',
  );
  return ok ? (value as Command[]) : undefined;
};

/** The answer also picks the chat's permission mode: an approved plan does, and a rule may. */
const choosesMode = (
  asked: Extract<ChatItem, { kind: 'permissionRequest' }>,
  p: Params<'chat.respond'>,
): boolean => {
  if (p.decision === 'deny') return false;
  if (asked.toolName === 'ExitPlanMode') return true;
  const rule = asked.suggestions[p.suggestionIndex ?? 0];
  return (
    p.decision === 'allowAlways' && (rule as { type?: unknown } | undefined)?.type === 'setMode'
  );
};

export type ChatHandlers = {
  /** Threads start on the agent's default model, regardless of the coordinator's model. */
  threadEfforts: (sessionId: string, agent: ThreadAgent) => Promise<string[]>;
  teamRunning: (id: string) => boolean;
  switchAgent: (p: {
    sessionId: string;
    targetSessionId: string;
    interrupt?: boolean | undefined;
  }) => Promise<{ sessionId: string }>;
  /** Main user/assistant text from the same merged view the chat displays. */
  conversation: (sessionId: string) => Promise<TitleMessage[]>;
  /** The same of the first `entries` of its history only, read past the cache of open chats. */
  opening: (sessionId: string, entries: number) => Promise<TitleMessage[]>;
  /** The folder of a chat this machine knows (null: known, folder unknown). */
  folderOf: (sessionId: string) => string | null | undefined;
  /** Starts a coordinator's thread as `chat.create` does, under the title it was planned with. */
  createThread: (p: {
    sessionId: string;
    cwd: string;
    text: string;
    title: string;
    permissionMode: ChatPermissionMode;
    effort?: string;
  }) => Promise<void>;
  /** What `chat.send` does (scheduled sends go out through it). */
  send: (p: {
    sessionId: string;
    text: string;
    images?: ImageRef[] | undefined;
    /**
     * Asked before the chat's process starts and once more just before the
     * hand-over: false withdraws the message (`WITHDRAWN`).
     */
    wanted?: () => boolean;
    /** Not from the user (a loop's run): the chat stays unseen, and archived or on hold. */
    quiet?: true;
    /** The service wrote the text: it never lands in the user's draft (`UserInput.automatic`). */
    automatic?: true;
    /** The user sent it themselves (`ChatHandlerDeps.ownerWrites`). */
    byOwner?: true;
  }) => Promise<{ queued: boolean }>;
  /** Checks the selected model/session's runtime before starting it. */
  requireRunnable: (selection?: string) => Promise<void>;
  /** As `chat.end`, without telling that the owner did it. */
  end: (sessionId: string) => Promise<void>;
  /**
   * Ends the host's session of the chat, if any (its process closes), and
   * drops its cached view, so the next read starts afresh (a move).
   */
  release: (sessionId: string) => void;
  /** The chat's live session, resuming it first when Threadgarden is not running it. */
  resumedOrLive: (sessionId: string, wanted?: () => boolean) => Promise<LiveSession>;
  /** Returns an archived or held chat to Active (a send or a command uses it). */
  activate: (sessionId: string) => void;
};

export const registerChatHandlers = (router: Router, deps: ChatHandlerDeps): ChatHandlers => {
  const { host, adapter, db, catalog } = deps;
  const historyOf = deps.historyOf ?? ((): HistoryOptions => ({}));
  const historyCache = new Map<string, CacheEntry>();
  const cacheBudget = deps.historyCacheChars ?? HISTORY_CACHE_CHARS;
  let cachedChars = 0;
  const forget = (sessionId: string): void => {
    const e = historyCache.get(sessionId);
    if (!e) return;
    cachedChars -= e.chars;
    historyCache.delete(sessionId);
  };
  const commandsByCwd = new Map<string, Command[]>();
  let lastCommands: Command[] | undefined = storedCommands(db.getUiState(COMMANDS_KEY));
  let lastModels: Model[] | undefined = storedModels(db.getUiState(CLAUDE_MODELS_KEY));

  const changed = (sessionIds: string[]) =>
    deps.emit({ event: 'sessions.changed', data: { sessionIds } });

  /**
   * v1.1 "Your turn": the user has seen the chat's latest turn, and (v1.2)
   * that it came back from hold. Lists change (Needs you, counts) only when
   * that cleared something.
   */
  const markSeen = (sessionId: string): void => {
    const seen = db.markSeen(sessionId, (deps.now ?? Date.now)());
    const back = db.clearBackFromHold(sessionId);
    if (seen || back) changed([sessionId]);
  };
  /**
   * v1.2 auto-unarchive: an archived chat that is sent a message returns to
   * Active; so does one on hold, its hold ended (Ruling R36).
   */
  const activate = (sessionId: string): void => {
    if (db.activate([sessionId]).length === 0) return;
    catalog.bucketChanged([sessionId], 'active');
    changed([sessionId]);
  };

  /**
   * v1.2 C1: names a chat Threadgarden starts (`untitledOnly`: one it continues,
   * only while it has no title at all). True when its title changed. A
   * failure is reported and never fails the request.
   */
  const nameChat = (sessionId: string, cwd: string, text: string, untitledOnly: boolean) => {
    const titles = deps.titles;
    if (!titles) return false;
    try {
      return untitledOnly
        ? titles.startedIfUntitled(sessionId, cwd, text)
        : titles.started(sessionId, cwd, text);
    } catch (err) {
      deps.onError(err, `title of ${sessionId}`);
      return false;
    }
  };

  /** The selected runtime is installed and its authentication policy is met. */
  const requireRunnable = async (selection?: string): Promise<void> => {
    if (isCodexModel(selection) || (selection !== undefined && isCodexSession(selection))) {
      if (!adapter.requireCodex)
        throw new ServiceError(
          'CODEX_MISSING',
          'This service does not support Codex. Update Threadgarden.',
        );
      try {
        await adapter.requireCodex();
      } catch (error) {
        throw new ServiceError('CODEX_MISSING', errorText(error));
      }
      return;
    }
    if (deps.apiKeyMissing?.()) {
      throw new ServiceError(
        'API_KEY_REQUIRED',
        'This build of Threadgarden runs chats only on an Anthropic API key. Add your key in Settings to start or continue a chat.',
      );
    }
    await deps.located?.();
    const c = deps.claude();
    if (c && 'path' in c) return;
    throw new ServiceError('CLAUDE_MISSING', c?.detail ?? 'Claude Code has not been located yet.');
  };

  const requireLive = (sessionId: string): LiveSession => {
    const s = host.get(sessionId);
    if (!s?.live) throw new ServiceError('NOT_LIVE', `Chat ${sessionId} is not running`);
    return s;
  };

  /**
   * The chat's SDK history as items (upserted by id, so tool results update
   * their calls), read and normalized at most once per validity window:
   * - while the host holds the chat (live, paused or failed), for the life of
   *   that session object. Resume safety (§4.4) means nothing but this process
   *   writes the transcript meanwhile, and everything the process produced
   *   after the read is in its snapshot. End, stop-all and resume replace or
   *   drop the object, so the next open reads again;
   * - for a history-only chat, while its indexed `lastModified`/`fileSize`
   *   stay the same.
   * History has no `result`s: each turn ends with a footer built from its
   * replies (`turnEnds`), the last one too.
   */
  const historyItems = async (
    sessionId: string,
    observe = false,
  ): Promise<{
    items: ChatItem[];
    lastReply: LastReply | undefined;
    earlierThan?: string | undefined;
    observations?: ReadonlyMap<string, TimelineObservation> | undefined;
  }> => {
    const owner = host.get(sessionId);
    const row = owner ? undefined : db.getSession(sessionId);
    const key = row ? `${row.lastModified}:${row.fileSize}` : undefined;
    const hit = historyCache.get(sessionId);
    const valid = owner
      ? hit?.owner === owner
      : hit?.owner === undefined && key !== undefined && hit?.key === key;
    // The Timeline needs reply timing, which a plain read does not record: it reads once more.
    if (hit && valid && (!observe || hit.observations)) {
      historyCache.delete(sessionId); // most recently used last
      historyCache.set(sessionId, hit);
      return hit;
    }
    if (db.notStarted(sessionId)) return { items: [], lastReply: undefined };
    const messages = await adapter.getSessionMessages(sessionId, historyOf(sessionId));
    deps.onHistoryRead?.(sessionId, messages);
    const normalizer = new Normalizer({
      turnEnds: true,
      imageNumbers: (u) => db.imageNumbers(u),
      observe,
    });
    const byId = new Map<string, ChatItem>();
    for (const m of messages) for (const item of normalizer.push(m).items) byId.set(item.id, item);
    for (const item of normalizer.finish().items) byId.set(item.id, item);
    const items = [...byId.values()];
    const earlierThan =
      adapter.getEarlierMessages !== undefined &&
      !isCodexSession(sessionId) &&
      (isPartial(messages) || followsCompaction(messages))
        ? messages[0]?.uuid
        : undefined;
    const lastReply = normalizer.lastReply();
    const observations = observe ? normalizer.activityTimes() : undefined;
    forget(sessionId);
    // Only cache what has a validity window; and only if the chat was not
    // taken over or released while the read ran.
    if ((owner && host.get(sessionId) === owner) || (!owner && key !== undefined)) {
      const chars =
        items.reduce((n, i) => n + itemChars(i), 0) +
        (observations ? observationChars(observations) : 0);
      historyCache.set(sessionId, {
        owner,
        key,
        items,
        lastReply,
        earlierThan,
        chars,
        ...(observations ? { observations } : {}),
      });
      cachedChars += chars;
      for (const old of historyCache.keys()) {
        if (cachedChars <= cacheBudget || old === sessionId) break;
        forget(old);
      }
    }
    return { items, lastReply, earlierThan, observations };
  };

  /**
   * What the history says for the header, beneath whatever a process reports:
   * the mode the chat continues in, the last reply (when, the cache's
   * lifetime) and the context it left, with
   * the window size a run of this chat (or of its model) last reported when
   * there is one that fits.
   */
  const historyHeader = (sessionId: string, last: LastReply | undefined): ChatHeaderInfo => {
    const permissions = {
      permissionMode: host.permissionModeOf(sessionId),
    };
    if (!last) return permissions;
    const max = db.contextWindow(sessionId, last.model);
    const used = last.contextTokens;
    return {
      ...permissions,
      ...(last.at === undefined
        ? {}
        : {
            lastReply: {
              at: last.at,
              cacheTtlMs: last.cacheTtlMs,
              ...(last.compacted ? { compacted: true as const } : {}),
            },
          }),
      contextTokens: used,
      ...(max !== undefined && max > 0 && used <= max ? { contextUsage: { used, max } } : {}),
    };
  };

  /**
   * Everything the chat shows: SDK history, then the items of the session
   * the host holds (live, paused or failed). History entries the live
   * process already rendered — same id, or a streamed item's final message
   * (`resolveItemId`) — are dropped in favour of the live version. The live
   * snapshot is taken after the history read, so `seq` covers every item
   * (and the task list, which only a chat the host holds has). While a turn
   * is under way the history's last turn is that turn: its footer waits for
   * the `result`.
   */
  const view = async (
    sessionId: string,
    timeline = false,
    requireHistory = false,
  ): Promise<{
    items: ChatItem[];
    seq: number;
    header: ChatHeaderInfo;
    tasks: ChatTask[];
    promptSuggestion?: PromptSuggestion | null;
    queued: QueuedMessage[];
    /** The SDK message all this starts at, when the chat has more before it. */
    earlierThan?: string | undefined;
    /** Reply timing, for the Timeline (`timeline`) only. */
    observations?: ReadonlyMap<string, TimelineObservation> | undefined;
  }> => {
    let history: ChatItem[];
    let lastReply: LastReply | undefined;
    let earlierThan: string | undefined;
    let observations: ReadonlyMap<string, TimelineObservation> | undefined;
    try {
      ({
        items: history,
        lastReply,
        earlierThan,
        observations,
      } = await historyItems(sessionId, timeline));
    } catch (err) {
      // A chat Threadgarden runs may not have a transcript yet; a history-only chat needs one.
      if (requireHistory || !host.get(sessionId)) throw err;
      deps.onError(err, `history of ${sessionId}`);
      history = [];
    }
    const s = host.get(sessionId);
    const status = s ? s.status : catalog.summary(sessionId)?.status;
    if (status !== undefined && BUSY.has(status) && history.at(-1)?.kind === 'result') {
      history = history.slice(0, -1);
    }
    const providerHeader = await adapter.getSessionHeader?.(sessionId);
    const choices = db.agentChoices(sessionId);
    const fallback = {
      ...choices,
      ...historyHeader(sessionId, lastReply),
      ...providerHeader,
    };
    const saved = !s?.live && (db.agentPair(sessionId) || db.chatWaiting(sessionId)) ? choices : {};
    const header = { ...fallback, ...s?.header, ...saved };
    if (
      isCodexSession(sessionId) &&
      saved.model &&
      saved.model !== 'codex:default' &&
      saved.model !== (s?.header.model ?? providerHeader?.model) &&
      !saved.effort
    ) {
      delete header.effort;
      header.effortState = 'default';
    }
    if (!s) {
      return {
        items: history,
        seq: host.seqOf(sessionId),
        header,
        tasks: [],
        queued: [],
        earlierThan,
        observations,
      };
    }
    const snap = s.snapshot(Number.MAX_SAFE_INTEGER);
    const own = new Set(snap.items.map((i) => i.id));
    // Claude Code may have written a message to the transcript before its `started`
    // frame reached the session: it stays queued until then, and shows once.
    const queued = new Set(snap.queued.map((q) => q.id));
    const earlier = history.filter(
      (i) => !own.has(i.id) && !queued.has(i.id) && !own.has(s.resolveItemId(i.id) ?? ''),
    );
    return {
      items: [...earlier, ...snap.items],
      seq: snap.seq,
      header,
      tasks: snap.tasks,
      promptSuggestion: snap.promptSuggestion,
      queued: snap.queued,
      earlierThan,
      ...(timeline
        ? {
            observations: new Map([...(observations ?? []), ...s.activityTimes()]),
          }
        : {}),
    };
  };

  const conversation = async (sessionId: string): Promise<TitleMessage[]> =>
    titleMessages((await view(sessionId)).items);
  const opening = async (sessionId: string, entries: number): Promise<TitleMessage[]> => {
    const where = { ...historyOf(sessionId), limit: entries };
    const normalizer = new Normalizer();
    const byId = new Map<string, ChatItem>();
    for (const m of await adapter.getSessionMessages(sessionId, where))
      for (const item of normalizer.push(m).items) byId.set(item.id, item);
    for (const item of normalizer.finish().items) byId.set(item.id, item);
    return titleMessages([...byId.values()]);
  };

  router.register('chat.regenerateTitle', async (p) => {
    if (deps.isMoving?.(p.sessionId))
      throw new ServiceError(MOVE_ERRORS.moving, 'This chat is being moved to another machine');
    const away = deps.awayTo?.(p.sessionId);
    if (away) throw new ServiceError(MOVE_ERRORS.moved, `This chat moved to ${away.name}`);
    const summary = catalog.summary(p.sessionId);
    if (!summary?.cwd) throw new ServiceError('NOT_FOUND', `Unknown chat ${p.sessionId}`);
    if (!deps.titles) throw new ServiceError(TITLE_ERRORS.failed, 'Chat naming is unavailable');
    try {
      // A suggestion unless the client asks to save it.
      return await deps.titles.regenerate(p.sessionId, summary.cwd, p.apply === true);
    } catch (err) {
      // A paired device can ask at will, and each request is a paid call.
      if (err instanceof TitleTooSoonError)
        throw new ServiceError(TITLE_ERRORS.tooSoon, err.message);
      throw new ServiceError(
        TITLE_ERRORS.failed,
        'Could not generate a chat name. Your current name was kept. Try again.',
      );
    }
  });

  // ── Timeline: all of it runs only for Timeline reads (`chat.timeline*`) ──
  const clock = deps.now ?? Date.now;
  const timelineReads = createTimelineReads({
    adapter,
    historyOf,
    now: clock,
    onError: deps.onError,
    itemChars,
  });
  const ownerIds = new WeakMap<LiveSession, number>();
  let owners = 0;
  /**
   * What the chat's Timeline is built from, as a string: who holds it (or its
   * indexed file), its event seq (items, tasks) and its status. Same string,
   * same Timeline.
   */
  const timelineRevision = (sessionId: string): string => {
    const s = host.get(sessionId);
    let owner = 0;
    if (s) {
      owner = ownerIds.get(s) ?? ++owners;
      ownerIds.set(s, owner);
    }
    const row = s ? undefined : db.getSession(sessionId);
    const status = s?.status ?? catalog.summary(sessionId)?.status ?? '';
    return `${owner}|${row ? `${row.lastModified}:${row.fileSize}` : ''}|${host.seqOf(sessionId)}|${status}`;
  };
  /** Rough memory weight of a built Timeline beyond the items it shares with the history. */
  const projectionChars = (p: TimelineProjection): number => {
    let refs = 0;
    for (const items of p.items.values()) refs += items.length;
    return p.blocks.length * 400 + refs * 16;
  };

  /**
   * The chat's Timeline, built from its view only when something it shows
   * changed: kept on the history cache entry (and its memory counted there),
   * rebuilt each minute while a block runs (its activity reaches "now").
   */
  const timelineOf = async (
    sessionId: string,
  ): Promise<{ projection: TimelineProjection; revision: string }> => {
    if (!catalog.summary(sessionId))
      throw new ServiceError('NOT_FOUND', `Unknown chat ${sessionId}`);
    timelineReads.touch(sessionId);
    const revision = timelineRevision(sessionId);
    const now = clock();
    const minute = Math.floor(now / 60_000);
    const cached = historyCache.get(sessionId)?.timeline;
    if (
      cached &&
      cached.revision === revision &&
      (cached.minute === undefined || cached.minute === minute)
    ) {
      return { projection: cached.projection, revision };
    }
    const v = await view(sessionId, true);
    const status = host.get(sessionId)?.status;
    const projection = projectTimeline(
      v.items,
      v.tasks,
      status === 'working' || status === 'needsYou',
      v.observations,
      now,
    );
    const entry = historyCache.get(sessionId);
    if (entry) {
      const chars = projectionChars(projection);
      cachedChars += chars - (entry.timeline?.chars ?? 0);
      entry.chars += chars - (entry.timeline?.chars ?? 0);
      entry.timeline = {
        revision,
        ...(projection.blocks.some((b) => b.status === 'running') ? { minute } : {}),
        projection,
        chars,
      };
      for (const old of historyCache.keys()) {
        if (cachedChars <= cacheBudget || old === sessionId) break;
        forget(old);
      }
    }
    return { projection, revision };
  };

  router.register('chat.timeline', async (p) => {
    const { projection, revision } = await timelineOf(p.sessionId);
    if (p.turnsOnly) return { blocks: projection.blocks.filter((b) => b.kind === 'turn') };
    const { blocks, pending } = await timelineReads.withAgentActivity(
      p.sessionId,
      projection,
      revision,
    );
    return { blocks, ...(pending ? { pending: true as const } : {}) };
  });
  router.register('chat.timelineDetail', async (p) => {
    const { projection } = await timelineOf(p.sessionId);
    if (!projection.items.has(p.blockId))
      throw new ServiceError('NOT_FOUND', 'This timeline block is no longer available');
    return timelineReads.detail(p.sessionId, projection, p.blockId, p.offset);
  });
  router.register('chat.timelineClose', async (p) => {
    timelineReads.close(p.sessionId);
    return {};
  });

  /** The chat's saved history on disk, for "Load whole chat"; unknown for one only just begun. */
  const historyBytes = (sessionId: string): { historyBytes?: number } => {
    const size = db.getSession(sessionId)?.fileSize;
    return typeof size === 'number' ? { historyBytes: size } : {};
  };

  router.register('chat.open', async (p) => {
    if (!catalog.summary(p.sessionId)) {
      throw new ServiceError('NOT_FOUND', `Unknown chat ${p.sessionId}`);
    }
    const v = await view(p.sessionId);
    // Read after the view so a status change during the history read is reflected.
    const [known] = catalog.withThreads([catalog.summary(p.sessionId)!]);
    const summary = catalog.withCost(known!);
    const shell = host.get(p.sessionId)?.command();
    const n = Math.max(0, Math.floor(p.tail));
    const items = onWire(n === 0 ? [] : v.items.slice(-n));
    // Other tools can keep producing items while a request waits. Its event
    // is already covered by v.seq, so a client opening now won't replay it.
    const start = v.items.length - items.length;
    const pendingBeforeTail =
      n > 0 && start > 0 && summary.status === 'needsYou'
        ? v.items.filter(
            (i, index) => index < start && i.kind === 'permissionRequest' && i.state === 'pending',
          )
        : [];
    return {
      summary,
      header: v.header,
      items,
      ...(pendingBeforeTail.length ? { pendingBeforeTail } : {}),
      hasMore: v.items.length > items.length || v.earlierThan !== undefined,
      ...historyBytes(p.sessionId),
      seq: v.seq,
      tasks: v.tasks,
      promptSuggestion: v.promptSuggestion ?? null,
      queued: v.queued,
      movedTo: deps.awayTo?.(p.sessionId) ?? null,
      ...(shell ? { shell } : {}),
      continuationLinks: linksOf(p.sessionId),
      checklist: foldChecklist(null, v.items),
    };
  });

  const pageBefore = (
    items: ChatItem[],
    end: number,
    limit: number,
  ): { items: ChatItem[]; hasMore: boolean } => {
    const first = Math.max(0, end - Math.max(1, Math.floor(limit)));
    let start = end;
    let chars = 0;
    while (start > first) {
      chars += itemChars(items[start - 1]!);
      if (start < end && chars > OLDER_PAGE_CHARS) break;
      start--;
    }
    return { items: onWire(items.slice(start, end)), hasMore: start > 0 };
  };

  /**
   * The earlier part of a chat someone is paging through (`getEarlierMessages`),
   * the one read last: a chat's history only grows at its end, so it stays right.
   */
  type HeldPart = {
    before: string;
    /** The SDK message it starts at. */
    first: string;
    items: ChatItem[];
    more: boolean;
    leftBytes: number;
  };
  const earlierParts = new Map<string, HeldPart>();
  const earlierTimers = new Map<string, unknown>();
  const dropPart = (sessionId: string): void => {
    const timers = deps.timers ?? realTimers;
    const timer = earlierTimers.get(sessionId);
    if (timer !== undefined) timers.clearTimeout(timer);
    earlierTimers.delete(sessionId);
    earlierParts.delete(sessionId);
  };
  const keepPart = (sessionId: string, part: HeldPart): void => {
    dropPart(sessionId);
    earlierParts.set(sessionId, part);
    earlierTimers.set(
      sessionId,
      (deps.timers ?? realTimers).setTimeout(() => dropPart(sessionId), EARLIER_KEPT_MS),
    );
    for (const other of [...earlierParts.keys()].slice(0, -EARLIER_CHATS)) dropPart(other);
  };
  const readPart = async (
    sessionId: string,
    before: string,
    shown: readonly ChatItem[],
  ): Promise<HeldPart | undefined> => {
    // Let go of the last one first: two at once are not needed.
    dropPart(sessionId);
    const read = await adapter.getEarlierMessages?.(sessionId, before, historyOf(sessionId));
    if (!read) return undefined;
    const normalizer = new Normalizer({ turnEnds: true, imageNumbers: (u) => db.imageNumbers(u) });
    const byId = new Map<string, ChatItem>();
    for (const m of read.messages)
      for (const item of normalizer.push(m).items) byId.set(item.id, item);
    for (const item of normalizer.finish().items) byId.set(item.id, item);
    // A chat running since before a compaction still has those items itself, some under other ids.
    const known = new Set(shown.map((i) => i.id));
    const s = host.get(sessionId);
    const items = [...byId.values()].filter(
      (i) => !known.has(i.id) && !known.has(s?.resolveItemId(i.id) ?? ''),
    );
    return {
      before,
      first: read.messages[0]?.uuid ?? before,
      items,
      more: read.more,
      leftBytes: read.leftBytes,
    };
  };

  router.register('chat.older', async (p) => {
    const v = await view(p.sessionId);
    const end = v.items.findIndex((i) => i.id === p.beforeItemId);
    if (end > 0) {
      const page = pageBefore(v.items, end, p.limit);
      return { ...page, hasMore: page.hasMore || v.earlierThan !== undefined };
    }
    if (v.earlierThan === undefined) {
      if (end === 0) return { items: [], hasMore: false };
      throw new ServiceError('NOT_FOUND', `No item ${p.beforeItemId} in this chat`);
    }

    // Before what `view` has: read part by part, each paged like it.
    let part = earlierParts.get(p.sessionId);
    let at = part?.items.findIndex((i) => i.id === p.beforeItemId) ?? -1;
    let before: string | undefined;
    if (end === 0) before = v.earlierThan;
    else if (part && at === 0) before = part.first;
    // The part it was in is no longer held.
    else if (at < 0) before = p.beforeItemId.replace(/^turn-end:/, '').split(':')[0];
    if (before !== undefined) {
      if (part && !part.more && at === 0) return { items: [], hasMore: false };
      if (part?.before !== before) part = await readPart(p.sessionId, before, v.items);
      while (part && part.items.length === 0 && part.more)
        part = await readPart(p.sessionId, part.first, v.items);
      if (!part) throw new ServiceError('NOT_FOUND', `No item ${p.beforeItemId} in this chat`);
      at = part.items.length;
    }
    const page = pageBefore(part!.items, at, p.limit);
    const hasMore = page.hasMore || part!.more;
    // At the first message nobody asks for the part again.
    if (hasMore) keepPart(p.sessionId, part!);
    else dropPart(p.sessionId);
    return { ...page, hasMore, leftBytes: part!.leftBytes };
  });

  router.register('chat.since', async (p) => {
    const missed = host.since(p.sessionId, p.seq);
    let chars = 0;
    const tooMuch = (e: { data: unknown }): boolean =>
      (chars += JSON.stringify(e.data).length) > SINCE_CHARS;
    if (missed === 'gap' || missed.some(tooMuch)) {
      throw new ServiceError(
        'GAP',
        `Events after ${p.seq} are not available; reload the chat with chat.open`,
      );
    }
    return { events: missed.map((e) => e.data), seq: host.seqOf(p.sessionId) };
  });

  /** The folder of a chat this machine knows by any route (null: known, folder unknown); undefined: unknown. */
  const knownCwd = (sessionId: string): string | null | undefined => {
    const live = host.get(sessionId);
    const row = db.getSession(sessionId);
    const moved = db.getMovedChat(sessionId);
    if (!live && !row && !moved && !catalog.summary(sessionId)) return undefined;
    return live?.cwd ?? row?.cwd ?? moved?.cwd ?? null;
  };

  /** Whether two chats this machine knows are in one folder (as `knownCwd` tells it). */
  const sameKnownFolder = (a: string, b: string): boolean => {
    const ca = knownCwd(a);
    const cb = knownCwd(b);
    return ca === cb || (typeof ca === 'string' && typeof cb === 'string' && sameFolder(ca, cb));
  };

  /** Waits for `p` at most `ms`; false when the time ran out first. */
  const within = async (p: Promise<unknown>, ms: number): Promise<boolean> => {
    const timers = deps.timers ?? realTimers;
    let timer: unknown;
    const expired = new Promise<false>((resolve) => {
      timer = timers.setTimeout(() => resolve(false), ms);
    });
    try {
      return await Promise.race([p.then(() => true as const), expired]);
    } finally {
      timers.clearTimeout(timer);
    }
  };

  /**
   * What `chat.end` does: the host lets the session go (its process closes, its
   * cached view is dropped), then the chat is indexed, for at most
   * `END_INDEX_WAIT_MS`, so it stays listed.
   */
  const endChat = async (sessionId: string): Promise<void> => {
    deps.autoResume?.off(sessionId);
    deps.endLoop?.(sessionId);
    if (!host.get(sessionId)) return;
    // Its automatic name check goes with the process; a name the user asked for doesn't.
    deps.titles?.forget(sessionId);
    release(sessionId);
    const indexed = deps.indexNow([sessionId]).catch((err: unknown) => {
      deps.onError(err, `index ended chat ${sessionId}`);
    });
    await within(indexed, END_INDEX_WAIT_MS);
  };

  /**
   * A chat's continuation links, without chats this machine doesn't know (any
   * more): a target that failed to start and was gone after a restart, or a chat
   * moved away whose copy here was cleaned up. Links stay on their machine; a move
   * doesn't carry them. A target unknown for a day is forgotten (the index has
   * long caught up with any it had not read yet).
   */
  const linksOf = (sessionId: string): ContinuationLinks => {
    const raw = db.continuationLinks(sessionId);
    const from = raw.from !== undefined && knownCwd(raw.from) !== undefined ? raw.from : undefined;
    const to = raw.to.filter((t) => {
      if (knownCwd(t) !== undefined) return true;
      const at = db.continuationAt(t);
      if (at !== undefined && clock() - at > ORPHAN_LINK_MS) db.forgetContinuation(t);
      return false;
    });
    return { ...(from === undefined ? {} : { from }), to };
  };

  /**
   * Ending the source would kill its background tasks and drop a `/loop` wake-up
   * or scheduled prompt the process holds, so either refuses the continuation.
   */
  const refuseBusy = (source: LiveSession): void => {
    if (source.runningTasks > 0)
      throw new ServiceError(
        CONTINUATION_ERRORS.busy,
        "Stop the source chat's background tasks before continuing with another agent.",
      );
    if (source.scheduled)
      throw new ServiceError(
        CONTINUATION_ERRORS.busy,
        'The source chat has a scheduled wake-up (/loop). Cancel it before continuing with another agent.',
      );
  };

  /** The items of `before`, updated and extended by `after` (read once the turn stopped). */
  const withTail = (before: readonly ChatItem[], after: readonly ChatItem[]): ChatItem[] => {
    const byId = new Map(before.map((i) => [i.id, i] as const));
    for (const i of after) byId.set(i.id, i);
    return [...byId.values()];
  };

  const readable = (items: readonly ChatItem[]): boolean =>
    items.some((i) => i.kind === 'user' || i.kind === 'assistantText');

  /** How long the source may take to stop its turn, and its process to end. */
  const STOP_WAIT_MS = 10_000;

  /**
   * `chat.continue`. Everything that can refuse runs while the source still runs:
   * the target's runtime and sign-in, the folder, other processes, background work
   * and the strict history read. Only then is the turn stopped, what it added read,
   * and the source ended the way `chat.end` does it. Retries with the same target
   * id share one run; the move lock keeps sends and moves out meanwhile.
   */
  const continuing = new Map<string, { source: string; job: Promise<{ sessionId: string }> }>();
  router.register('chat.continue', async (p) => {
    deps.refuseThreads?.(p.sessionId);
    teams.checkSend(p.sessionId);
    const pending = continuing.get(p.targetSessionId);
    if (pending) {
      if (pending.source !== p.sessionId)
        throw new ServiceError('INVALID_PARAMS', 'This continuation belongs to another chat');
      return pending.job;
    }
    const run = async (): Promise<{ sessionId: string }> => {
      const id = p.sessionId;
      const target = p.targetSessionId;
      const toCodex = isCodexSession(target);
      if (isCodexSession(id) === toCodex)
        throw new ServiceError('INVALID_PARAMS', 'Choose the other agent for a continuation');
      const prior = db.continuationSource(target);
      if (prior !== undefined && prior !== id)
        throw new ServiceError('INVALID_PARAMS', 'This continuation belongs to another chat');
      // A retry after it worked. (A recorded target this machine no longer knows,
      // one that failed to start before a restart, is started again below.)
      if (prior === id && knownCwd(target) !== undefined) return { sessionId: target };
      const summary = catalog.summary(id);
      const cwd = knownCwd(id);
      if (!summary || !cwd)
        throw new ServiceError('NOT_FOUND', 'The source chat or its working folder is unavailable');
      if (knownCwd(target) !== undefined)
        throw new ServiceError('INVALID_PARAMS', 'The target chat already exists');
      if (deps.awayTo?.(id))
        throw new ServiceError(
          MOVE_ERRORS.moved,
          'Open the source chat on the machine it moved to',
        );
      if (deps.isMoving?.(id))
        throw new ServiceError(MOVE_ERRORS.moving, 'This chat is already being transferred');
      deps.transferLocks.lock(id, target);
      let wrote = false;
      let recorded = false;
      let created = false;
      try {
        await requireRunnable(toCodex ? 'codex:default' : undefined);
        const signedOut = deps.signInProblem?.(toCodex ? 'codex' : 'claude');
        if (signedOut) throw new ServiceError(CONTINUATION_ERRORS.signedOut, signedOut);
        if (!(await stat(cwd).catch(() => null))?.isDirectory())
          throw new ServiceError('NOT_FOUND', 'The source working folder is no longer available');
        const source = host.get(id);
        if (source?.live) refuseBusy(source);
        else {
          const safety = await deps.resumeCheck(id);
          if (safety.status === 'blocked')
            throw new ServiceError(
              'RESUME_BLOCKED',
              'Stop the source chat in its other process before continuing with another agent.',
            );
        }
        // The history is read (strictly, for a chat that has one) before anything
        // stops: a chat that can't be read keeps running.
        const strict = db.getSession(id) !== undefined || historyOf(id).sessionStore !== undefined;
        const before = await view(id, false, strict);
        if (!readable(before.items))
          throw new ServiceError(
            CONTINUATION_ERRORS.noHistory,
            'This chat has no readable conversation history to continue',
          );
        const agent = isCodexSession(id) ? 'Codex' : 'Claude';
        // Messages the source never read go to the target as pending instructions
        // (and, as with any stop, back to the source's message box). One the stopping
        // turn took up after all is in the turn, so not among them.
        const exported = (items: readonly ChatItem[]) => {
          const ids = new Set(items.map((i) => i.id));
          const queued = before.queued.filter((q) => !ids.has(q.id));
          return continuationTranscript({ ...summary, cwd, agent }, items, { queued });
        };
        // Written now, so a disk that refuses it refuses before the source stops.
        await deps.handoffs.write(target, exported(before.items));
        wrote = true;

        // The awaits above leave room for a chat.create with this id, and for
        // threads the source started: the last refusals.
        deps.refuseThreads?.(id);
        if (knownCwd(target) !== undefined)
          throw new ServiceError('INVALID_PARAMS', 'The target chat already exists');
        let items = before.items;
        if (source?.live) {
          // Nothing refuses past this point: every check ran above.
          if (!(await within(source.interrupt(), STOP_WAIT_MS)))
            throw new ServiceError(
              'STOP_FAILED',
              "Threadgarden couldn't confirm that the source chat's turn stopped; it may still stop shortly. Nothing was continued.",
            );
          try {
            // What the stopped turn added: the same reads, so the same item ids.
            items = withTail(items, (await view(id)).items);
          } catch (err) {
            deps.onError(err, `history tail of ${id}`);
          }
        }
        await endChat(id);
        if (source && !(await within(source.whenEnded(), STOP_WAIT_MS)))
          deps.onError(new Error('the source process is still ending'), `continue ${id}`);
        const file = await deps.handoffs.write(target, exported(items));
        if (knownCwd(target) !== undefined)
          // Only a chat.create racing with this very id gets here (ids are random).
          throw new ServiceError(
            'INVALID_PARAMS',
            'Another chat with this id started meanwhile. This chat has ended; nothing was continued.',
          );
        // Recorded first, so a retry after anything below finds its target; `linksOf`
        // shows the link only once the target exists, and a failed start forgets it.
        db.recordContinuation(id, target, clock());
        recorded = true;
        host.create(
          cwd,
          { text: continuationPrompt(agent, file) },
          toCodex ? { model: 'codex:default' } : {},
          // A Claude target reads its history's folder without asking (`Handoffs.readableDirs`).
          target,
        );
        created = true;
        // The target runs: nothing after this may fail the request.
        try {
          nameChat(target, cwd, summary.title, false);
          markSeen(target);
          changed([id, target]);
          for (const s of [id, target])
            deps.emit({ event: 'chat.continuation', data: { sessionId: s, links: linksOf(s) } });
        } catch (err) {
          deps.onError(err, `after continuing ${id} in ${target}`);
        }
        return { sessionId: target };
      } catch (error) {
        if (recorded && !created) db.forgetContinuation(target);
        if (wrote && !created) await deps.handoffs.remove(target);
        throw error;
      } finally {
        deps.transferLocks.unlock(id);
      }
    };
    const job = run();
    continuing.set(p.targetSessionId, { source: p.sessionId, job });
    try {
      return await job;
    } finally {
      continuing.delete(p.targetSessionId);
    }
  });

  const switchAgent: ChatHandlers['switchAgent'] = async ({
    sessionId: id,
    targetSessionId: target,
    interrupt,
  }) => {
    deps.refuseThreads?.(id);
    teams.checkSend(id);
    const pair = db.agentPair(id);
    const toCodex = isCodexSession(target);
    if (toCodex === isCodexSession(id) || (pair && pair.peerId !== target))
      throw new ServiceError('INVALID_PARAMS', 'Choose the other agent in this conversation.');
    if (pair?.activeId === target) return { sessionId: target };
    const summary = catalog.summary(id);
    const cwd = knownCwd(id);
    if (!summary || !cwd || deps.awayTo?.(id))
      throw new ServiceError('NOT_FOUND', 'Open this conversation on its own machine.');
    if (deps.isMoving?.(id) || deps.isMoving?.(target))
      throw new ServiceError(MOVE_ERRORS.moving, 'This conversation is being transferred.');
    deps.transferLocks.lock(id, target);
    try {
      await requireRunnable(target);
      const problem = deps.signInProblem?.(toCodex ? 'codex' : 'claude');
      if (problem) throw new ServiceError(CONTINUATION_ERRORS.signedOut, problem);
      if (!(await stat(cwd).catch(() => null))?.isDirectory())
        throw new ServiceError('NOT_FOUND', 'This conversation’s folder is missing.');
      if (!host.get(id)?.live && (await deps.resumeCheck(id)).status === 'blocked')
        throw new ServiceError(
          'RESUME_BLOCKED',
          'Stop the other process using this conversation before switching.',
        );
      const checkSwitch = () => {
        deps.refuseThreads?.(id);
        if (deps.hasLoop(id))
          throw new ServiceError(
            CONTINUATION_ERRORS.busy,
            'End this chat’s /loop before switching agents.',
          );
        if (deps.hasScheduledSend(id))
          throw new ServiceError(
            CONTINUATION_ERRORS.busy,
            'Cancel scheduled messages or wait for them to finish before switching agents.',
          );
        if (!pair && (knownCwd(target) !== undefined || db.agentPair(target)))
          throw new ServiceError('INVALID_PARAMS', 'This conversation already exists.');
        if (
          pair &&
          (!sameKnownFolder(target, id) ||
            deps.awayTo?.(target) ||
            db.agentPair(target)?.peerId !== id)
        )
          throw new ServiceError(
            'NOT_FOUND',
            'The other agent’s session is unavailable in this folder.',
          );
      };
      checkSwitch();
      const source = host.get(id);
      if (source?.live) {
        refuseBusy(source);
        if (source.runningCommand)
          throw new ServiceError('SHELL_BUSY', 'Stop the running shell command before switching.');
        if (BUSY.has(source.status)) {
          if (!interrupt)
            throw new ServiceError(
              'TURN_BUSY',
              'Wait for this turn or interrupt it before switching.',
            );
          if (!(await within(source.interrupt(), STOP_WAIT_MS)))
            throw new ServiceError('STOP_FAILED', 'The turn did not stop in time.');
          const deadline = Date.now() + STOP_WAIT_MS;
          while (source.live && BUSY.has(source.status) && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 40));
          if (source.live && BUSY.has(source.status))
            throw new ServiceError('STOP_FAILED', 'The turn is still stopping. Please try again.');
          checkSwitch();
          refuseBusy(source);
        }
      }
      if (!pair) {
        host.create(cwd, undefined, toCodex ? { model: 'codex:default' } : {}, target);
        db.upsertSession(
          { sessionId: target, cwd, summary: summary.title, lastModified: clock() },
          summary.projectId,
        );
      }
      teams.checkSend(id);
      db.switchAgent(id, target);
      deps.autoResume?.off(id);
      if (source?.live) db.saveAgentChoices(id, source.choices);
      db.setAutoTitle(target, summary.title);
      db.raiseSortAt(target, clock());
      catalog.invalidate();
      markSeen(id);
      changed([id, target]);
      return { sessionId: target };
    } finally {
      deps.transferLocks.unlock(id);
    }
  };

  router.register('chat.switchAgent', switchAgent);

  /**
   * `chat.create` without a first message: the agent starts and waits, asked
   * nothing. With no transcript until the user writes, the chat is a row
   * waiting to start (`markWaiting`, like a team's agents), so it stays listed,
   * keeps its choices and starts afresh if its process stops before then. Its
   * first message names it, as any untitled chat's.
   */
  const createEmpty = async (
    cwd: string,
    choices: NonNullable<Parameters<SessionHost['create']>[2]>,
    sessionId: string | undefined,
  ): Promise<{ sessionId: string }> => {
    if (!(await stat(cwd).catch(() => null))?.isDirectory())
      throw new ServiceError('NOT_FOUND', 'This folder is missing.');
    const s = host.create(cwd, undefined, choices, sessionId);
    const id = s.sessionId;
    db.upsertSession(
      { sessionId: id, cwd, summary: '', lastModified: clock() },
      catalog.projectIdOfCwd(cwd),
    );
    db.markWaiting(id, {
      ...(choices.model ? { model: choices.model } : {}),
      ...(choices.effort ? { effort: choices.effort } : {}),
    });
    // The mode it started in (Ask before acting where bypass is refused) survives a restart.
    const mode = s.header.permissionMode;
    if ((PERMISSION_MODES as readonly (string | undefined)[]).includes(mode))
      db.setPermissionMode(id, mode as ChatPermissionMode);
    catalog.invalidate();
    markSeen(id);
    changed([id]);
    return { sessionId: id };
  };

  router.register('chat.create', async (p) => {
    if (
      p.sessionId &&
      p.model !== undefined &&
      isCodexModel(p.model) !== isCodexSession(p.sessionId)
    )
      throw new ServiceError('INVALID_PARAMS', 'The chat id must match its model runtime');
    const choices = {
      ...(p.model === undefined ? {} : { model: model(p.model) }),
      ...(p.permissionMode === undefined
        ? {}
        : { permissionMode: permissionMode(p.permissionMode) }),
      ...(p.effort === undefined ? {} : { effort: effort(p.effort, isCodexModel(p.model)) }),
    };
    await requireRunnable(p.model ?? p.sessionId);
    await deps.requireThreadFolder?.(undefined, p.cwd);
    // A client that picked the id and retries (its answer was lost) must not start a second
    // chat: a chat this machine knows by any route (live, indexed, moved here) is just returned.
    const known = p.sessionId === undefined ? undefined : knownCwd(p.sessionId);
    if (p.sessionId !== undefined && known !== undefined) {
      // The same id for another folder is not a retry: say so, rather than pretend it worked.
      if (known !== null && known !== p.cwd) {
        throw new ServiceError('INVALID_PARAMS', `Chat ${p.sessionId} exists in another folder`);
      }
      return { sessionId: p.sessionId };
    }
    if (!p.text.trim() && !p.images?.length) return createEmpty(p.cwd, choices, p.sessionId);
    const s = host.create(p.cwd, toInput(p), choices, p.sessionId);
    nameChat(s.sessionId, p.cwd, p.text, false); // shown with the change below
    markSeen(s.sessionId); // a new chat has nothing unseen; kept for symmetry with chat.send
    changed([s.sessionId]);
    return { sessionId: s.sessionId };
  });

  const createThread: ChatHandlers['createThread'] = async (p) => {
    const codex = isCodexSession(p.sessionId);
    await requireRunnable(p.sessionId);
    if (knownCwd(p.sessionId) !== undefined)
      throw new ServiceError('INVALID_PARAMS', 'This chat already exists.');
    host.create(
      p.cwd,
      { text: p.text, automatic: true },
      {
        permissionMode: p.permissionMode,
        ...(codex ? { model: 'codex:default' } : {}),
        ...(p.effort === undefined ? {} : { effort: effort(p.effort, codex) }),
      },
      p.sessionId,
    );
    // As one the user typed: no name made from the task replaces it.
    db.setCustomTitle(p.sessionId, p.title);
    catalog.invalidate();
    markSeen(p.sessionId);
    changed([p.sessionId]);
  };

  // Only the coordinator can address the reserved peer. The public chat.send
  // schema has no team flag, including for paired or older clients.
  const requireRecipient = (sessionId: string, team?: true) => {
    const pair = db.agentPair(sessionId);
    if (pair && pair.activeId !== sessionId && !(team && teams.status(sessionId).running))
      throw new ServiceError(
        CONTINUATION_ERRORS.inactive,
        'This chat now continues with the other agent. Open it from the sidebar.',
      );
    return pair;
  };

  /**
   * The mode the paired conversation's active agent runs in: its process's, else
   * its record's. None for a mode Threadgarden does not offer (Codex's own config).
   */
  const activeMode = (sessionId: string): ChatPermissionMode | undefined => {
    const live = host.get(sessionId);
    if (!live?.live) return host.permissionModeOf(sessionId);
    const mode = live.header.permissionMode;
    return (PERMISSION_MODES as readonly (string | undefined)[]).includes(mode)
      ? (mode as ChatPermissionMode)
      : undefined;
  };

  /**
   * `chat.send`, also the path scheduled sends (v1.3 B) go out by: resumes
   * the chat when Threadgarden is not running it (behind the resume-safety check).
   */
  const send = async (p: {
    sessionId: string;
    text: string;
    images?: ImageRef[] | undefined;
    messageId?: string | undefined;
    team?: true;
    wanted?: () => boolean;
    quiet?: true;
    automatic?: true;
    byOwner?: true;
  }) => {
    // A client's retry carries the id of the message it already sent. Only a message that
    // is really handed over counts as received, so the id is recorded in the same
    // synchronous step as the hand-over (no await between), after the resume: a retry
    // that comes while an earlier try still waits on the resume must not be answered as
    // delivered. This look is only so a duplicate doesn't start a process, and it comes
    // before the move checks: a message taken before the chat began to move was taken,
    // and its retry must not read as refused.
    const id = p.messageId;
    if (id !== undefined && db.hasMessage(id)) return { queued: false };
    if (deps.isMoving?.(p.sessionId)) {
      throw new ServiceError(MOVE_ERRORS.moving, 'This chat is being moved to another machine');
    }
    const away = deps.awayTo?.(p.sessionId);
    if (away) throw new ServiceError(MOVE_ERRORS.moved, `This chat moved to ${away.name}`);
    teams.checkSend(p.sessionId, p.team);
    const input: UserInput = { ...toInput(p), ...(p.automatic ? { automatic: true } : {}) };
    const pair = requireRecipient(p.sessionId, p.team);
    let cursor: string | undefined;
    if (pair && !p.text.trimStart().startsWith('/')) {
      const peer = catalog.summary(pair.peerId);
      if (!peer || !sameKnownFolder(pair.peerId, p.sessionId))
        throw new ServiceError(
          'NOT_FOUND',
          'The other agent’s history is unavailable in this folder.',
        );
      const context = agentContext(
        { ...peer, agent: isCodexSession(pair.peerId) ? 'Codex' : 'Claude' },
        (await view(pair.peerId)).items,
        db.agentCursor(p.sessionId),
      );
      if (context) {
        input.agentContext = context.text;
        cursor = context.cursor;
      }
    }
    const s = await resumedOrLive(p.sessionId, p.wanted, p.team);
    // The user picks the mode in the active agent's composer; a team turn of the
    // other agent runs in it too, or Codex would ask for each command under a
    // bypassing Claude (and a peer left in bypass would outrank an asking lead).
    if (p.team && pair && pair.activeId !== p.sessionId) {
      const mode = activeMode(pair.activeId);
      if (mode && s.header.permissionMode !== mode) await s.setPermissionMode(mode);
    }
    // The resume above awaits: a move or continuation may have taken the chat meanwhile.
    if (deps.isMoving?.(p.sessionId))
      throw new ServiceError(MOVE_ERRORS.moving, 'This chat is being transferred');
    requireRecipient(p.sessionId, p.team);
    // So may the user have stopped it. Nothing awaits between here and the hand-over.
    teams.checkSend(p.sessionId, p.team);
    if (p.wanted && !p.wanted()) throw withdrawn();
    // Nothing gets lost in the archive or on hold: a chat being sent a message
    // (and perhaps running now) is active, even if the send itself then fails.
    if (!p.quiet) activate(p.sessionId);
    if (id !== undefined && !db.claimMessage(id, p.sessionId, (deps.now ?? Date.now)())) {
      return { queued: false };
    }
    let taken: (() => void) | undefined;
    let along: ReturnType<NonNullable<ChatHandlerDeps['alongWith']>>;
    let submitted = false;
    let sent: { queued: boolean };
    try {
      // A retry's duplicate has returned above: it is no new message of the user's.
      if (p.byOwner) taken = deps.ownerWrites?.(p.sessionId);
      // A command would take it for its argument.
      if (p.byOwner && !input.agentContext && !p.text.trimStart().startsWith('/'))
        along = deps.alongWith?.(p.sessionId);
      if (along) Object.assign(input, { agentContext: along.text, onUnread: along.unread });
      const sentQueued = BUSY.has(s.status);
      sent = s.send(input, () => {
        submitted = true;
        if (pair) db.agentSubmitted(p.sessionId, sentQueued ? undefined : cursor);
        db.chatStarted(p.sessionId);
      });
    } catch (err) {
      // Not with Claude: forget the id, so the retry is a first try. (A crash between the
      // record and the hand-over loses the message rather than sending it twice.)
      if (id !== undefined && !submitted) db.releaseMessage(id);
      throw err;
    } finally {
      if (submitted) {
        along?.taken();
        taken?.();
      }
    }
    if (p.quiet) return sent;
    markSeen(p.sessionId); // replying means the last turn was seen
    const titleText = p.team ? withoutTeamInstructions(p.text) : p.text;
    if (!titleText.startsWith('[Threadgarden] ') && nameChat(p.sessionId, s.cwd, titleText, true))
      changed([p.sessionId]);
    return sent;
  };

  const withdrawn = () => new ServiceError('WITHDRAWN', 'This message is no longer wanted');

  /**
   * The chat's live session, resuming it first when Threadgarden is not running it
   * (`wanted`: unless it isn't wanted any more once the checks are through).
   */
  const resumedOrLive = async (
    sessionId: string,
    wanted?: () => boolean,
    team?: true,
  ): Promise<LiveSession> => {
    // Includes loop resumes, explicit wakes and shell commands.
    requireRecipient(sessionId, team);
    const p = { sessionId };
    let s = host.get(p.sessionId);
    if (!s?.live) {
      await requireRunnable(p.sessionId);
      const history = historyOf(p.sessionId);
      // A chat moved here runs in its store row's folder, wherever an earlier process ran.
      const cwd =
        history.dir ??
        s?.cwd ??
        db.getSession(p.sessionId)?.cwd ??
        (await adapter.getSessionInfo(p.sessionId, history))?.cwd;
      if (!cwd) throw new ServiceError('NOT_FOUND', `Unknown chat ${p.sessionId}`);
      // §4.4: never continue a session another process is running. `unverified`
      // is allowed; the UI asked the user to confirm before sending.
      const check = await deps.resumeCheck(p.sessionId);
      if (check.status === 'blocked') throw new ServiceError('RESUME_BLOCKED', check.reason);
      // Asked last: a removal begins only for an archived chat nothing runs in,
      // and nothing awaits between here and the start.
      await deps.requireThreadFolder?.(p.sessionId, cwd);
      forget(p.sessionId); // the resumed process's view starts from a fresh read
      if (deps.isMoving?.(p.sessionId))
        throw new ServiceError(MOVE_ERRORS.moving, 'This chat is being transferred');
      // A switch can finish while the resume safety check is in flight.
      requireRecipient(sessionId, team);
      if (wanted && !wanted()) throw withdrawn();
      const saved = db.agentChoices(p.sessionId);
      const choices = {
        ...(saved.model ? { model: saved.model } : {}),
        ...(saved.effort ? { effort: saved.effort as Effort } : {}),
      };
      // One with no transcript yet (`db.notStarted`) starts afresh with these choices.
      s = host.ensureLive(
        p.sessionId,
        cwd,
        history.sessionStore === undefined ? {} : { sessionStore: history.sessionStore },
        choices,
      );
      changed([p.sessionId]);
    }
    return s;
  };
  const teams = new AgentTeams({
    cwd: knownCwd,
    released: () => deps.onTeamReleased?.(),
    returnMessages: (id, messages) =>
      host.returnMessages(db.agentPair(id)?.firstId ?? id, messages),
    pair: (id) => db.agentPair(id),
    busy: (id) => !!deps.isMoving?.(id) || teamBusy(host.get(id)),
    existingTurn: (id) => {
      const session = host.get(id);
      if (
        deps.isMoving?.(id) ||
        !session?.live ||
        session.hasLoop ||
        (session.status !== 'working' && session.status !== 'needsYou')
      )
        return;
      return () => {
        if (host.get(id) !== session)
          throw new ServiceError('TEAM_ENDED', 'The agent session changed.');
        return turnFinished(session);
      };
    },
    interrupt: async (id) => {
      deps.autoResume?.off(id);
      const session = host.get(id);
      if (session?.live) await session.interrupt();
    },
    start: async (sessionId, text, images, wanted, cancelled) => {
      const submit = () =>
        send({
          sessionId,
          text,
          images,
          team: true,
          wanted: () => wanted() && !teamBusy(host.get(sessionId)),
        });
      await (deps.autoResume ? deps.autoResume.whileWriting(sessionId, submit) : submit());
      const session = host.get(sessionId);
      if (!session) throw new ServiceError('NOT_LIVE', 'The team session ended.');
      return { reply: teamReply(session, wanted, cancelled) };
    },
  });
  router.register('chat.teamSend', async (p) => {
    deps.refuseThreads?.(p.sessionId);
    await teams.send(p);
    return {};
  });
  /**
   * `chat.createTeam`: a new Claude + Codex team in one call. Both agents are
   * written as rows only, waiting to start (no process), and the first message
   * goes to the team as its first turn. All or nothing: when that turn isn't
   * accepted, the rows go again and the error reaches the client, which still
   * holds the message. A retry with the same ids waits for the first try.
   */
  const creatingTeams = new Map<string, Promise<{ sessionId: string }>>();
  const createTeam = async (p: Params<'chat.createTeam'>): Promise<{ sessionId: string }> => {
    const { cwd, lead, claude, codex, ...team } = p;
    const leadId = lead === 'claude' ? claude.sessionId : codex.sessionId;
    const otherId = lead === 'claude' ? codex.sessionId : claude.sessionId;
    if (isCodexSession(claude.sessionId) || !isCodexSession(codex.sessionId))
      throw new ServiceError('INVALID_PARAMS', 'Each agent needs an id of its own runtime');
    if (
      (claude.model !== undefined && isCodexModel(claude.model)) ||
      (codex.model !== undefined && !isCodexModel(codex.model))
    )
      throw new ServiceError('INVALID_PARAMS', 'Each agent needs a model of its own runtime');
    const choicesOf = (a: typeof claude, isCodex: boolean) => ({
      model: model(a.model),
      effort: effort(a.effort, isCodex),
      permissionMode: permissionMode(a.permissionMode),
    });
    const choices = { claude: choicesOf(claude, false), codex: choicesOf(codex, true) };
    const pair = db.agentPair(leadId);
    if (pair?.peerId === otherId && pair.activeId === leadId && knownCwd(leadId) === cwd) {
      // Started: a run is going, or an agent already took a turn.
      if (teams.status(leadId).running || !db.agentPending(leadId) || !db.agentPending(otherId))
        return { sessionId: leadId };
      // Rows a crash left before the first turn was accepted: start over.
      for (const id of [leadId, otherId]) {
        host.end(id);
        db.deleteSession(id);
      }
      catalog.invalidate();
    }
    if (
      [leadId, otherId].some((id) => knownCwd(id) !== undefined || db.agentPair(id) !== undefined)
    )
      throw new ServiceError('INVALID_PARAMS', 'This conversation already exists.');
    await requireRunnable(claude.model ?? claude.sessionId);
    await requireRunnable(codex.model ?? codex.sessionId);
    for (const runtime of ['claude', 'codex'] as const) {
      const problem = deps.signInProblem?.(runtime);
      if (problem) throw new ServiceError(CONTINUATION_ERRORS.signedOut, problem);
    }
    if (!(await stat(cwd).catch(() => null))?.isDirectory())
      throw new ServiceError('NOT_FOUND', 'This folder is missing.');
    // Checked again after the awaits: another call may have taken an id meanwhile.
    if ([leadId, otherId].some((id) => knownCwd(id) !== undefined || db.agentPair(id)))
      throw new ServiceError('INVALID_PARAMS', 'This conversation already exists.');
    const projectId = catalog.projectIdOfCwd(cwd);
    const now = clock();
    for (const id of [leadId, otherId])
      db.upsertSession({ sessionId: id, cwd, summary: '', lastModified: now }, projectId);
    db.createAgentPair(leadId, otherId);
    for (const [id, c] of [
      [claude.sessionId, choices.claude],
      [codex.sessionId, choices.codex],
    ] as const) {
      db.saveAgentChoices(id, {
        ...(c.model ? { model: c.model } : {}),
        ...(c.effort ? { effort: c.effort } : {}),
      });
      // `permissionMode()` accepted it from PERMISSION_MODES, the chat modes.
      if (c.permissionMode) db.setPermissionMode(id, c.permissionMode as ChatPermissionMode);
    }
    nameChat(leadId, cwd, team.text, false);
    catalog.invalidate();
    const title = catalog.summary(leadId)?.title;
    if (title) db.setAutoTitle(otherId, title);
    markSeen(leadId);
    changed([leadId, otherId]);
    try {
      await teams.send({ sessionId: leadId, ...team });
    } catch (err) {
      for (const id of [leadId, otherId]) {
        host.end(id);
        db.deleteSession(id);
      }
      catalog.invalidate();
      changed([leadId, otherId]);
      throw err;
    }
    return { sessionId: leadId };
  };
  router.register('chat.createTeam', async (p) => {
    const key = p.lead === 'claude' ? p.claude.sessionId : p.codex.sessionId;
    const pending = creatingTeams.get(key);
    if (pending) return pending;
    const job = createTeam(p);
    creatingTeams.set(key, job);
    try {
      return await job;
    } finally {
      creatingTeams.delete(key);
    }
  });
  router.register('chat.teamStatus', async (p) => teams.status(p.sessionId));
  router.register('chat.teamStop', async (p) => {
    await teams.stop(p);
    return {};
  });
  router.register('chat.send', (p) => {
    const submit = () => send({ ...p, byOwner: true });
    return deps.autoResume ? deps.autoResume.whileWriting(p.sessionId, submit) : submit();
  });
  // Protocol 12: starts the chat's process without a message (the MCP panel needs one to ask).
  router.register('chat.wake', async (p) => {
    if (deps.isMoving?.(p.sessionId)) {
      throw new ServiceError(MOVE_ERRORS.moving, 'This chat is being moved to another machine');
    }
    const away = deps.awayTo?.(p.sessionId);
    if (away) throw new ServiceError(MOVE_ERRORS.moved, `This chat moved to ${away.name}`);
    await resumedOrLive(p.sessionId);
    return {};
  });

  router.register('chat.markSeen', async (p) => {
    markSeen(p.sessionId);
    return {};
  });

  router.register('chat.interrupt', async (p) => {
    if (teams.status(p.sessionId).running) {
      await teams.stop(p);
      return {};
    }
    deps.ownerStopped?.(p.sessionId);
    deps.autoResume?.off(p.sessionId);
    const s = host.get(p.sessionId);
    if (s?.live) await s.interrupt();
    return {};
  });

  router.register('chat.withdraw', async (p) => {
    const queued = teams.withdraw(p.sessionId, p.messageId);
    if (queued) return queued;
    const s = host.get(p.sessionId);
    if (!s) throw new ServiceError('NOT_QUEUED', 'The agent has already received this message');
    return s.withdraw(p.messageId);
  });

  const release = (sessionId: string): void => {
    forget(sessionId); // the next read sees the live turns, or the chat's new history
    timelineReads.forget(sessionId);
    deps.onReleased?.(sessionId);
    if (!host.get(sessionId)) return;
    host.end(sessionId);
    changed([sessionId]);
  };

  /**
   * Indexing waits while a turn runs, so a chat ended mid-turn may not be
   * indexed yet. It is indexed before this answers (for at most
   * `END_INDEX_WAIT_MS`), so it stays listed and can be moved at once ("End
   * this chat and archive it?"). Past the cap the answer comes anyway; a move
   * right after may then skip the chat as `NOT_FOUND`, which the UI reports.
   */
  router.register('chat.end', async (p) => {
    if (teams.status(p.sessionId).running) await teams.stop(p);
    deps.ownerStopped?.(p.sessionId);
    await endChat(p.sessionId);
    return {};
  });

  // A paired peer may be between processes. Store its defaults without waking it.
  const savePausedChoice = async (id: string, field: 'model' | 'effort', value: string) => {
    const codex = isCodexSession(id);
    if (!db.agentPair(id)) throw new ServiceError('NOT_LIVE', 'This chat is not running');
    if (field === 'model' && (isCodexModel(value) !== codex || value === 'codex:'))
      throw new ServiceError('INVALID_PARAMS', 'The chat id must match its model runtime');
    const [models, header] = codex
      ? await Promise.all([adapter.models?.(), adapter.getSessionHeader?.(id)])
      : [];
    const paused = host.get(id);
    if (paused?.live || !db.agentPair(id))
      throw new ServiceError('TURN_BUSY', 'The chat changed. Try again.');
    const choices = { ...db.agentChoices(id), ...paused?.choices, [field]: value };
    if (codex) {
      const current = choices.model ?? header?.model;
      const selected = models?.find((m) =>
        current && current !== 'codex:default'
          ? m.value === current
          : m.isDefault || m.value === 'codex:default',
      );
      if (!selected) throw new ServiceError('INVALID_PARAMS', 'Choose an available Codex model.');
      const supported = (level: string) => !!selected.supportedEffortLevels?.includes(level);
      if (field === 'effort' && !supported(value))
        throw new ServiceError('INVALID_PARAMS', 'This Codex model does not offer that effort.');
      // A new model drops a saved effort it lacks, so the model's default applies.
      if (field === 'model') {
        const previous = choices.effort ?? header?.effort;
        if (previous && supported(previous)) choices.effort = previous;
        else delete choices.effort;
      }
    }
    db.saveAgentChoices(id, choices);
    paused?.setPausedChoices(choices);
    changed([id]);
    return {};
  };

  router.register('chat.setModel', async (p) => {
    const value = model(p.value)!;
    if (!host.get(p.sessionId)?.live) return savePausedChoice(p.sessionId, 'model', value);
    const live = requireLive(p.sessionId);
    await live.setModel(value);
    db.saveAgentChoices(p.sessionId, live.choices);
    return {};
  });

  router.register('chat.setPermissionMode', async (p) => {
    const value = permissionMode(p.value)!;
    const live = requireLive(p.sessionId);
    deps.modeChosen?.(p.sessionId);
    await live.setPermissionMode(value);
    return {};
  });

  const liveSoloCodex = (sessionId: string): LiveSession => {
    if (!isCodexSession(sessionId) || db.agentPair(sessionId))
      throw new ServiceError('INVALID_PARAMS', 'This command requires a solo Codex chat.');
    if (deps.isMoving?.(sessionId))
      throw new ServiceError(MOVE_ERRORS.moving, 'This chat is busy. Try again shortly.');
    if (deps.awayTo?.(sessionId) || historyOf(sessionId).sessionStore !== undefined)
      throw new ServiceError(MOVE_ERRORS.moved, 'Open the Codex chat on its own machine.');
    teams.checkSend(sessionId);
    return requireLive(sessionId);
  };

  router.register('codex.catalog', ({ sessionId, kind }) =>
    liveSoloCodex(sessionId).codexCatalog(kind),
  );

  router.register('codex.goal', async ({ sessionId, ...action }) => {
    const live = liveSoloCodex(sessionId);
    if (action.action === 'get') return live.codexGoal(action);
    const activateGoal = action.action === 'set' || action.action === 'resume';
    if (activateGoal && live.status !== 'idle')
      throw new ServiceError('TURN_BUSY', 'Wait for Codex to finish before starting a goal.');

    // Keep an agent switch from taking the thread during a native goal mutation.
    deps.transferLocks.lock(sessionId, 'codex.goal');
    try {
      const apply = async () => {
        // A goal starts turns as a message does.
        const taken = activateGoal ? deps.ownerWrites?.(sessionId) : undefined;
        const result = await live.codexGoal(action);
        taken?.();
        return result;
      };
      const result = await (deps.autoResume?.whileWriting(sessionId, apply) ?? apply());
      if (activateGoal && result.goal?.status === 'active') activate(sessionId);
      return result;
    } finally {
      deps.transferLocks.unlock(sessionId);
    }
  });

  router.register('chat.setEffort', async (p) => {
    const value = effort(p.value, isCodexSession(p.sessionId))!;
    if (!host.get(p.sessionId)?.live) return savePausedChoice(p.sessionId, 'effort', value);
    const live = requireLive(p.sessionId);
    await live.setEffort(value);
    db.saveAgentChoices(p.sessionId, live.choices);
    return {};
  });

  /** Only a chat Threadgarden runs has tasks it can stop (`NOT_LIVE` otherwise). */
  router.register('chat.stopTask', async (p) => {
    await requireLive(p.sessionId).stopTask(p.taskId);
    return {};
  });

  router.register('chat.respond', async (p) => {
    const s = host.get(p.sessionId);
    const pending = s
      ?.pendingRequests()
      .find((r) => r.kind === 'permissionRequest' && r.requestId === p.requestId);
    if (!s || !pending) {
      throw new ServiceError('NOT_FOUND', `No pending request ${p.requestId} in this chat`);
    }
    s.respond(p.requestId, {
      decision: p.decision,
      ...(p.reason === undefined ? {} : { reason: p.reason }),
      ...(p.suggestionIndex === undefined ? {} : { suggestionIndex: p.suggestionIndex }),
      ...(p.updatedInput === undefined ? {} : { updatedInput: p.updatedInput }),
    });
    if (pending.kind === 'permissionRequest' && choosesMode(pending, p)) {
      deps.modeChosen?.(p.sessionId);
    }
    return {};
  });

  router.register('chat.fork', async (p) => {
    // Ruling R5: the SDK forks a local transcript; a moved chat has none here.
    if (historyOf(p.sessionId).sessionStore !== undefined) {
      throw new ServiceError('FORK_FAILED', 'Not available for a moved chat yet');
    }
    const s = host.get(p.sessionId);
    const uuid = s ? s.messageUuidOf(p.upToItemId) : (p.upToItemId.split(':')[0] ?? '');
    if (!uuid) throw new ServiceError('INVALID_PARAMS', 'upToItemId must name a message');
    let forked: { sessionId: string };
    try {
      forked = await adapter.forkSession(p.sessionId, { upToMessageId: uuid });
    } catch (err) {
      throw new ServiceError('FORK_FAILED', `Could not fork this chat: ${errorText(err)}`);
    }
    await deps.indexNow([forked.sessionId]).catch((err: unknown) => {
      deps.onError(err, `index fork ${forked.sessionId}`);
    });
    const mode = db.getPermissionMode(p.sessionId);
    if (mode !== undefined) db.setPermissionMode(forked.sessionId, mode);
    return { sessionId: forked.sessionId };
  });

  /** The named chat if live, else any live chat in `cwd` (`claudeOnly`: not a Codex one). */
  const liveFor = (sessionId: string | undefined, cwd: string | undefined, claudeOnly = false) => {
    const own = sessionId === undefined ? undefined : host.get(sessionId);
    if (own?.live) return own;
    if (cwd === undefined) return undefined;
    const other = host
      .list()
      .find((c) => c.live && c.cwd === cwd && !(claudeOnly && isCodexSession(c.sessionId)));
    return other ? host.get(other.sessionId) : undefined;
  };

  /**
   * Slash commands come from a running process; the last answer per project
   * (and overall) is remembered for chats without one (new or history chats).
   * Which of them are skills comes with the process's first turn: until then
   * the project's remembered list stands in, if it has that.
   */
  router.register('chat.commands', async (p) => {
    const cwd =
      p.cwd ??
      (p.sessionId === undefined
        ? undefined
        : (host.get(p.sessionId)?.cwd ?? db.getSession(p.sessionId)?.cwd ?? undefined));
    if (p.sessionId && isCodexSession(p.sessionId)) {
      const codex = host.get(p.sessionId);
      if (codex?.live) {
        try {
          return (await codex.supportedCommands()).map(toCommand);
        } catch (error) {
          deps.onError(error, 'Codex commands');
        }
      }
      return CODEX_COMMANDS.map(toCommand);
    }
    const remembered = (folder: string): Command[] | undefined =>
      commandsByCwd.get(folder) ?? storedCommands(db.getUiState(`${COMMANDS_KEY}:${folder}`));
    const s = liveFor(p.sessionId, cwd, true);
    if (s) {
      try {
        const list = claudeCommands(await s.supportedCommands(), s.skills);
        if (!marksSkills(list)) {
          const before = remembered(s.cwd);
          if (before && marksSkills(before)) return before;
        }
        commandsByCwd.set(s.cwd, list);
        lastCommands = list;
        if (list.length > 0) {
          db.setUiState(`${COMMANDS_KEY}:${s.cwd}`, list);
          db.setUiState(COMMANDS_KEY, list);
        }
        return list;
      } catch (err) {
        deps.onError(err, `supportedCommands (session ${s.sessionId})`);
      }
    }
    return (cwd === undefined ? undefined : remembered(cwd)) ?? lastCommands ?? [];
  });

  router.register('chat.yap', async (p) => {
    if (!deps.yap) throw new ServiceError('UNAVAILABLE', 'Yap mode is unavailable.');
    if (
      p.sessionId &&
      (knownCwd(p.sessionId) !== p.cwd || isCodexSession(p.sessionId) !== isCodexModel(p.model))
    )
      throw new ServiceError('INVALID_PARAMS', 'Choose a model and folder from this chat.');
    if (p.model === 'codex:' || isCodexSession(p.model))
      throw new ServiceError('INVALID_PARAMS', 'Choose a model.');
    await requireRunnable(p.model);
    return deps.yap(p);
  });

  // Like chat.create, a paired device can select a folder for a new conversation.
  // Existing sessions stay bound to the exact folder selected when recording began.
  router.register('chat.yapSave', async (p) => {
    if (!deps.yapSave) throw new ServiceError('UNAVAILABLE', 'Saving Yap notes is unavailable.');
    if (
      p.sessionId &&
      (knownCwd(p.sessionId) !== p.cwd ||
        deps.awayTo?.(p.sessionId) ||
        deps.isMoving?.(p.sessionId))
    )
      throw new ServiceError('INVALID_PARAMS', 'The chat is no longer in this folder.');
    return deps.yapSave(p);
  });

  const threadEfforts: ChatHandlers['threadEfforts'] = async (sessionId, agent) => {
    const codex = agent === 'codex';
    const own = host.get(sessionId);
    // A Claude chat can also offer Codex and vice versa. Don't start a Claude
    // chat for discovery. Reuse its last catalog as the new-chat picker does.
    const source =
      isCodexSession(sessionId) === codex
        ? own
        : codex
          ? undefined
          : liveFor(undefined, own?.cwd, true);
    let rows: Model[] | undefined = codex ? undefined : lastModels;
    const lookup = async () => {
      if (source?.live) {
        const models = await source.supportedModels();
        rows = codex ? models.map(toModel) : claudeModels(models);
      } else if (codex && adapter.models) {
        rows = (await adapter.models()).map(toModel);
      }
    };
    // An unresponsive catalog must not keep an otherwise valid plan waiting.
    try {
      await within(lookup(), 3_000);
    } catch (error) {
      deps.onError(error, 'thread effort levels');
    }
    const model = rows?.find((m) => m.isDefault) ?? rows?.[0];
    const levels = model?.supportedEffortLevels;
    if (!Array.isArray(levels)) return [];
    return [
      ...new Set(
        levels.filter(
          (level) =>
            ThreadEffortSchema.safeParse(level).success && (codex || EFFORT_LEVELS.includes(level)),
        ),
      ),
    ];
  };

  router.register('chat.models', async (p) => {
    const s =
      liveFor(p.sessionId, p.cwd) ?? liveFor(undefined, host.list().find((c) => c.live)?.cwd);
    if (p.sessionId && isCodexSession(p.sessionId) && s?.sessionId === p.sessionId) {
      try {
        return (await s.supportedModels()).map(toModel);
      } catch (error) {
        deps.onError(error, 'Codex models');
      }
    }
    if (s && !isCodexSession(s.sessionId)) {
      try {
        const models = claudeModels(await s.supportedModels());
        if (models.length && JSON.stringify(models) !== JSON.stringify(lastModels))
          db.setUiState(CLAUDE_MODELS_KEY, models);
        lastModels = models;
      } catch (err) {
        deps.onError(err, `supportedModels (session ${s.sessionId})`);
      }
    }
    // A conversation keeps its runtime. A new-chat picker includes both providers.
    if (p.sessionId && !isCodexSession(p.sessionId)) return lastModels ?? [];
    const codex = adapter.models ? (await adapter.models()).map(toModel) : [];
    if (p.sessionId) return codex;
    return [...(lastModels ?? []), ...codex];
  });

  return {
    switchAgent,
    threadEfforts,
    teamRunning: (id) => teams.status(id).running,
    // At service start a chat cut off before it was indexed is known from the live list only.
    folderOf: (id) => knownCwd(id) ?? db.listLive().find((c) => c.sessionId === id)?.cwd,
    createThread,
    send,
    requireRunnable,
    end: endChat,
    release,
    resumedOrLive: async (id, wanted) => {
      teams.checkSend(id);
      const session = await resumedOrLive(id, wanted);
      teams.checkSend(id);
      return session;
    },
    activate,
    conversation,
    opening,
  };
};
