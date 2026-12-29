/**
 * In-memory `AgentAdapter` for tests and the mock service. Sessions are driven
 * by the test: `emit()` pushes SDK messages, `requestPermission()` calls the
 * `canUseTool` callback the code under test passed to `start()`, `end()` stops
 * the stream (optionally with an error, like a crashed `claude` process).
 * `stopTask()` only records the call (or rejects with `stopTaskError`); a test
 * emits the resulting `task_notification` itself. `oneShot()` records the
 * request and answers with `oneShotReply` (v1.2 C1). History reads given a
 * `sessionStore` read it instead of `sessions`, roughly as the SDK does: the
 * entries' user and assistant lines are the messages, the last `timestamp`
 * is `lastModified`. `importSession` copies a local session (its messages as
 * entries, then its `subagents`) into the store it is given.
 */
import { randomUUID } from 'node:crypto';
import type {
  AccountInfo,
  AgentAdapter,
  AgentSession,
  CanUseTool,
  EffortReading,
  HistoryOptions,
  HistoryRevision,
  ImportOptions,
  LoginControls,
  McpControls,
  McpServerStatus,
  ModelInfo,
  OneShotOptions,
  PageOptions,
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKSessionInfo,
  SDKUserMessage,
  SessionMessage,
  SessionStore,
  SessionStoreEntry,
  SlashCommand,
  StartOptions,
} from '../sdk/adapter.js';
import { markPartial, type EarlierPart } from '../sdk/history-reads.js';

type PermissionOptions = Parameters<CanUseTool>[2];

const page = <T>(list: T[], o: PageOptions = {}): T[] => {
  const offset = o.offset ?? 0;
  return list.slice(offset, o.limit === undefined ? undefined : offset + o.limit);
};

type StoreEntry = { type: string; uuid?: string; [k: string]: unknown };

const storeEntries = async (
  store: SessionStore,
  sessionId: string,
  dir: string | undefined,
): Promise<StoreEntry[]> => (await store.load({ projectKey: dir ?? '', sessionId })) ?? [];

const storeMessages = (sessionId: string, entries: StoreEntry[]): SessionMessage[] =>
  entries
    .filter((e) => e.type === 'user' || e.type === 'assistant')
    .map(
      (e) =>
        ({
          type: e.type,
          uuid: e.uuid ?? '',
          session_id: sessionId,
          message: e.message,
          parent_tool_use_id: null,
        }) as SessionMessage,
    );

/** The SDK's session info of a store-backed transcript; undefined when it has no entries. */
const storeInfo = (
  sessionId: string,
  entries: StoreEntry[],
  dir: string | undefined,
): SDKSessionInfo | undefined => {
  if (entries.length === 0) return undefined;
  const stamp = Date.parse(String(entries.at(-1)?.timestamp));
  const cwd = typeof entries[0]?.cwd === 'string' ? entries[0].cwd : dir;
  const first = storeMessages(sessionId, entries).find((m) => m.type === 'user');
  const content = (first?.message as { content?: unknown } | undefined)?.content;
  return {
    sessionId,
    summary: typeof content === 'string' ? content : sessionId,
    lastModified: Number.isNaN(stamp) ? Date.now() : stamp,
    fileSize: JSON.stringify(entries).length,
    ...(cwd === undefined ? {} : { cwd }),
  };
};

export class FakeSession implements AgentSession {
  readonly sent: SDKUserMessage[] = [];
  interrupted = 0;
  readonly stoppedTasks: string[] = [];
  /** When set, `stopTask` rejects with it (after recording the call). */
  stopTaskError: Error | undefined;
  closed = false;
  model: string | undefined;
  permissionMode: PermissionMode | undefined;
  commands: SlashCommand[] = [];
  models: ModelInfo[] = [];
  account: AccountInfo = {};
  /** v1.3 B: the experimental usage reading; absent unless a test (or the mock) sets one. */
  usage?: () => Promise<unknown>;
  /** `get_settings` applied effort; absent unless a test sets one. */
  getEffort?: () => Promise<EffortReading>;
  historyInfo?: () => HistoryRevision | undefined;
  /** Protocol 12: what `mcp.status()` answers. */
  mcpServers: McpServerStatus[] = [];
  /** Every MCP control call, in order (`status` has no name: ''). */
  readonly mcpCalls: { op: string; name: string; arg?: unknown }[] = [];
  /** What `mcp.authenticate` / `submitCallback` / `clearAuth` resolve with. */
  authResult: unknown = {};
  /** When set, every MCP control call rejects with it (after recording). */
  mcpError: Error | undefined;
  readonly mcp: McpControls = {
    status: async () => {
      this.recordMcp('status', '');
      return this.mcpServers;
    },
    reconnect: async (name) => this.recordMcp('reconnect', name),
    toggle: async (name, enabled) => this.recordMcp('toggle', name, enabled),
    authenticate: async (name, redirectUri) => {
      this.recordMcp('authenticate', name, redirectUri);
      return this.authResult;
    },
    submitCallback: async (name, url) => {
      this.recordMcp('submitCallback', name, url);
      return this.authResult;
    },
    clearAuth: async (name) => {
      this.recordMcp('clearAuth', name);
      return this.authResult;
    },
  };

