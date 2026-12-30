/**
 * `AgentAdapter` over the real Claude Agent SDK — the only module that calls
 * SDK runtime code. Each session is one `query()` in streaming-input mode:
 * `send()` pushes `SDKUserMessage`s into an input queue the SDK reads from,
 * and the process lives until `close()` ends that queue.
 *
 * Startup failures (§6.4) reach the host as a zeroed `error_during_execution`
 * result carrying `startup_failure_reason` in the message stream; the env flag
 * set here makes the CLI write that result for every known cause, and
 * `LiveSession` maps it with `startupFailureMessage`.
 */
import {
  forkSession,
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  importSessionToStore,
  listSessions,
  listSubagents,
  query,
  type SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import { PROCESS_INSTRUCTIONS, TG_PROCESS_TOOLS } from '../chat/process-tools.js';
import { TG_THREAD_TOOLS, THREAD_INSTRUCTIONS } from '../chat/thread-tools.js';
import {
  CLAUDE_APPEND,
  createTgServer,
  isTgReadTool,
  TG_SERVER,
  TG_READ_TOOLS,
  type ThreadgardenContext,
} from '../chat/tg-tools.js';
import type {
  AccountInfo,
  AgentAdapter,
  AgentSession,
  CanUseTool,
  EffortReading,
  HistoryOptions,
  HookCallback,
  ImportOptions,
  LoginControls,
  McpControls,
  ModelInfo,
  OneShotOptions,
  Options,
  PageOptions,
  PermissionMode,
  SDKMessage,
  SDKSessionInfo,
  SDKUserMessage,
  SessionMessage,
  SessionStore,
  SlashCommand,
  StartOptions,
} from './adapter.js';
import { CLAUDE_EFFORT_LEVELS, OneShotError } from './adapter.js';
import {
  LARGE_TRANSCRIPT_BYTES,
  ReadBudget,
  followsCompaction,
  fromPrompt,
  markPartial,
  readEarlier,
  readRecent,
  type EarlierPart,
} from './history-reads.js';

/** The SDK functions the adapter uses; injectable so tests need no `claude` process. */
export type SdkApi = {
  query: typeof query;
  listSessions: typeof listSessions;
  getSessionInfo: typeof getSessionInfo;
  getSessionMessages: typeof getSessionMessages;
  getSubagentMessages?: typeof getSubagentMessages;
  listSubagents?: typeof listSubagents;
  forkSession: typeof forkSession;
  importSessionToStore: typeof importSessionToStore;
};

const realSdk: SdkApi = {
  query,
  listSessions,
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSubagents,
  forkSession,
  importSessionToStore,
};

/**
 * The environment for a session's `claude` process. The SDK's `env` option
 * replaces the inherited environment, so `base` is copied whole (PATH, HOME,
 * proxies, a gateway's auth token, a cloud provider…) except
 * `ANTHROPIC_API_KEY`: on a desktop the only API key a session gets is
 * Threadgarden's own (§5.5), added only when set.
 *
 * An inherited key is dropped because SDK sessions use it without asking.
 * Interactive Claude Code asks once before an `ANTHROPIC_API_KEY` from the
 * environment replaces the subscription login and remembers a refusal; in
 * SDK mode the key is always used when present, so a key left in the shell
 * would quietly bill the API instead of the plan.
 *
 * `keepInheritedKey` (a headless Linux service) keeps it: there the
 * environment comes only from its systemd unit (in a WSL worker's distro too),
 * written on purpose. Threadgarden's own key never reaches a remote machine
 * (`auth.setApiKey` is local only), so it is the only way to run such a
 * machine on an API key.
 *
 * `keyFrom` (a native Windows worker) names the one variable a key is taken
 * from instead. Such a worker runs with the user's whole environment, where an
 * `ANTHROPIC_API_KEY` set for some other tool would bill every chat, so that
 * one is dropped as on a desktop, and only a key set for Threadgarden on
 * purpose (`THREADGARDEN_ANTHROPIC_API_KEY`) becomes the session's.
 *
 * Names match case-insensitively: Windows' do, so `Anthropic_Api_Key` is the
 * same variable to Claude Code there.
 */
export const buildSessionEnv = (
  base: NodeJS.ProcessEnv,
  apiKey: string | null,
  opts: { keepInheritedKey?: boolean; keyFrom?: string } = {},
): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = { ...base };
  const take = (name: string): string | undefined => {
    let value: string | undefined;
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() !== name.toUpperCase()) continue;
      value ??= env[key];
      delete env[key];
    }
    return value;
  };
  if (opts.keyFrom !== undefined) {
    take('ANTHROPIC_API_KEY');
    const chosen = take(opts.keyFrom);
    if (chosen) env.ANTHROPIC_API_KEY = chosen;
  } else if (opts.keepInheritedKey !== true) {
    take('ANTHROPIC_API_KEY');
  }
  if (apiKey !== null) env.ANTHROPIC_API_KEY = apiKey;
  return env;
};

