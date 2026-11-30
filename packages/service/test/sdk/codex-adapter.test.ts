import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settingsDefaults, type ChatItem } from '@threadgarden/protocol';
import { LiveSession, type LiveSessionDeps } from '../../src/chat/live-session.js';
import { SessionHost } from '../../src/chat/session-host.js';
import { Normalizer } from '../../src/chat/normalize.js';
import { CodexAdapter, codexPermissions } from '../../src/sdk/codex-adapter.js';
import type { CodexConnection, ConnectCodex } from '../../src/sdk/codex-client.js';
import { fastCodexChoice } from '../../src/sdk/codex-one-shot.js';
import { MultiAdapter } from '../../src/sdk/multi-adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { MemoryRegistry } from '../chat/live-helpers.js';

type Rec = Record<string, unknown>;
let dir: string;
let sessions: LiveSession[];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tg-codex-'));
  sessions = [];
});
afterEach(async () => {
  for (const session of sessions) {
    session.end();
    await session.whenEnded();
  }
  rmSync(dir, { recursive: true, force: true });
});

const harness = (responses: Record<string, Rec | ((params: Rec) => Rec)> = {}) => {
  const connections: {
    client: CodexConnection;
    env: NodeJS.ProcessEnv;
    event(method: string, params?: Rec, id?: number): void;
    exit(error: Error): void;
    calls: { method: string; params: Rec }[];
    replies: { id: number | string; result: unknown }[];
  }[] = [];
  let turns = 0;
  const connect: ConnectCodex = (_env, onMessage, onExit) => {
    const calls: { method: string; params: Rec }[] = [];
    const replies: { id: number | string; result: unknown }[] = [];
    const client: CodexConnection = {
      request: vi.fn(async (method, params): Promise<Rec> => {
        calls.push({ method, params });
        const response = responses[method];
        if (typeof response === 'function') return response(params as Rec);
        if (response) return response;
        if (method === 'thread/start' || method === 'thread/resume')
          return {
            thread: { id: 'thread-123' },
            model: 'test-model',
            sandbox: { type: 'readOnly' },
          };
        if (method === 'turn/start') return { turn: { id: `turn-${++turns}` } };
        if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'pro' } };
        if (method === 'model/list')
          return {
            data: [
              {
                model: 'test-model',
                displayName: 'Test model',
                supportedReasoningEfforts: [
                  { reasoningEffort: 'low' },
                  { reasoningEffort: 'high' },
                ],
              },
            ],
            nextCursor: null,
          };
        return {};
      }),
      notify: vi.fn(),
      reply: (id, result) => {
        replies.push({ id, result });
      },
      reject: vi.fn(),
      close: vi.fn(),
    };
    connections.push({
      client,
      env: _env,
      calls,
      replies,
      event: (method, params = {}, id) =>
        onMessage({ method, params, ...(id === undefined ? {} : { id }) }),
      exit: onExit,
    });
    return client;
  };
  const claude = new FakeAdapter();
  const codex = new CodexAdapter(dir, connect);
  const adapter = new MultiAdapter(claude, codex);
  const create = (
    permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'auto' = 'default',
    deps: Partial<LiveSessionDeps> = {},
  ) => {
    const session = LiveSession.create(
      dir,
      { text: 'hello' },
      {
        adapter,
        registry: new MemoryRegistry(),
        claudePath: '',
        env: {},
        now: Date.now,
        emit: () => {},
        model: 'codex:test-model',
        permissionMode,
        onError: () => {},
        ...deps,
      },
    );
    sessions.push(session);
    return session;
  };
  const running = async () => {
    await vi.waitFor(() =>
      expect(connections.at(-1)?.calls.some((c) => c.method === 'turn/start')).toBe(true),
    );
    return connections.at(-1)!;
  };
  return { adapter, claude, codex, create, running, connections, connect };
};