  /** Protocol 14: every login control call, in order. */
  readonly loginCalls: { op: string; arg?: unknown }[] = [];
  /** What `login.start()` resolves with. */
  loginStart: unknown = {};
  /** What `login.wait()` resolves with. */
  loginWaitResult: unknown = {};
  /** When set, every login control call rejects with it (after recording). */
  loginError: Error | undefined;
  /** When set, a successful `login.wait()` makes `accountInfo()` answer this. */
  accountAfterLogin: AccountInfo | undefined;
  private loggedIn = false;
  readonly login: LoginControls = {
    start: async () => {
      this.recordLogin('start');
      return this.loginStart;
    },
    submit: async (code, state) => {
      this.recordLogin('submit', { code, state });
      return {};
    },
    wait: async () => {
      this.recordLogin('wait');
      this.loggedIn = true;
      return this.loginWaitResult;
    },
  };

  private recordLogin(op: string, arg?: unknown): void {
    this.loginCalls.push(arg === undefined ? { op } : { op, arg });
    if (this.loginError) throw this.loginError;
  }

  private recordMcp(op: string, name: string, arg?: unknown): void {
    this.mcpCalls.push(arg === undefined ? { op, name } : { op, name, arg });
    if (this.mcpError) throw this.mcpError;
  }

  private readonly queue: SDKMessage[] = [];
  private waiter: (() => void) | undefined;
  private ended = false;
  private error: Error | undefined;

  readonly messages: AsyncIterable<SDKMessage>;

  constructor(readonly options: StartOptions) {
    this.model = options.model;
    this.permissionMode = options.permissionMode;
    const iterator: AsyncIterator<SDKMessage> = { next: () => this.next() };
    this.messages = { [Symbol.asyncIterator]: () => iterator };
  }

  emit(m: SDKMessage): void {
    if (this.ended) throw new Error('FakeSession.emit after end');
    this.queue.push(m);
    this.wake();
  }

  /** Ends the message stream; with an error the iterator throws it after draining. */
  end(error?: Error): void {
    this.ended = true;
    this.error = error;
    this.wake();
  }

  /**
   * Simulates the SDK asking for permission. Resolves with whatever the code
   * under test's `canUseTool` returns (the SDK type allows `null`).
   */
  requestPermission(
    toolName: string,
    input: Record<string, unknown>,
    opts: Partial<PermissionOptions> = {},
  ): Promise<PermissionResult | null> {
    return this.options.canUseTool(toolName, input, {
      signal: new AbortController().signal,
      toolUseID: randomUUID(),
      requestId: randomUUID(),
      ...opts,
    });
  }

  send(m: SDKUserMessage): void {
    this.sent.push(m);
  }

  async interrupt(): Promise<void> {
    this.interrupted++;
  }

  /** Uuids `cancelQueued` was asked to take back, in order. */
  readonly withdrawn: string[] = [];
  /** What `cancelQueued` answers: true, the message was still queued. */
  withdrawAnswer = true;

  async cancelQueued(uuid: string): Promise<boolean> {
    this.withdrawn.push(uuid);
    return this.withdrawAnswer;
  }

  async setModel(m?: string): Promise<void> {
    this.model = m;
  }

  async setPermissionMode(m: PermissionMode): Promise<void> {
    this.permissionMode = m;
  }

