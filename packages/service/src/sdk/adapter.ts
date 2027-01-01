/**
 * Runtime boundary for chats and history. The existing normalized-message contract
 * is Claude-shaped; Codex translates its thread/turn events at this boundary.
 * MultiAdapter dispatches by provider, tests use FakeAdapter, and only
 * real-adapter.ts imports Claude SDK runtime code.
 */
import type {
  AccountInfo,
  CanUseTool,
  EffortLevel,
  ModelInfo as ClaudeModelInfo,
  PermissionMode,
  SDKMessage,
  SDKSessionInfo,
  McpServerStatus,
  SDKUserMessage,
  SessionMessage,
  SessionStore,
  SlashCommand as ClaudeSlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  Settings,
  ChatHeaderInfo,
  CodexGoalAction,
  CodexGoalResult,
  CodexCatalogKind,
  CodexCatalogResult,
} from '@threadgarden/protocol';
import type { ExternalSession } from '../external/poller.js';
import type { ThreadgardenContext } from '../chat/tg-tools.js';
import type { EarlierPart } from './history-reads.js';

export type {
  AccountInfo,
  CanUseTool,
  HookCallback,
  HookInput,
  McpServerStatus,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKSessionInfo,
  SDKSystemMessage,
  SDKUserMessage,
  SessionMessage,
  SessionStore,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';

/** Codex identifies its native skills directly. Claude reports them separately at init. */
export type SlashCommand = ClaudeSlashCommand & { skill?: string };

/** Reasoning labels are provider-owned (Codex also offers none/minimal and future levels). */
export type Effort = string;
export type ModelInfo = Omit<ClaudeModelInfo, 'supportedEffortLevels'> & {
  supportedEffortLevels?: string[];
  /** The model its runtime uses when none is named (Codex's catalog and config). */
  isDefault?: boolean;
  /** The effort the runtime uses with this model when none is chosen (Codex's catalog). */
  defaultEffort?: string;
};
/**
 * A runtime's effective effort: a named level; `null` when no effort is sent
 * (a model without effort, or effort unset); a number for a numeric thinking
 * budget, which names no level; `undefined` when it did not say.
 */
export type EffortReading = Effort | null | number | undefined;
export const CLAUDE_EFFORT_LEVELS: readonly EffortLevel[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export type StartOptions = {
  cwd: string;
  /**
   * Session id for a new chat (a UUID chosen by Threadgarden, maps to the SDK's
   * `sessionId` option), so the id is known before the CLI's `system/init`
   * arrives. Never combined with `resume`.
   */
  sessionId?: string;
  resume?: string;
  /**
   * With `resume`: the store a moved chat lives in (`move/store.ts`). The SDK
   * reads the transcript from it and mirrors the new turns back into it.
   */
  sessionStore?: SessionStore;
  model?: string;
  effort?: Effort;
  permissionMode?: PermissionMode;
  /** The "Suggest my next reply" setting: the SDK's `promptSuggestions`, only when true. */
  promptSuggestions?: boolean;
  /**
   * Claude only: folders beyond `cwd` the process may read without asking
   * (the SDK's `additionalDirectories`). A continuation target gets the one
   * folder holding its history, while that history waits (`readableDirs`).
   */
  additionalDirectories?: string[];
  /**
   * A chat Threadgarden runs (not its sign-in helper): Claude gets the
   * Threadgarden prompt `append` and the `threadgarden` tools, Codex the same
   * text as developer instructions plus native process tools when available.
   */
  threadgarden?: ThreadgardenContext;
  /**
   * Claude only: asked before each prompt runs, with what submitted it when
   * Claude Code says so (`schedule_wakeup`: a timer of the process). False ends
   * it there: no request is made, and the chat's history gets nothing.
   */
  mayRun?: (prompt: string, source?: string) => Promise<boolean>;
  env: Record<string, string | undefined>;
  claudePath: string;
  canUseTool: CanUseTool;
};

export type PageOptions = { limit?: number; offset?: number };

/**
 * Where a session's history is read. Empty: Claude Code's local transcripts
 * (all projects). A chat moved here: Threadgarden's store, with `dir` its
 * folder on this machine.
 */
export type HistoryOptions = { dir?: string; sessionStore?: SessionStore };

/**
 * A Codex chat's history fingerprint, compared before and after an idle
 * reclaim so an unchanged chat can resume without asking again. Size and
 * time alone miss a turn made elsewhere before the reclaim (the checkpoint
 * then includes it) or hidden by a clock step back, so the newest turn id
 * joins them (`CodexStore.revision`).
 */
export type HistoryRevision = { lastModified: number; fileSize: number; lastTurnId?: string };

/** Which local transcript `importSession` copies (SDK `importSessionToStore`). */
export type ImportOptions = { dir?: string; includeSubagents: boolean };

// ── v1.2 C1: chat titles ──

/**
 * A one-shot, tool-less question to a small model (chat titles, topics). Claude uses one turn
 * without settings or persistence; Codex uses an isolated ephemeral native thread.
 */
export type OneShotOptions = {
  /** Source conversation for provider and account routing; never resumed. */
  sourceSessionId?: string;
  prompt: string;
  systemPrompt: string;
  /** A Claude model alias/id, or a provider-qualified `codex:` model. */
  model: string;
  /**
   * Codex: run on the catalog's fast model (when the chat uses OpenAI's own
   * provider) at the lowest reasoning effort it offers, instead of `model` at
   * the configuration's effort, which may be high enough to outlast the
   * caller's timeout. Claude callers name a small model themselves.
   */
  fast?: boolean;
  cwd: string;
  /** The same environment as the user's sessions (Threadgarden's API key included). */
  env: Record<string, string | undefined>;
  claudePath: string;
  /** Aborts the query (timeout, service shutdown). */
  signal: AbortSignal;
  /**
   * The query's session id (a fresh UUID): its process shows in Claude Code's
   * session list while it runs, and Threadgarden leaves it out of external chats.
   */
  sessionId: string;
};

/** A one-shot question the API refused, with the SDK's name for why (`rate_limit`, …). */
export class OneShotError extends Error {
  constructor(readonly apiError: string) {
    super(`one-shot query failed: ${apiError}`);
  }
}

/**
 * Protocol 12: a Claude session's MCP servers. The auth methods pass sign-in
 * links and callback URLs through; callers never store or log them.
 */
export interface McpControls {
  status(): Promise<McpServerStatus[]>;
  reconnect(name: string): Promise<void>;
  toggle(name: string, enabled: boolean): Promise<void>;
  authenticate(name: string, redirectUri?: string): Promise<unknown>;
  submitCallback(name: string, callbackUrl: string): Promise<unknown>;
  clearAuth(name: string): Promise<unknown>;
}

/**
 * Protocol 14: signing in to Claude. Results pass sign-in links through;
 * callers never store or log them or the codes.
 */
export interface LoginControls {
  /** claude_authenticate with `loginWithClaudeAi: true`. */
  start(): Promise<unknown>;
  /** claude_oauth_callback. */
  submit(code: string, state: string): Promise<unknown>;
  /** claude_oauth_wait_for_completion. */
  wait(): Promise<unknown>;
}

export interface AgentSession {
  /** False when the runtime cannot register thread tools on this chat (older Codex resumes). */
  readonly hasThreadTools?: boolean;
  /** Single-consumer stream of everything the SDK emits; ends when the session ends. */
  readonly messages: AsyncIterable<SDKMessage>;
  /** Queued messages have not joined the transcript yet and can be returned on Stop. */
  send(m: SDKUserMessage, queued?: boolean): void;
  /**
   * Stops the running turn and cancels every message still queued, as the
   * terminal's Esc does: each gets a `cancelled` `command_lifecycle` frame.
   * (A Claude Code without the `interrupt_cancel_queued_v1` capability keeps
   * them, and they run next.)
   */
  interrupt(): Promise<void>;
  /**
   * Takes back a message Claude has not taken up yet, by the uuid it was sent
   * under: true when it was still queued (its `cancelled` frame comes before
   * this resolves), false when a turn already has it.
   */
  cancelQueued(uuid: string): Promise<boolean>;
  setModel(m?: string): Promise<void>;
  setPermissionMode(m: PermissionMode): Promise<void>;
  /** Runtimes with a native reasoning control (Codex) use it instead of Claude's `/effort`. */
  setEffort?(effort: Effort): Promise<void>;
  /** Explicit goal commands on this live thread, separate from chat input. */
  codexGoal?(action: CodexGoalAction): Promise<CodexGoalResult>;
  codexCatalog?(kind: CodexCatalogKind): Promise<CodexCatalogResult>;
  /** Effective runtime effort (see `EffortReading`). */
  getEffort?(): Promise<EffortReading>;
  /** Stops one task (SDK `Query.stopTask`); its `stopped` task_notification follows in `messages`. */
  stopTask(taskId: string): Promise<void>;
  supportedCommands(): Promise<SlashCommand[]>;
  supportedModels(): Promise<ModelInfo[]>;
  accountInfo(): Promise<AccountInfo>;
  /**
   * v1.3 B: the SDK's experimental usage reading (plan rate-limit windows),
   * unparsed; absent when this SDK does not offer it. Callers parse it
   * leniently and fall back to the rate-limit events on any failure.
   */
  usage?: () => Promise<unknown>;
  /** Codex only: this chat's history fingerprint as its own runtime left it, taken at idle reclaim. */
  historyInfo?(): HistoryRevision | undefined;
  /** Claude sessions only (Codex has none). */
  readonly mcp?: McpControls;
  /** Claude sessions only (Codex has none). */
  readonly login?: LoginControls;
  close(): void;
  /** Resolves when the process is gone; asked once `messages` ended, which `close` does at once. */
  exited?(): Promise<void>;
}

export interface AgentAdapter {
  configure?(settings: Settings): void;
  externalSessions?(): Promise<ExternalSession[]>;
  dispose?(): void;
  getSessionHeader?(sessionId: string): Promise<ChatHeaderInfo>;
  codexLoginEnv?(): NodeJS.ProcessEnv;
  codexInfo?(): { path: string; home: string; historyProblem?: string };
  /** Optional provider catalog, also available before any session is running. */
  models?(): Promise<ModelInfo[]>;
  /** Checks an alternative runtime without requiring Claude installation or authentication. */
  requireCodex?(): Promise<void>;
  resumeCommand?(sessionId: string): Promise<string | undefined>;
  start(o: StartOptions): AgentSession;
  listSessions(o?: PageOptions & HistoryOptions): Promise<SDKSessionInfo[]>;
  /** Histories without a filesystem watcher, refreshed separately from watched history. */
  listPolledSessions?(): Promise<SDKSessionInfo[]>;
  getSessionInfo(id: string, o?: HistoryOptions): Promise<SDKSessionInfo | undefined>;
  /** Codex only: a freshly read history fingerprint, to compare with an idle checkpoint. */
  historyRevision?(id: string): Promise<HistoryRevision | undefined>;
  getSessionMessages(id: string, o?: PageOptions & HistoryOptions): Promise<SessionMessage[]>;
  /**
   * The part of a chat before the message `before` (an SDK uuid), which
   * `getSessionMessages` leaves out: from before a compaction, or beyond what is
   * kept of a very long chat. Undefined when the chat has no such message. Claude only.
   */
  getEarlierMessages?(
    id: string,
    before: string,
    o?: HistoryOptions,
  ): Promise<EarlierPart | undefined>;
  getSubagentMessages?(
    id: string,
    agentId: string,
    o?: PageOptions & HistoryOptions,
  ): Promise<SessionMessage[]>;
  /** The ids of a chat's sub-agent transcripts (Claude's `subagents` folder); none for Codex. */
  listSubagents?(id: string, o?: HistoryOptions): Promise<string[]>;
  forkSession(id: string, o: { upToMessageId?: string }): Promise<{ sessionId: string }>;
  /**
   * Protocol 9: copies a chat's local transcript (and its subagents') into
   * `store` (a move's export; the indexer counts tokens with a store that
   * keeps nothing). Only reads Claude Code's files.
   */
  importSession(id: string, store: SessionStore, o: ImportOptions): Promise<void>;
  /** v1.2 C1: the model's answer to a one-shot question; rejects on any failure. */
  oneShot(o: OneShotOptions): Promise<string>;
}