describe('Codex provider', () => {
  it('reports the runtime default effort without turning it into an explicit override', async () => {
    const h = harness({
      'thread/start': { thread: { id: 'thread-1' }, model: 'test-model', reasoningEffort: 'high' },
    });
    const session = h.create();
    const c = await h.running();
    expect(session.header.effort).toBe('high');
    expect(c.calls.find((call) => call.method === 'turn/start')?.params).not.toHaveProperty(
      'effort',
    );
    expect(h.codex.store.read(session.sessionId)?.effort).toBeUndefined();
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await session.setModel('codex:another-model');
    // The catalog names no default for it: Codex uses one all the same.
    await vi.waitFor(() =>
      expect(session.header).toMatchObject({ effort: '', effortState: 'default' }),
    );
  });
  it('runs and shows the effort Codex reports, then the new model default after a switch', async () => {
    const h = harness({
      // Codex's config sets `high`; the catalog's default for the model is `low`.
      'thread/start': { thread: { id: 'thread-1' }, model: 'test-model', reasoningEffort: 'high' },
      'model/list': {
        data: [
          {
            model: 'test-model',
            displayName: 'Test model',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
            defaultReasoningEffort: 'low',
          },
          {
            model: 'other-model',
            displayName: 'Other model',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
            defaultReasoningEffort: 'medium',
          },
        ],
        nextCursor: null,
      },
    });
    const session = h.create();
    const c = await h.running();
    const turns = () => c.calls.filter((call) => call.method === 'turn/start');
    // The header and the turn agree on Codex's report, not the catalog default.
    expect(session.header.effort).toBe('high');
    expect(turns()[0]?.params).toMatchObject({
      collaborationMode: { settings: { reasoning_effort: 'high' } },
    });
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await session.setModel('codex:other-model');
    await vi.waitFor(() =>
      expect(session.header).toMatchObject({ effort: 'medium', effortState: '' }),
    );
    expect(h.codex.store.read(session.sessionId)?.effort).toBeUndefined();
    // After the switch `null`, which Codex runs at the new model's default (the header's).
    session.send({ text: 'again' });
    await vi.waitFor(() => expect(turns()).toHaveLength(2));
    expect(turns()[1]?.params).toMatchObject({
      model: 'other-model',
      collaborationMode: { settings: { model: 'other-model', reasoning_effort: null } },
    });
  });

  /** The Codex home the history reads when the environment names none. */
  const currentHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

  // Codex's turn ids are UUIDv7: they sort by creation time as text.
  const EARLIER = '019a0000-0000-7000-8000-000000000001';
  const OWN = '019a0000-0000-7000-8000-000000000002';
  const TERMINAL = '019a0000-0000-7000-8000-000000000003';
  /** A turn made elsewhere after the clock stepped back: appended last, yet an earlier id. */
  const STEPPED_BACK = '019a0000-0000-7000-8000-000000000000';

  /**
   * A Codex chat in a SessionHost over the real Codex history, idle after its
   * first turn (`OWN`). `check` asks a minute later each time, past any reuse of a
   * matched read, so every check reads.
   */
  const idleCodexChat = async (h: ReturnType<typeof harness>, home = currentHome()) => {
    let offset = 0;
    const now = () => Date.now() + offset;
    const host = new SessionHost({
      adapter: h.adapter,
      registry: new MemoryRegistry(),
      claudePath: () => '',
      env: () => ({ CODEX_HOME: home }),
      emit: () => {},
      now,
      isPinned: () => false,
      getSettings: () => ({ ...settingsDefaults }),
      onError: () => {},
    });
    const session = host.create(dir, { text: 'hello' }, { model: 'codex:test-model' });
    sessions.push(session);
    const c = await h.running();
    c.event('turn/completed', { turn: { id: OWN, status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const reclaim = () => host.reclaimIdle(now() + 16 * 60_000);
    const check = () => {
      offset += 60_000;
      return host.canResumeAutomatically(session.sessionId);
    };
    return { host, session, reclaim, check };
  };

  /**
   * `thread/turns/list` over `turns` (append order, oldest first). A Codex that
   * ignores the direction answers oldest first; one that ignores the limit
   * answers every turn; `cursor: false` leaves out the next-page cursor.
   */
  const turnList =
    (
      turns: string[],
      o: { ignoreDirection?: boolean; ignoreLimit?: boolean; cursor?: boolean } = {},
    ) =>
    (params: Rec): Rec => {
      const ordered =
        params.sortDirection === 'asc' || o.ignoreDirection ? turns : [...turns].reverse();
      const data = o.ignoreLimit ? ordered : ordered.slice(0, Number(params.limit));
      const more = data.length < ordered.length && o.cursor !== false;
      return { data: data.map((id) => ({ id })), nextCursor: more ? 'next' : null };
    };

  const THREAD_ID = '11111111-2222-4333-8444-555555555555';
  /** A thread with a rollout file at `nativePath`, last updated a minute ago. */
  const rolloutThread = (nativePath: string) => {
    writeFileSync(nativePath, 'fixture');
    return { id: THREAD_ID, path: nativePath, updatedAt: Math.floor(Date.now() / 1000) - 60 };
  };
  /** A harness whose thread runs one turn of its own (`OWN`) and lists `turns`. */
  const turnHarness = (thread: Rec, list: (params: Rec) => Rec) =>
    harness({
      'thread/start': { thread, model: 'test-model' },
      'thread/read': { thread },
      'turn/start': { turn: { id: OWN } },
      'thread/turns/list': list,
    });

  it('resumes an idle-reclaimed chat unchanged, but not after its rollout file grew elsewhere', async () => {
    const nativePath = path.join(dir, 'native-history.jsonl');
    const turns = [OWN];
    const h = turnHarness(rolloutThread(nativePath), turnList(turns));
    const { session, reclaim, check } = await idleCodexChat(h);
    // No history listing ran: the rollout path must come from starting the thread.
    expect(await check()).toBe(false);
    expect(reclaim()).toBe(1);
    expect(session.idleResumeInfo).toEqual({
      lastModified: expect.any(Number),
      fileSize: expect.any(Number),
      lastTurnId: OWN,
    });
    expect(await check()).toBe(true);
    // A turn made in a terminal appends to the rollout file.
    writeFileSync(nativePath, 'fixture + a turn made elsewhere');
    turns.push(TERMINAL);
    expect(await check()).toBe(false);
  });

  it('asks after a turn made in a terminal while the chat was still held idle, before the reclaim', async () => {
    const nativePath = path.join(dir, 'native-history.jsonl');
    const turns = [OWN];
    const h = turnHarness(rolloutThread(nativePath), turnList(turns));
    const { session, reclaim, check } = await idleCodexChat(h);
    // `codex resume` in a terminal runs a turn and stays open; the checkpoint's size and
    // time then already include it, so only the chat's own last turn tells.
    writeFileSync(nativePath, 'fixture + a turn made in a terminal');
    turns.push(TERMINAL);
    reclaim();
    expect(session.idleResumeInfo).toMatchObject({ lastTurnId: OWN });
    expect(await check()).toBe(false);
  });

  it("fingerprints history kept only in Codex's database by its newest turn too", async () => {
    const thread = {
      id: THREAD_ID,
      historyMode: 'paginated',
      updatedAt: Math.floor(Date.now() / 1000) - 60,
    };
    const turns = [EARLIER, OWN];
    const h = turnHarness(thread, turnList(turns));
    const { session, reclaim, check } = await idleCodexChat(h);
    reclaim();
    expect(session.idleResumeInfo).toMatchObject({ lastTurnId: OWN });
    expect(await check()).toBe(true);
    const lists = h.connections
      .flatMap((c) => c.calls)
      .filter((c) => c.method === 'thread/turns/list')
      .map((c) => c.params);
    // One request, newest first, two turns: enough to see that Codex obeyed.
    expect(lists).toEqual([
      expect.objectContaining({ threadId: THREAD_ID, limit: 2, sortDirection: 'desc' }),
    ]);
    // A turn made elsewhere: `updatedAt` and Threadgarden's journal look unchanged, only
    // the newest turn tells, even when the clock stepped back for it.
    turns.push(TERMINAL);
    expect(await check()).toBe(false);
    turns.splice(2, 1, STEPPED_BACK);
    expect(await check()).toBe(false);
    turns.splice(0);
    expect(await check()).toBe(false);
  });

  it('asks unless Codex visibly listed the newest turn first, two at most', async () => {
    const nativePath = path.join(dir, 'native-history.jsonl');
    let list = turnList([EARLIER, OWN]);
    const h = turnHarness(rolloutThread(nativePath), (params) => list(params));
    const { reclaim, check } = await idleCodexChat(h);
    reclaim();
    expect(await check()).toBe(true);
    // Ignoring the direction (with or without a cursor), the chat's own first turn would
    // look newest while a terminal's turn follows it.
    list = turnList([OWN, TERMINAL], { ignoreDirection: true });
    expect(await check()).toBe(false);
    list = turnList([OWN, TERMINAL], { ignoreDirection: true, cursor: false });
    expect(await check()).toBe(false);
    // Ignoring the limit: more turns than asked for.
    list = turnList([EARLIER, OWN], { ignoreDirection: true, ignoreLimit: true });
    expect(await check()).toBe(false);
    list = turnList([STEPPED_BACK, EARLIER, OWN], { ignoreLimit: true });
    expect(await check()).toBe(false);
    // Ids that don't sort by time can't show the order.
    list = turnList(['turn-a', OWN]);
    expect(await check()).toBe(false);
  });

  it("asks for a chat in another Codex home than the shared runtime's", async () => {
    const nativePath = path.join(dir, 'native-history.jsonl');
    const h = turnHarness(rolloutThread(nativePath), turnList([OWN]));
    const { session, reclaim, check } = await idleCodexChat(
      h,
      path.join(dir, 'earlier-codex-home'),
    );
    reclaim();
    expect(session.idleResumeInfo).toMatchObject({ lastTurnId: OWN });
    const before = h.connections.length;
    expect(await check()).toBe(false);
    // Decided without reading the history.
    expect(h.connections).toHaveLength(before);
  });

  it('rejects a failed history read for the caller to report', async () => {
    const nativePath = path.join(dir, 'native-history.jsonl');
    const thread = rolloutThread(nativePath);
    let failRead = false;
    const h = harness({
      'thread/start': { thread, model: 'test-model' },
      'thread/read': () => {
        if (failRead) throw new Error('Codex history is unavailable');
        return { thread };
      },
      'turn/start': { turn: { id: OWN } },
      'thread/turns/list': turnList([OWN]),
    });
    const { reclaim, check } = await idleCodexChat(h);
    reclaim();
    failRead = true;
    await expect(check()).rejects.toThrow('Codex history is unavailable');
  });

  it('uses native Plan mode and switches to editing only after the user chooses it', async () => {
    const h = harness();
    const session = h.create('plan');
    const c = await h.running();
    expect(c.calls.find((call) => call.method === 'turn/start')?.params).toMatchObject({
      sandboxPolicy: { type: 'readOnly' },
      collaborationMode: {
        mode: 'plan',
        settings: { model: 'test-model', developer_instructions: null },
      },
    });
    await expect(session.setPermissionMode('acceptEdits')).rejects.toThrow('current turn');
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await session.setPermissionMode('acceptEdits');
    session.send({ text: 'Implement the plan.' });
    await vi.waitFor(() =>
      expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2),
    );
    expect(c.calls.filter((call) => call.method === 'turn/start')[1]?.params).toMatchObject({
      sandboxPolicy: { type: 'workspaceWrite' },
      collaborationMode: { mode: 'default' },
    });
  });

  it('shows native context and records token usage without inventing dollar cost', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event('item/completed', { item: { type: 'agentMessage', id: 'reply', text: 'Done' } });
    c.event('thread/tokenUsage/updated', {
      tokenUsage: {
        last: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 },
        modelContextWindow: 1000,
      },
    });
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed', durationMs: 250 } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(session.header.contextUsage).toEqual({ used: 120, max: 1000 });
    expect(session.header.costUsd).toBeUndefined();
    const history = await h.adapter.getSessionMessages(session.sessionId);
    expect(history).toContainEqual(
      expect.objectContaining({
        type: 'assistant',
        message: expect.objectContaining({
          usage: {
            input_tokens: 60,
            cache_read_input_tokens: 40,
            output_tokens: 20,
            cache_creation_input_tokens: 0,
          },
        }),
      }),
    );
  });

  it('preserves an imported thread custom sandbox, login home and provider on resume', async () => {
    const h = harness({
      'thread/resume': {
        thread: { id: 'native-thread' },
        model: 'test-model',
        modelProvider: 'custom',
        approvalPolicy: 'untrusted',
        sandbox: { type: 'externalSandbox' },
        reasoningEffort: 'high',
        collaborationMode: {
          mode: 'default',
          settings: {
            model: 'test-model',
            reasoning_effort: 'high',
            developer_instructions: 'Keep the saved native instructions.',
          },
        },
      },
    });
    const id = 'codex-00000000-0000-4000-8000-000000000001';
    h.codex.store.save({
      id,
      threadId: 'native-thread',
      cwd: dir,
      home: dir,
      modelProvider: 'custom',
      preservePermissions: true,
      createdAt: 1,
      updatedAt: 1,
    });
    const session = LiveSession.resume(id, dir, {
      adapter: h.adapter,
      registry: new MemoryRegistry(),
      env: {},
      claudePath: '',
      now: Date.now,
      emit: () => {},
      onError: () => {},
    });
    sessions.push(session);
    session.send({ text: 'Continue' });
    const c = await h.running();
    const resume = c.calls.find((call) => call.method === 'thread/resume')!.params;
    expect(resume).toMatchObject({ modelProvider: 'custom', excludeTurns: true });
    expect(resume).not.toHaveProperty('sandbox');
    expect(resume).not.toHaveProperty('approvalPolicy');
    expect(c.calls.find((call) => call.method === 'turn/start')?.params).not.toHaveProperty(
      'sandboxPolicy',
    );
    expect(c.calls.find((call) => call.method === 'turn/start')?.params).toMatchObject({
      collaborationMode: {
        settings: { developer_instructions: 'Keep the saved native instructions.' },
      },
    });
    expect(session.header.permissionMode).toBe('custom');
    expect(session.header.effort).toBe('high');
  });
  it('maps explicit full access to YOLO and keeps the other modes sandboxed', () => {
    expect(codexPermissions('bypassPermissions')).toMatchObject({
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
    expect(codexPermissions('default')).toMatchObject({
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
    });
    expect(codexPermissions('acceptEdits')).toMatchObject({
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
    });
    expect(codexPermissions('auto')).toMatchObject({
      sandbox: 'workspace-write',
      approvalsReviewer: 'auto_review',
    });
    expect(codexPermissions('plan')).toMatchObject({ sandbox: 'read-only' });
  });

  it('discovers models before a chat exists, launches the right runtime and preserves Claude routing', async () => {
    const h = harness();
    expect(await h.adapter.models()).toMatchObject([
      {
        value: 'codex:test-model',
        displayName: 'Test model',
        supportedEffortLevels: ['low', 'high'],
      },
    ]);
    expect(h.connections[0]!.client.notify).toHaveBeenCalledWith('initialized', {});
    expect(h.connections[0]!.client.close).toHaveBeenCalledOnce();
    const session = h.create('bypassPermissions');
    const connection = await h.running();
    expect(session.sessionId).toMatch(/^codex-/);
    expect(h.claude.started).toHaveLength(0);
    expect(connection.calls.find((c) => c.method === 'thread/start')?.params).toMatchObject({
      cwd: dir,
      model: 'test-model',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
    });
    expect(connection.calls.find((c) => c.method === 'turn/start')?.params).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
    });
    await expect(session.setModel('sonnet')).rejects.toThrow('new chat');
    const claude = h.adapter.start({
      cwd: dir,
      env: {},
      claudePath: '',
      model: 'sonnet',
      canUseTool: async () => ({ behavior: 'allow' }),
    });
    expect(h.claude.started).toHaveLength(1);
    await expect(claude.setModel('codex:test-model')).rejects.toThrow('new chat');
    claude.close();
  });

  it('streams one reply, thinking and tool results into the shared UI, then restores history', async () => {
    const h = harness();
    const session = h.create();
    const connection = await h.running();
    connection.event('item/agentMessage/delta', { itemId: 'answer-1', delta: 'Hel' });
    connection.event('item/agentMessage/delta', { itemId: 'answer-1', delta: 'lo!' });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({ kind: 'assistantText', markdown: 'Hello!', streaming: true }),
      ),
    );
    connection.event('item/completed', {
      item: { id: 'answer-1', type: 'agentMessage', text: 'Hello!' },
    });
    connection.event('item/completed', {
      item: { id: 'reason-1', type: 'reasoning', summary: ['A concise summary'] },
    });
    connection.event('item/started', {
      item: { id: 'command-1', type: 'commandExecution', command: 'pwd' },
    });
    connection.event('item/completed', {
      item: {
        id: 'command-1',
        type: 'commandExecution',
        command: 'pwd',
        status: 'completed',
        aggregatedOutput: dir,
      },
    });
    connection.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const items = session.snapshot(100).items;
    expect(items.filter((i) => i.kind === 'assistantText')).toEqual([
      expect.objectContaining({ id: 'answer-1', markdown: 'Hello!', streaming: false }),
    ]);
    expect(items).toContainEqual(
      expect.objectContaining({ kind: 'thinking', text: 'A concise summary' }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({ kind: 'toolCall', status: 'ok', resultText: dir }),
    );
    expect(session.header.auth?.label).toBe('Pro subscription');
    const normalizer = new Normalizer();
    const restored = new Map<string, ChatItem>();
    for (const message of await h.adapter.getSessionMessages(session.sessionId)) {
      for (const item of normalizer.push(message).items) restored.set(item.id, item);
    }
    expect([...restored.values()].filter((i) => i.kind === 'assistantText')).toEqual(
      items.filter((i) => i.kind === 'assistantText'),
    );
    expect(await h.adapter.listSessions()).toMatchObject([
      { sessionId: session.sessionId, firstPrompt: 'hello', cwd: dir },
    ]);
  });

  it('bridges approval and denial, and cancels pending approvals on interruption', async () => {
    const h = harness();
    const session = h.create();
    const connection = await h.running();
    connection.event(
      'item/commandExecution/requestApproval',
      { itemId: 'command-1', command: 'pwd', reason: 'Needs access' },
      71,
    );
    await vi.waitFor(() => expect(session.status).toBe('needsYou'));
    session.respond('codex-71', { decision: 'allow' });
    await vi.waitFor(() =>
      expect(connection.replies).toContainEqual({ id: 71, result: { decision: 'accept' } }),
    );
    connection.event('item/fileChange/requestApproval', { itemId: 'patch-1' }, 72);
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
    session.respond('codex-72', { decision: 'deny', reason: 'No' });
    await vi.waitFor(() =>
      expect(connection.replies).toContainEqual({ id: 72, result: { decision: 'decline' } }),
    );
    connection.event(
      'item/commandExecution/requestApproval',
      { itemId: 'command-2', command: 'pwd' },
      73,
    );
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
    await session.interrupt();
    expect(connection.calls).toContainEqual({
      method: 'turn/interrupt',
      params: { threadId: 'thread-123', turnId: 'turn-1' },
    });
    connection.event('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(0));
    expect(connection.replies.some((reply) => reply.id === 73)).toBe(false);
  });

  it("answers a sub-agent's approval request instead of leaving its turn hanging", async () => {
    const h = harness();
    const session = h.create();
    const connection = await h.running();
    connection.event(
      'item/commandExecution/requestApproval',
      { threadId: 'child-thread', itemId: 'child-command', command: 'ls' },
      81,
    );
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
    session.respond('codex-81', { decision: 'allow' });
    await vi.waitFor(() =>
      expect(connection.replies).toContainEqual({ id: 81, result: { decision: 'accept' } }),
    );
    connection.event('item/fileChange/requestApproval', { threadId: 'child-thread' }, 82);
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
    connection.event('serverRequest/resolved', { threadId: 'child-thread', requestId: 82 });
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(0));
    connection.event('item/tool/unknownRequest', { threadId: 'child-thread' }, 83);
    expect(connection.client.reject).toHaveBeenCalledWith(83, expect.any(String));
    // A sub-agent's ordinary events still stay out of the parent's transcript.
    connection.event('item/completed', {
      threadId: 'child-thread',
      item: { id: 'child-answer', type: 'agentMessage', text: 'from the child' },
    });
    connection.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(
      session
        .snapshot(100)
        .items.some((i) => i.kind === 'assistantText' && i.id === 'child-answer'),
    ).toBe(false);
  });

  it('shows a rejected turn/start as a failed turn and keeps the chat usable', async () => {
    let failNext = true;
    const h = harness();
    const session = h.create();
    const connection = await h.running();
    connection.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const request = vi.mocked(connection.client.request);
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method: string, params: Rec) => {
      if (method === 'turn/start' && failNext) {
        failNext = false;
        throw new Error('Codex rejected the model and effort');
      }
      return original(method, params);
    });
    session.send({ text: 'this one fails' });
    await vi.waitFor(() =>
      expect(
        session
          .snapshot(100)
          .items.some(
            (i) =>
              i.kind === 'assistantText' &&
              i.markdown.includes('Codex rejected the model and effort'),
          ),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(connection.client.close).not.toHaveBeenCalled();
    session.send({ text: 'this one works' });
    await vi.waitFor(() =>
      expect(
        connection.calls.filter((c) => c.method === 'turn/start').at(-1)!.params.input,
      ).toEqual([{ type: 'text', text: 'this one works', text_elements: [] }]),
    );
    expect(session.status).toBe('working');
  });

  it('consumes queued messages in one next turn and applies reasoning controls natively', async () => {
    const h = harness();
    const session = h.create();
    const connection = await h.running();
    await session.setEffort('high');
    expect(session.send({ text: 'second' })).toEqual({ queued: true });
    expect(session.send({ text: 'third' })).toEqual({ queued: true });
    expect(connection.calls.filter((c) => c.method === 'turn/start')).toHaveLength(1);
    connection.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() =>
      expect(connection.calls.filter((c) => c.method === 'turn/start')).toHaveLength(2),
    );
    expect(connection.calls.filter((c) => c.method === 'turn/start')[1]!.params).toMatchObject({
      effort: 'high',
      input: [
        { type: 'text', text: 'second' },
        { type: 'text', text: 'third' },
      ],
    });
    connection.event('turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await expect(session.setEffort('max')).rejects.toThrow('does not support');
  });

  it('shows mid-turn messages as queued until their turn, and gives back what Stop cancels', async () => {
    const returned: string[] = [];
    const h = harness();
    const session = h.create('default', {
      onReturned: (_id, messages) => returned.push(...messages.map((m) => m.text)),
    });
    const connection = await h.running();
    session.send({ text: 'second' });
    session.send({ text: 'third' });
    session.send({ text: 'fourth' });
    expect(session.queued().map((m) => m.text)).toEqual(['second', 'third', 'fourth']);
    await expect(session.withdraw(session.queued()[1]!.id)).resolves.toMatchObject({
      text: 'third',
    });
    connection.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.queued()).toEqual([]));
    // Codex goes straight on to the queued messages: the chat never stops working in between.
    expect(session.status).toBe('working');
    expect(connection.calls.filter((c) => c.method === 'turn/start')[1]!.params.input).toEqual([
      { type: 'text', text: 'second', text_elements: [] },
      { type: 'text', text: 'fourth', text_elements: [] },
    ]);
    session.send({ text: 'never read' });
    await session.interrupt();
    await vi.waitFor(() => expect(returned).toEqual(['never read']));
    expect(session.queued()).toEqual([]);
    connection.event('turn/completed', { turn: { id: 'turn-2', status: 'interrupted' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(connection.calls.filter((c) => c.method === 'turn/start')).toHaveLength(2);
  });

  it('keeps messages sent during initialization queued behind the first turn', async () => {
    const h = harness();
    const session = h.create();
    expect(session.send({ text: 'arrived during startup' })).toEqual({ queued: true });
    const connection = await h.running();
    expect(connection.calls.find((call) => call.method === 'turn/start')?.params.input).toEqual([
      { type: 'text', text: 'hello', text_elements: [] },
    ]);
    connection.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() =>
      expect(connection.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2),
    );
    connection.event('turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
  });

  it('resumes the saved Codex thread with the saved model and permission policy after restart', async () => {
    const h = harness();
    const session = h.create('bypassPermissions');
    const first = await h.running();
    first.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await session.setEffort('high');
    session.end();
    await session.whenEnded();
    const restarted = new MultiAdapter(h.claude, new CodexAdapter(dir, h.connect));
    const resumed = LiveSession.resume(session.sessionId, dir, {
      adapter: restarted,
      registry: new MemoryRegistry(),
      env: {},
      claudePath: '',
      now: Date.now,
      emit: () => {},
      onError: () => {},
    });
    sessions.push(resumed);
    const second = h.connections.at(-1)!;
    await vi.waitFor(() =>
      expect(second.calls.some((c) => c.method === 'thread/resume')).toBe(true),
    );
    expect(second.calls.find((c) => c.method === 'thread/resume')?.params).toMatchObject({
      threadId: 'thread-123',
      model: 'test-model',
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    });
    resumed.send({ text: 'continue' });
    await vi.waitFor(() =>
      expect(second.calls.some((call) => call.method === 'turn/start')).toBe(true),
    );
    expect(second.calls.find((call) => call.method === 'turn/start')?.params.effort).toBe('high');
    expect(await restarted.resumeCommand(session.sessionId)).toBe('codex resume thread-123');
  });

  it('marks a dead app-server as failed and closes its connection', async () => {
    const h = harness();
    const session = h.create();
    const connection = await h.running();
    connection.exit(new Error('Codex died'));
    await vi.waitFor(() => expect(session.status).toBe('failed'));
    expect(connection.client.close).toHaveBeenCalledOnce();
    expect(
      session.snapshot(100).items.some((i) => i.kind === 'system' && i.text.includes('Codex died')),
    ).toBe(true);
  });
});