  async stopTask(taskId: string): Promise<void> {
    this.stoppedTasks.push(taskId);
    if (this.stopTaskError) throw this.stopTaskError;
  }

  async supportedCommands(): Promise<SlashCommand[]> {
    return this.commands;
  }

  async supportedModels(): Promise<ModelInfo[]> {
    return this.models;
  }

  async accountInfo(): Promise<AccountInfo> {
    return this.loggedIn && this.accountAfterLogin ? this.accountAfterLogin : this.account;
  }

  close(): void {
    this.closed = true;
    this.end();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  private async next(): Promise<IteratorResult<SDKMessage>> {
    for (;;) {
      const m = this.queue.shift();
      if (m !== undefined) return { done: false, value: m };
      if (this.ended) {
        const err = this.error;
        this.error = undefined;
        if (err) throw err;
        return { done: true, value: undefined };
      }
      await new Promise<void>((resolve) => (this.waiter = resolve));
    }
  }
}

export class FakeAdapter implements AgentAdapter {
  readonly sessions = new Map<string, { info: SDKSessionInfo; messages: SessionMessage[] }>();
  readonly started: FakeSession[] = [];
  readonly forks: { sessionId: string; upToMessageId?: string; newSessionId: string }[] = [];
  /**
   * Subagent transcripts of local sessions, by session id (`importSession`
   * copies them, `listSubagents` and `getSubagentMessages` read them).
   */
  readonly subagents = new Map<string, { subpath: string; entries: SessionStoreEntry[] }[]>();
  /**
   * What a local session has before the messages above, in parts, oldest first
   * (a compaction, a very long chat): `getEarlierMessages` answers with one at a time.
   */
  readonly earlier = new Map<string, SessionMessage[][]>();
  /** Every `importSession` call, in order. */
  readonly imports: { sessionId: string; options: ImportOptions }[] = [];
  /** v1.2 C1: every `oneShot` request, in order. */
  readonly oneShots: OneShotOptions[] = [];
  /** Answers `oneShot`; by default it fails, as if no model were reachable. */
  oneShotReply: (o: OneShotOptions) => Promise<string> = async () => {
    throw new Error('FakeAdapter: no one-shot reply scripted');
  };

  start(o: StartOptions): FakeSession {
    const s = new FakeSession(o);
    this.started.push(s);
    return s;
  }

  lastSession(): FakeSession {
    const s = this.started.at(-1);
    if (!s) throw new Error('FakeAdapter: no session started');
    return s;
  }

  async listSessions(o?: PageOptions & HistoryOptions): Promise<SDKSessionInfo[]> {
    const store = o?.sessionStore;
    if (store) {
      const listed = (await store.listSessions?.(o.dir ?? '')) ?? [];
      const infos: SDKSessionInfo[] = [];
      for (const l of [...listed].sort((a, b) => b.mtime - a.mtime)) {
        const info = storeInfo(l.sessionId, await storeEntries(store, l.sessionId, o.dir), o.dir);
        if (info) infos.push({ ...info, lastModified: l.mtime });
      }
      return page(infos, o);
    }
    const all = [...this.sessions.values()]
      .map((s) => s.info)
      .sort((a, b) => b.lastModified - a.lastModified);
    return page(all, o);
  }

  async getSessionInfo(id: string, o?: HistoryOptions): Promise<SDKSessionInfo | undefined> {
    if (o?.sessionStore) return storeInfo(id, await storeEntries(o.sessionStore, id, o.dir), o.dir);
    return this.sessions.get(id)?.info;
  }

  /** The newest turn id per chat, as `historyRevision` reports it; unset: none. */
  readonly newestTurns = new Map<string, string>();

  /** A fingerprint from the session's info (Codex's `HistoryRevision`). */
  async historyRevision(id: string): Promise<HistoryRevision | undefined> {
    const info = this.sessions.get(id)?.info;
    if (!info) return undefined;
    const lastTurnId = this.newestTurns.get(id);
    return {
      lastModified: info.lastModified,
      fileSize: info.fileSize ?? 0,
      ...(lastTurnId === undefined ? {} : { lastTurnId }),
    };
  }