/** The variable a native Windows worker takes an API key from (`buildSessionEnv`'s `keyFrom`). */
export const WINDOWS_API_KEY_VARIABLE = 'THREADGARDEN_ANTHROPIC_API_KEY';

/** Claude Code refuses Bypass permissions (and its opt-in) when it runs as root. */
export const canBypassPermissions = (): boolean => process.getuid?.() !== 0;

/**
 * SDK options for a session started by Threadgarden (Global Constraints). User text
 * is never `client_composed` / `verbatimPrompts`, so `@path` mentions and
 * `/commands` behave as in the CLI. `resume` and `sessionId` are exclusive
 * in the SDK (without `forkSession`); when resuming, the resumed id is the
 * session id.
 *
 * `perTaskStopAffordance` declares that Threadgarden renders a Stop per background
 * task wired to `stop_task` (the Activity panel). With it, an interrupt
 * (Stop / Esc) only aborts the current turn and spares running background
 * agents and processes; without it the CLI fails closed and an interrupt
 * kills them all. Ending the session still ends them.
 *
 * `allowDangerouslySkipPermissions` only makes `bypassPermissions` available,
 * like the CLI's `--allow-dangerously-skip-permissions`. Claude Code also
 * rejects that opt-in as root, even in Default mode, so root sessions omit it.
 * Other sessions opt in so their header can switch to bypass without restarting.
 */
export const buildQueryOptions = (o: StartOptions): Options => {
  const opts: Options = {
    cwd: o.cwd,
    pathToClaudeCodeExecutable: o.claudePath,
    settingSources: ['user', 'project', 'local'],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    includePartialMessages: true,
    perTaskStopAffordance: true,
    canUseTool: o.canUseTool,
    env: { ...o.env, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1' },
  };
  if (canBypassPermissions()) opts.allowDangerouslySkipPermissions = true;
  if (o.resume !== undefined) {
    opts.resume = o.resume;
    if (o.sessionStore !== undefined) opts.sessionStore = o.sessionStore;
  } else if (o.sessionId !== undefined) opts.sessionId = o.sessionId;
  if (o.model !== undefined) opts.model = o.model;
  if (o.effort !== undefined) {
    if (!(CLAUDE_EFFORT_LEVELS as readonly string[]).includes(o.effort))
      throw new Error(`Unsupported Claude effort "${o.effort}"`);
    opts.effort = o.effort as NonNullable<Options['effort']>;
  }
  if (o.permissionMode !== undefined) opts.permissionMode = o.permissionMode;
  // Each prediction is an extra model call after every turn: only when the user asked for them.
  if (o.promptSuggestions === true) opts.promptSuggestions = true;
  if (o.additionalDirectories?.length) opts.additionalDirectories = [...o.additionalDirectories];
  if (o.threadgarden) inThreadgarden(opts, o.cwd, o.threadgarden, o.canUseTool);
  if (o.mayRun) opts.hooks = { UserPromptSubmit: [{ hooks: [promptGate(o.mayRun)] }] };
  return opts;
};

/** Blocks the prompts `mayRun` refuses. Whatever goes wrong, a prompt runs. */
const promptGate =
  (mayRun: NonNullable<StartOptions['mayRun']>): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== 'UserPromptSubmit') return {};
    if (await mayRun(input.prompt, input.source).catch(() => true)) return {};
    return {
      decision: 'block',
      reason: 'This scheduled prompt was ended in Threadgarden.',
      suppressOutput: true,
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true },
    };
  };