it('generates Codex titles in a tool-less ephemeral native thread without Claude', async () => {
  const h = harness({ 'config/read': { config: { mcp_servers: { private: {} } } } });
  const sourceSessionId = 'codex-11111111-1111-4111-8111-111111111111';
  h.codex.store.save({
    id: sourceSessionId,
    cwd: dir,
    home: '/source-login',
    model: 'codex:test-model',
    modelProvider: 'custom',
    createdAt: 1,
    updatedAt: 1,
  });
  h.adapter.configure({ ...settingsDefaults, codexHome: '/configured-login' });
  const controller = new AbortController();
  const answer = h.adapter.oneShot({
    sourceSessionId,
    prompt: 'Title this chat',
    systemPrompt: 'Return only a title',
    model: 'codex:default',
    cwd: dir,
    env: {},
    claudePath: '',
    sessionId: 'title-query',
    signal: controller.signal,
  });
  await vi.waitFor(() =>
    expect(h.connections.at(-1)?.calls.some((c) => c.method === 'turn/start')).toBe(true),
  );
  const c = h.connections.at(-1)!;
  expect(c.env.CODEX_HOME).toBe('/source-login');
  const start = c.calls.find((c) => c.method === 'thread/start')!.params;
  expect(start).toMatchObject({
    model: 'test-model',
    modelProvider: 'custom',
    ephemeral: true,
    approvalPolicy: 'never',
    dynamicTools: [],
    environments: [],
    selectedCapabilityRoots: [],
    config: {
      'features.shell_tool': false,
      'features.unified_exec': false,
      'tools.update_plan.enabled': false,
      mcp_servers: { private: { enabled: false } },
    },
  });
  c.event('item/completed', {
    threadId: 'thread-123',
    turnId: 'turn-1',
    item: { id: 'answer', type: 'agentMessage', text: 'Native Codex chat titles' },
  });
  c.event('turn/completed', {
    threadId: 'thread-123',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(await answer).toBe('Native Codex chat titles');
  expect(h.claude.oneShots).toHaveLength(0);
  expect(c.client.close).toHaveBeenCalled();
});

it.each([{ config: undefined }, { config: [] }])(
  'fails closed before a Codex title turn with invalid configuration $config',
  async ({ config }) => {
    const h = harness({ 'config/read': { config } });
    await expect(
      h.adapter.oneShot({
        prompt: 'Title',
        systemPrompt: 'Title only',
        model: 'codex:default',
        cwd: dir,
        env: {},
        claudePath: '',
        sessionId: 'title-query',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('effective configuration');
    const c = h.connections.at(-1)!;
    expect(c.calls.some((x) => x.method === 'thread/start' || x.method === 'turn/start')).toBe(
      false,
    );
    expect(c.client.close).toHaveBeenCalled();
  },
);

it('closes a Codex title query on cancellation', async () => {
  const h = harness({ 'config/read': { config: {} } });
  const controller = new AbortController();
  const answer = h.adapter.oneShot({
    prompt: 'Title',
    systemPrompt: 'Title only',
    model: 'codex:default',
    cwd: dir,
    env: {},
    claudePath: '',
    sessionId: 'title-query',
    signal: controller.signal,
  });
  const rejected = expect(answer).rejects.toThrow('cancelled');
  await vi.waitFor(() =>
    expect(h.connections.at(-1)?.calls.some((x) => x.method === 'turn/start')).toBe(true),
  );
  controller.abort(new Error('cancelled'));
  await rejected;
  expect(h.connections.at(-1)!.client.close).toHaveBeenCalled();
});

describe('fastCodexChoice', () => {
  const model = (value: string, description: string, efforts: string[], isDefault = false) => ({
    value: `codex:${value}`,
    displayName: value,
    description,
    supportedEffortLevels: efforts,
    ...(isDefault ? { isDefault: true } : {}),
  });
  const catalog = [
    model('big', 'Fast, go-to model for coding and everyday work.', ['low', 'high'], true),
    model('old-small', 'Legacy fast model for simpler tasks.', ['low', 'medium']),
    model('small', 'Fast and affordable model for easier tasks.', ['minimal', 'low', 'high']),
  ];

  it("takes the catalog's newest fast model at its lowest effort on OpenAI's provider", () => {
    expect(fastCodexChoice(catalog, 'codex:big', true)).toEqual({
      model: 'codex:small',
      effort: 'minimal',
    });
  });

  it("keeps the chat's model on another provider, at its lowest effort", () => {
    expect(fastCodexChoice(catalog, 'codex:big', false)).toEqual({
      model: 'codex:big',
      effort: 'low',
    });
    // Not the catalog's default model's levels: that is OpenAI's default, not the provider's.
    expect(fastCodexChoice(catalog, 'codex:default', false)).toEqual({ model: 'codex:default' });
    // On OpenAI's provider the default model's levels are the chat's.
    expect(fastCodexChoice([catalog[0]!], 'codex:default', true)).toEqual({
      model: 'codex:default',
      effort: 'low',
    });
  });

  it('names no effort when the catalog says nothing of the model', () => {
    expect(fastCodexChoice([], 'codex:local-model', true)).toEqual({ model: 'codex:local-model' });
  });
});

it('runs a fast Codex title request on the catalog fast model at its lowest effort', async () => {
  const h = harness({
    'config/read': { config: {} },
    'model/list': {
      data: [
        {
          model: 'big',
          displayName: 'Big',
          description: 'Our most capable model.',
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }],
        },
        {
          model: 'small',
          displayName: 'Small',
          description: 'Fast and affordable model for easier tasks.',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
        },
      ],
    },
  });
  const answer = h.adapter.oneShot({
    prompt: 'Title',
    systemPrompt: 'Title only',
    model: 'codex:big',
    fast: true,
    cwd: dir,
    env: {},
    claudePath: '',
    sessionId: 'title-query',
    signal: new AbortController().signal,
  });
  await vi.waitFor(() =>
    expect(h.connections.at(-1)?.calls.some((x) => x.method === 'turn/start')).toBe(true),
  );
  const c = h.connections.at(-1)!;
  expect(c.calls.find((x) => x.method === 'thread/start')!.params.model).toBe('small');
  expect(c.calls.find((x) => x.method === 'turn/start')!.params.effort).toBe('low');
  c.event('item/completed', {
    threadId: 'thread-123',
    item: { id: 'answer', type: 'agentMessage', text: '{"title":"Small"}' },
  });
  c.event('turn/completed', { threadId: 'thread-123', turn: { id: 't', status: 'completed' } });
  expect(await answer).toBe('{"title":"Small"}');
});

describe('fastCodexChoice over catalogs shaped like the real one', () => {
  const real = (rows: [string, string, string[], boolean?][]) =>
    rows.map(([id, description, efforts, isDefault]) => ({
      value: `codex:${id}`,
      displayName: id,
      description,
      supportedEffortLevels: efforts,
      ...(isDefault ? { isDefault: true } : {}),
    }));
  const all = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

  it('finds the fast model of a catalog like Codex 0.171', () => {
    const catalog = real([
      ['gpt-6.2-sol', 'Fast, go-to model for coding and everyday work.', all, true],
      ['gpt-6.2-astra', 'Our most capable model for complex coding and professional work.', all],
      [
        'gpt-6.1-terra',
        'Efficient model that excels at visual understanding and computer use.',
        all,
      ],
      ['gpt-6.1-sol', 'Previous generation model for coding and everyday work.', all],
      ['gpt-6-luna', 'Fast and affordable model for easier tasks.', all.slice(0, 5)],
      ['gpt-5.6-luna', 'Legacy fast model for simpler tasks.', all.slice(0, 5)],
    ]);
    expect(fastCodexChoice(catalog, 'codex:gpt-6.2-astra', true)).toEqual({
      model: 'codex:gpt-6-luna',
      effort: 'low',
    });
  });

  it('reads "cheaper, faster" and a mini model id too', () => {
    const cheaper = real([
      ['big', 'Most capable.', all, true],
      ['quickie', 'Cheaper, faster responses for simple work.', ['minimal', 'low']],
    ]);
    expect(fastCodexChoice(cheaper, 'codex:big', true)).toEqual({
      model: 'codex:quickie',
      effort: 'minimal',
    });
    const mini = real([
      ['big', 'Most capable.', all, true],
      ['gpt-9-mini', 'A smaller model.', ['low']],
      ['gemini-like', 'Fast at everything.', ['low']],
    ]);
    expect(fastCodexChoice(mini, 'codex:big', true).model).toBe('codex:gpt-9-mini');
  });
});

it("takes the provider from Codex's configuration when the chat has none recorded", async () => {
  const h = harness({
    'config/read': { config: { model_provider: 'local-llm' } },
    'model/list': {
      data: [
        {
          model: 'small',
          displayName: 'Small',
          description: 'Fast and affordable model for easier tasks.',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        },
      ],
    },
  });
  const answer = h.adapter.oneShot({
    prompt: 'Title',
    systemPrompt: 'Title only',
    model: 'codex:default',
    fast: true,
    cwd: dir,
    env: {},
    claudePath: '',
    sessionId: 'title-query',
    signal: new AbortController().signal,
  });
  await vi.waitFor(() =>
    expect(h.connections.at(-1)?.calls.some((x) => x.method === 'turn/start')).toBe(true),
  );
  const c = h.connections.at(-1)!;
  // Not OpenAI's catalog model, nor an effort that catalog lists.
  expect(c.calls.find((x) => x.method === 'thread/start')!.params.model).toBeUndefined();
  expect(c.calls.find((x) => x.method === 'turn/start')!.params.effort).toBeUndefined();
  c.event('item/completed', {
    threadId: 'thread-123',
    item: { id: 'answer', type: 'agentMessage', text: '{"title":"T"}' },
  });
  c.event('turn/completed', { threadId: 'thread-123', turn: { id: 't', status: 'completed' } });
  expect(await answer).toBe('{"title":"T"}');
});