  async getSessionMessages(
    id: string,
    o?: PageOptions & HistoryOptions,
  ): Promise<SessionMessage[]> {
    if (o?.sessionStore) {
      return page(storeMessages(id, await storeEntries(o.sessionStore, id, o.dir)), o);
    }
    const messages = page(this.sessions.get(id)?.messages ?? [], o);
    if (this.earlier.has(id)) markPartial(messages);
    return messages;
  }

  async getEarlierMessages(id: string, before: string): Promise<EarlierPart | undefined> {
    const parts = [...(this.earlier.get(id) ?? []), this.sessions.get(id)?.messages ?? []];
    const at = parts.findIndex((p) => p.some((m) => m.uuid === before));
    if (at < 0) return undefined;
    const cut = parts[at]!.findIndex((m) => m.uuid === before);
    const from = cut > 0 ? at : at - 1;
    return {
      messages: cut > 0 ? parts[at]!.slice(0, cut) : (parts[from] ?? []),
      more: from > 0,
      leftBytes: Math.round(
        (Math.max(from, 0) / parts.length) * (this.sessions.get(id)?.info.fileSize ?? 0),
      ),
    };
  }

  async listSubagents(id: string, o?: HistoryOptions): Promise<string[]> {
    const paths = o?.sessionStore
      ? ((await o.sessionStore.listSubkeys?.({ projectKey: o.dir ?? '', sessionId: id })) ?? [])
      : (this.subagents.get(id) ?? []).map((a) => a.subpath);
    return paths.flatMap((p) => /(?:^|\/)agent-([^/]+)$/.exec(p)?.[1] ?? []);
  }

  async getSubagentMessages(
    id: string,
    agentId: string,
    o?: PageOptions & HistoryOptions,
  ): Promise<SessionMessage[]> {
    const named = (p: string): boolean => p.endsWith(`/agent-${agentId}`);
    let entries: SessionStoreEntry[] | null | undefined;
    if (o?.sessionStore) {
      const key = { projectKey: o.dir ?? '', sessionId: id };
      const subpath = (await o.sessionStore.listSubkeys?.(key))?.find(named);
      entries = subpath ? await o.sessionStore.load({ ...key, subpath }) : null;
    } else entries = this.subagents.get(id)?.find((a) => named(a.subpath))?.entries;
    const messages = (entries ?? []).filter((e) => e.type === 'user' || e.type === 'assistant');
    return page(messages as unknown as SessionMessage[], o);
  }

  async forkSession(id: string, o: { upToMessageId?: string }): Promise<{ sessionId: string }> {
    const src = this.sessions.get(id);
    if (!src) throw new Error(`FakeAdapter: unknown session ${id}`);
    const cut = o.upToMessageId
      ? src.messages.findIndex((m) => m.uuid === o.upToMessageId)
      : src.messages.length - 1;
    if (cut < 0) throw new Error(`FakeAdapter: unknown message ${o.upToMessageId}`);
    const newSessionId = randomUUID();
    this.sessions.set(newSessionId, {
      info: { ...src.info, sessionId: newSessionId, lastModified: Date.now() },
      messages: src.messages.slice(0, cut + 1).map((m) => ({ ...m, session_id: newSessionId })),
    });
    this.forks.push({ sessionId: id, upToMessageId: o.upToMessageId, newSessionId });
    return { sessionId: newSessionId };
  }

  async importSession(id: string, store: SessionStore, o: ImportOptions): Promise<void> {
    this.imports.push({ sessionId: id, options: o });
    const local = this.sessions.get(id);
    if (!local) throw new Error(`FakeAdapter: unknown session ${id}`);
    const { cwd, lastModified } = local.info;
    const key = { projectKey: o.dir ?? cwd ?? '', sessionId: id };
    const timestamp = new Date(lastModified).toISOString();
    await store.append(
      key,
      local.messages.map((m) => ({
        type: m.type,
        uuid: m.uuid,
        sessionId: id,
        timestamp: (m as { timestamp?: string }).timestamp ?? timestamp,
        ...(cwd === undefined ? {} : { cwd }),
        message: m.message,
      })),
    );
    if (!o.includeSubagents) return;
    for (const sub of this.subagents.get(id) ?? []) {
      await store.append({ ...key, subpath: sub.subpath }, sub.entries);
    }
  }

  oneShot(o: OneShotOptions): Promise<string> {
    this.oneShots.push(o);
    return this.oneShotReply(o);
  }
}