/**
 * A chat Threadgarden runs (spec "Claude in Threadgarden"): the preset gets the
 * Threadgarden `append`, and the process its own `threadgarden` SDK server.
 * Its read-only tools never ask: `allowedTools` lets them run in every
 * permission mode, and `canUseTool` allows them too should Claude Code ask
 * anyway (a managed setting that drops allow rules from the command line).
 * The ones that change something (saved commands, follow-ups) ask as any
 * other tool does.
 */
const inThreadgarden = (
  opts: Options,
  cwd: string,
  tg: ThreadgardenContext,
  canUseTool: CanUseTool,
): void => {
  const processTools = !!tg.processes?.agent && !!tg.processGuard;
  const threads = tg.threadGuard && tg.threads?.offered() ? tg.threads : undefined;
  const askThemselves = [
    ...(processTools ? TG_PROCESS_TOOLS : []),
    ...(threads ? TG_THREAD_TOOLS : []),
  ];
  opts.systemPrompt = {
    type: 'preset',
    preset: 'claude_code',
    append: [
      CLAUDE_APPEND,
      ...(processTools ? [PROCESS_INSTRUCTIONS] : []),
      ...(threads && threads.refusal() === undefined ? [THREAD_INSTRUCTIONS] : []),
    ].join(' '),
  };
  opts.mcpServers = {
    [TG_SERVER]: createTgServer({
      cwd,
      openTabs: () => tg.openTabs(),
      processes: tg.processes,
      processGuard: tg.processGuard,
      followUps: tg.followUps,
      ...(threads ? { threads, threadGuard: tg.threadGuard } : {}),
    }),
  };
  // With `CLAUDE_AUTO_BACKGROUND_TASKS=1` a call that takes two minutes moves to the
  // background and the turn ends, which takes the plan away from the owner. This turns
  // that off for MCP calls alone.
  if (threads) opts.env = { ...opts.env, CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' };
  opts.allowedTools = [...TG_READ_TOOLS];
  opts.canUseTool = (toolName, input, options) =>
    // These SDK handlers themselves ask once, where the owner has to be asked. A
    // configured MCP server using the same name must still ask through Claude.
    isTgReadTool(toolName) ||
    (options.mcpServer?.source === 'sdk' &&
      options.mcpServer.name === TG_SERVER &&
      askThemselves.includes(toolName))
      ? Promise.resolve({ behavior: 'allow', updatedInput: input })
      : canUseTool(toolName, input, options);
};

// ── v1.2 C1: chat titles ──

/**
 * SDK options for a one-shot question (chat titles, topics), verified against
 * SDK 0.3.314 `Options`:
 * - `persistSession: false` — no transcript under `<config dir>/projects`
 *   (the `claude` process still keeps Claude Code's own runtime state, like
 *   every session: e.g. its entry in the `claude agents` list while it runs);
 * - `sessionId` — Threadgarden's fresh UUID, so the poller leaves that entry out;
 * - `settingSources: []` — the SDK isolation mode: no settings files, hooks,
 *   plugins or CLAUDE.md;
 * - `tools: []` disables every built-in tool, and `strictMcpConfig` without
 *   `mcpServers` leaves no MCP tool either;
 * - `maxTurns: 1`, thinking off, a plain string system prompt.
 * `claude`, the environment (Threadgarden's API key included) and the folder are
 * the user's sessions' own; settings that could route requests elsewhere
 * skip the query instead (Ruling R33, `chat/title-routing.ts`).
 */
export const buildOneShotOptions = (
  o: OneShotOptions,
  abortController: AbortController,
): Options => ({
  cwd: o.cwd,
  pathToClaudeCodeExecutable: o.claudePath,
  env: o.env,
  ...(o.model === 'default' ? {} : { model: o.model }),
  systemPrompt: o.systemPrompt,
  persistSession: false,
  settingSources: [],
  tools: [],
  strictMcpConfig: true,
  maxTurns: 1,
  thinking: { type: 'disabled' },
  sessionId: o.sessionId,
  abortController,
});

/** Unbounded single-consumer queue the SDK reads user messages from. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiter: ((r: IteratorResult<SDKUserMessage>) => void) | undefined;
  private done = false;

  push(m: SDKUserMessage): void {
    if (this.done) return;
    const w = this.waiter;
    if (w) {
      this.waiter = undefined;
      w({ done: false, value: m });
    } else {
      this.items.push(m);
    }
  }

  end(): void {
    this.done = true;
    this.items.length = 0;
    const w = this.waiter;
    this.waiter = undefined;
    w?.({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const m = this.items.shift();
        if (m !== undefined) return Promise.resolve({ done: false, value: m });
        if (this.done) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => (this.waiter = resolve));
      },
      return: () => {
        this.end();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}

type Query = ReturnType<typeof query>;

/**
 * v1.3 B: the SDK's experimental `/usage` control request (verified against
 * SDK 0.3.314 `Query`). Its name will change when it is stabilised, so it is
 * looked up at run time: a session whose SDK lacks it offers no reading.
 */
export const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';

/** The usage reading of `q`, when its SDK has one; `skipBehaviors` skips the transcript scan. */
export const usageReader = (q: object): (() => Promise<unknown>) | undefined => {
  const read: unknown = (q as Record<string, unknown>)[USAGE_METHOD];
  if (typeof read !== 'function') return undefined;
  return () => Promise.resolve(read.call(q, { skipBehaviors: true }) as unknown);
};

/**
 * The effort Claude Code will send with the next message, from `get_settings`'s
 * `applied.effort`. `Query.getSettings` exists at run time in SDK 0.3.314 but
 * is not in its `Query` type, so it is looked up by name: recheck on every SDK
 * update (a session whose SDK lacks it reports no effort, as before).
 */
export const effortReader = (q: object): (() => Promise<EffortReading>) | undefined => {
  const read: unknown = (q as Record<string, unknown>).getSettings;
  if (typeof read !== 'function') return undefined;
  return async () => {
    const response: unknown = await read.call(q);
    if (!response || typeof response !== 'object') return undefined;
    const applied = (response as Record<string, unknown>).applied;
    if (!applied || typeof applied !== 'object') return undefined;
    const effort = (applied as Record<string, unknown>).effort;
    if (effort === null) return null;
    // A numeric thinking budget names no level; reporting it keeps an old level from lingering.
    if (typeof effort === 'number' && Number.isFinite(effort)) return effort;
    return typeof effort === 'string' && effort ? effort : undefined;
  };
};

/**
 * `Query` methods SDK 0.3.314 has but does not declare: `interrupt` takes
 * `cancelQueued`, and `cancelAsyncMessage` sends `cancel_async_message`
 * (both verified with Claude Code 2.1.319, docs/architecture.md).
 */
type QueueControls = {
  interrupt(o: { cancelQueued: boolean }): Promise<unknown>;
  cancelAsyncMessage(uuid: string): Promise<boolean>;
};

/**
 * `Query` methods SDK 0.3.314 has but does not declare: `mcpAuthenticate`,
 * `mcpSubmitOAuthCallbackUrl` and `mcpClearAuth` send `mcp_authenticate`,
 * `mcp_oauth_callback_url` and `mcp_clear_auth`, handled by Claude Code 2.1.318
 * in SDK mode; recheck on every SDK update (docs/superpowers/specs/2026-11-22-mcp-servers-spike-results.md).
 */
type McpUndeclared = {
  mcpAuthenticate(name: string, redirectUri?: string): Promise<unknown>;
  mcpSubmitOAuthCallbackUrl(name: string, callbackUrl: string): Promise<unknown>;
  mcpClearAuth(name: string): Promise<unknown>;
};

/**
 * More `Query` methods SDK 0.3.314 has but does not declare:
 * `claudeAuthenticate(loginWithClaudeAi)` (answers `{ manualUrl, automaticUrl }`),
 * `claudeOAuthCallback(authorizationCode, state)` and
 * `claudeOAuthWaitForCompletion()`, handled by Claude Code 2.1.330 as observed in
 * the spike; recheck on every SDK update (docs/superpowers/specs/2026-11-27-claude-sign-in-spike-results.md).
 */
type LoginUndeclared = {
  claudeAuthenticate(loginWithClaudeAi: boolean): Promise<unknown>;
  claudeOAuthCallback(authorizationCode: string, state: string): Promise<unknown>;
  claudeOAuthWaitForCompletion(): Promise<unknown>;
};

/**
 * The `Query` keeps its process in fields SDK 0.3.314 has but does not declare;
 * recheck on every SDK update (`test/sdk/process-exit.test.ts` fails when they
 * are gone). Spawning it ourselves (`spawnClaudeCodeProcess`) would be declared,
 * but would change how every chat starts and what a failed start says.
 */
type ProcessUndeclared = { transport?: { process?: SpawnedProcess } };
/** Longer than the SDK takes to kill a process it closes (2 s, then 5 s more). */
const SDK_KILL_MS = 8_000;

class RealSession implements AgentSession {
  private closed = false;
  readonly usage: (() => Promise<unknown>) | undefined;
  readonly getEffort: (() => Promise<EffortReading>) | undefined;
  readonly mcp: McpControls;
  readonly login: LoginControls;
  private readonly queue: QueueControls;
  private readonly process: SpawnedProcess | undefined;

  constructor(
    private readonly q: Query,
    private readonly input: InputQueue,
  ) {
    this.usage = usageReader(q);
    this.getEffort = effortReader(q);
    this.queue = q as unknown as QueueControls;
    this.process = (q as unknown as ProcessUndeclared).transport?.process;
    const undeclared = q as unknown as McpUndeclared;
    this.mcp = {
      status: () => q.mcpServerStatus(),
      reconnect: (name) => q.reconnectMcpServer(name),
      toggle: (name, enabled) => q.toggleMcpServer(name, enabled),
      authenticate: (name, redirectUri) => undeclared.mcpAuthenticate(name, redirectUri),
      submitCallback: (name, url) => undeclared.mcpSubmitOAuthCallbackUrl(name, url),
      clearAuth: (name) => undeclared.mcpClearAuth(name),
    };
    const loginApi = q as unknown as LoginUndeclared;
    this.login = {
      start: () => loginApi.claudeAuthenticate(true),
      submit: (code, state) => loginApi.claudeOAuthCallback(code, state),
      wait: () => loginApi.claudeOAuthWaitForCompletion(),
    };
  }

  get messages(): AsyncIterable<SDKMessage> {
    return this.q;
  }

  send(m: SDKUserMessage): void {
    this.input.push(m);
  }

  async interrupt(): Promise<void> {
    await this.queue.interrupt({ cancelQueued: true });
  }

  async cancelQueued(uuid: string): Promise<boolean> {
    return (await this.queue.cancelAsyncMessage(uuid)) === true;
  }

  setModel(m?: string): Promise<void> {
    return this.q.setModel(m);
  }

  setPermissionMode(m: PermissionMode): Promise<void> {
    return this.q.setPermissionMode(m);
  }

  stopTask(taskId: string): Promise<void> {
    return this.q.stopTask(taskId);
  }

  supportedCommands(): Promise<SlashCommand[]> {
    return this.q.supportedCommands();
  }

  supportedModels(): Promise<ModelInfo[]> {
    return this.q.supportedModels();
  }

  accountInfo(): Promise<AccountInfo> {
    return this.q.accountInfo();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.end();
    this.q.close();
  }

  exited(): Promise<void> {
    const p = this.process;
    return new Promise((resolve) => {
      if (!p) setTimeout(resolve, SDK_KILL_MS).unref();
      else if (p.exitCode !== null || p.signalCode != null) resolve();
      else {
        p.once('exit', () => resolve());
        // One that never started has no exit.
        p.once('error', () => {
          if (p.exitCode !== null) resolve();
        });
      }
    });
  }
}

/**
 * Copies only the keys that are set. Local history is read without `dir`
 * (Threadgarden reads all projects); a store read keeps its `dir`.
 */
const paging = (o: PageOptions & HistoryOptions = {}): PageOptions & HistoryOptions => ({
  ...(o.limit === undefined ? {} : { limit: o.limit }),
  ...(o.offset === undefined ? {} : { offset: o.offset }),
  ...from(o),
});

const from = (o: HistoryOptions = {}): HistoryOptions =>
  o.sessionStore === undefined
    ? {}
    : { sessionStore: o.sessionStore, ...(o.dir === undefined ? {} : { dir: o.dir }) };

export class RealAdapter implements AgentAdapter {
  private readonly budget: ReadBudget;
  /** Reads under way, by chat, page and transcript state (`getSessionMessages`). */
  private readonly reading = new Map<string, Promise<SessionMessage[]>>();
  private readonly readingEarlier = new Map<string, Promise<EarlierPart | undefined>>();

  constructor(
    private readonly sdk: SdkApi = realSdk,
    private readonly limits: {
      largeBytes?: number;
      budgetBytes?: number;
      blockChars?: number;
      earlierBlockChars?: number;
      earlierBlocks?: number;
    } = {},
  ) {
    this.budget = new ReadBudget(limits.budgetBytes);
  }

  start(o: StartOptions): AgentSession {
    const input = new InputQueue();
    const q = this.sdk.query({ prompt: input, options: buildQueryOptions(o) });
    return new RealSession(q, input);
  }

  listSessions(o?: PageOptions & HistoryOptions): Promise<SDKSessionInfo[]> {
    return this.sdk.listSessions(paging(o));
  }

  getSessionInfo(id: string, o?: HistoryOptions): Promise<SDKSessionInfo | undefined> {
    const where = from(o);
    return where.sessionStore === undefined
      ? this.sdk.getSessionInfo(id)
      : this.sdk.getSessionInfo(id, where);
  }

  /**
   * The SDK reads and parses a whole transcript at once, which takes several
   * times its size in memory, and a long-running chat's can pass 1 GB. So:
   * - callers that ask for the same state of a chat share one read;
   * - reads together stay within a budget, a large one runs alone;
   * - of a large transcript only the recent part is kept (`readRecent`), and
   *   the answer is marked (`isPartial`).
   */
  async getSessionMessages(
    id: string,
    o?: PageOptions & HistoryOptions,
  ): Promise<SessionMessage[]> {
    const options = paging(o);
    // A chat in Threadgarden's own store has no file to ask the size of: it runs alone.
    if (options.sessionStore)
      return this.budget.run(Infinity, () => this.sdk.getSessionMessages(id, options));
    const info = await this.sdk.getSessionInfo(id);
    const size = info?.fileSize;
    const read = (): Promise<SessionMessage[]> =>
      this.budget.run(size ?? Infinity, () =>
        size !== undefined && size >= (this.limits.largeBytes ?? LARGE_TRANSCRIPT_BYTES)
          ? this.recentMessages(id, options)
          : this.sdk.getSessionMessages(id, options),
      );
    if (!info || size === undefined) return read();
    // The state is in the key: a caller that saw a newer one must not get an older read.
    const key = [id, info.lastModified, size, options.offset, options.limit].join(':');
    const running = this.reading.get(key);
    if (running) return running;
    const started = read().finally(() => this.reading.delete(key));
    this.reading.set(key, started);
    return started;
  }

  private async recentMessages(id: string, options: PageOptions): Promise<SessionMessage[]> {
    const { store, dropped } = await readRecent(
      (into) => this.sdk.importSessionToStore(id, into, { includeSubagents: false }),
      this.limits.blockChars,
    );
    const kept = await this.sdk.getSessionMessages(id, { ...options, sessionStore: store });
    // Compacted since: nothing of what was let go belongs to this part.
    if (!dropped || followsCompaction(kept)) return kept;
    const messages = fromPrompt(kept);
    markPartial(messages);
    return messages;
  }

  /**
   * The part of a chat before the message `before` (`readEarlier`), also from
   * before a compaction. Callers asking for the same part share one read, and it
   * runs alone.
   */
  async getEarlierMessages(
    id: string,
    before: string,
    o?: HistoryOptions,
  ): Promise<EarlierPart | undefined> {
    const { sessionStore, dir } = from(o);
    const key = [id, 'before', before].join(':');
    const running = this.readingEarlier.get(key);
    if (running) return running;
    const stream = async (into: SessionStore): Promise<void> => {
      if (!sessionStore)
        return this.sdk.importSessionToStore(id, into, { includeSubagents: false });
      const at = { projectKey: dir ?? '', sessionId: id };
      await into.append(at, (await sessionStore.load(at)) ?? []);
    };
    const started = this.budget
      .run(Infinity, () =>
        readEarlier(
          stream,
          (store) => this.sdk.getSessionMessages(id, { sessionStore: store }),
          before,
          { blockChars: this.limits.earlierBlockChars, blocks: this.limits.earlierBlocks },
        ),
      )
      .finally(() => this.readingEarlier.delete(key));
    this.readingEarlier.set(key, started);
    return started;
  }

  getSubagentMessages(
    id: string,
    agentId: string,
    o?: PageOptions & HistoryOptions,
  ): Promise<SessionMessage[]> {
    // Its size is not known, and a long-running agent's can be large: one at a time.
    return this.budget.run(
      Infinity,
      () => this.sdk.getSubagentMessages?.(id, agentId, paging(o)) ?? Promise.resolve([]),
    );
  }

  listSubagents(id: string, o?: HistoryOptions): Promise<string[]> {
    return this.sdk.listSubagents?.(id, from(o)) ?? Promise.resolve([]);
  }

  forkSession(id: string, o: { upToMessageId?: string }): Promise<{ sessionId: string }> {
    return this.sdk.forkSession(
      id,
      o.upToMessageId === undefined ? {} : { upToMessageId: o.upToMessageId },
    );
  }

  /**
   * With `dir` the SDK looks only in that folder's project; a session it does
   * not find there (a chat whose recorded folder is not its project's) is
   * looked for in every project.
   */
  async importSession(id: string, store: SessionStore, o: ImportOptions): Promise<void> {
    const everywhere = { includeSubagents: o.includeSubagents };
    if (o.dir === undefined) return this.sdk.importSessionToStore(id, store, everywhere);
    try {
      await this.sdk.importSessionToStore(id, store, { ...everywhere, dir: o.dir });
    } catch (err) {
      if (!(err instanceof Error) || !/not found/i.test(err.message)) throw err;
      await this.sdk.importSessionToStore(id, store, everywhere);
    }
  }

  /**
   * v1.2 C1: one string-prompt query (`buildOneShotOptions`); resolves with
   * the success result's text. Rejects on an error result, an assistant
   * message that carried an API error (Claude Code reports those as a
   * synthetic reply, whose text must never become a title), a stream without
   * a result or an abort. The process is closed either way.
   */
  async oneShot(o: OneShotOptions): Promise<string> {
    if (o.signal.aborted) throw new Error('one-shot query aborted');
    const abort = new AbortController();
    const q = this.sdk.query({ prompt: o.prompt, options: buildOneShotOptions(o, abort) });
    const onAbort = (): void => abort.abort();
    o.signal.addEventListener('abort', onAbort, { once: true });
    let apiError: string | undefined;
    try {
      for await (const m of q) {
        if (m.type === 'assistant' && m.error !== undefined) apiError ??= m.error;
        if (m.type !== 'result') continue;
        if (apiError !== undefined) throw new OneShotError(apiError);
        if (m.subtype === 'success' && !m.is_error) return m.result;
        throw new Error(`one-shot query failed: ${m.subtype}`);
      }
      throw new Error('one-shot query ended with no result');
    } finally {
      o.signal.removeEventListener('abort', onAbort);
      q.close();
    }
  }
}
