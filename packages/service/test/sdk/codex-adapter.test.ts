import { StatsCollector } from '../../src/history/stats.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settingsDefaults, type ChatItem } from '@threadgarden/protocol';
import { LiveSession, realTimers, type LiveSessionDeps } from '../../src/chat/live-session.js';
import { SessionHost } from '../../src/chat/session-host.js';
import { Normalizer } from '../../src/chat/normalize.js';
import {
  CODEX_TIMING,
  CodexAdapter,
  CodexSession,
  codexPermissions,
  type CodexTiming,
} from '../../src/sdk/codex-adapter.js';
import { OUTPUT_CUT_MARKER } from '../../src/sdk/codex-partials.js';
import { CodexSkills } from '../../src/sdk/codex-skills.js';
import { RESULT_TEXT_LIMIT } from '../../src/chat/normalize.js';
import { rec } from '../../src/sdk/codex-events.js';
import { TurnUsage } from '../../src/sdk/codex-usage.js';
import {
  CodexRpcError,
  type CodexConnection,
  type ConnectCodex,
} from '../../src/sdk/codex-client.js';
import { fastCodexChoice } from '../../src/sdk/codex-one-shot.js';
import { CODEX_INSTRUCTIONS, type ThreadgardenContext } from '../../src/chat/tg-tools.js';
import { PROCESS_INSTRUCTIONS } from '../../src/chat/process-tools.js';
import {
  THREAD_INSTRUCTIONS,
  THREAD_TOOLS,
  THREADS_OFF,
  type TgThreads,
} from '../../src/chat/thread-tools.js';
import { MultiAdapter } from '../../src/sdk/multi-adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { MemoryRegistry } from '../chat/live-helpers.js';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/history/migrations.js';
import { ProcessManager } from '../../src/processes/manager.js';
import { ProcessStore } from '../../src/processes/store.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';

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
  // The runtime sessions behind the chats, for what only the adapter sees.
  const runtimes: CodexSession[] = [];
  const start = codex.start.bind(codex);
  vi.spyOn(codex, 'start').mockImplementation((options) => {
    const runtime = start(options);
    runtimes.push(runtime);
    return runtime;
  });
  const adapter = new MultiAdapter(claude, codex);
  const create = (
    permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'auto' = 'default',
    deps: Partial<LiveSessionDeps> = {},
    firstText = 'hello',
  ) => {
    const session = LiveSession.create(
      dir,
      { text: firstText },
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
  return { adapter, claude, codex, create, running, connections, connect, runtimes };
};

describe('Codex skills', () => {
  const skill = {
    name: 'compact',
    description: 'Detailed help',
    interface: { shortDescription: 'My skill' },
    path: '/private/SKILL.md',
    enabled: true,
  };
  const catalog = () => ({
    data: [
      { cwd: dir + '-other', skills: [{ ...skill, name: 'other' }] },
      {
        cwd: dir,
        skills: [
          skill,
          { ...skill, path: '/duplicate/SKILL.md' },
          { ...skill, name: 'disabled', enabled: false },
          { ...skill, name: 'missing-path', path: null },
          { ...skill, name: '../path' },
        ],
      },
    ],
  });

  it('lists only enabled local skills, keeps slash commands separate, and invalidates on change', async () => {
    let result = catalog();
    const h = harness({ 'skills/list': () => result });
    const session = h.create();
    const c = await h.running();
    expect(c.calls.some((call) => call.method === 'skills/list')).toBe(false);
    const commands = await session.supportedCommands();
    expect(c.calls.find((call) => call.method === 'skills/list')?.params).toEqual({ cwds: [dir] });
    expect(commands.filter((command) => command.skill)).toEqual([
      { name: 'compact', skill: 'compact', description: 'My skill', argumentHint: '' },
    ]);
    expect(commands.filter((command) => command.name === 'compact')).toHaveLength(2);
    result = { data: [] };
    c.event('skills/changed');
    expect((await session.supportedCommands()).some((command) => command.skill)).toBe(false);
  });

  it('lists skills of the chat folder spelled with a trailing separator', async () => {
    const h = harness({
      'skills/list': () => ({ data: [{ cwd: dir + path.sep, skills: [skill] }] }),
    });
    const session = h.create();
    await h.running();
    expect((await session.supportedCommands()).filter((command) => command.skill)).toEqual([
      { name: 'compact', skill: 'compact', description: 'My skill', argumentHint: '' },
    ]);
  });

  it('matches a Windows folder whatever its drive letter case and separators', async () => {
    const client = {
      request: vi.fn(async () => ({
        data: [
          { cwd: 'C:\\Repo\\other', skills: [{ ...skill, name: 'other' }] },
          { cwd: 'c:/Repo/App/', skills: [skill] },
        ],
      })),
    } as unknown as CodexConnection;
    const skills = new CodexSkills(client, 'C:\\Repo\\app', Promise.resolve(), 'win32');
    expect((await skills.commands()).map((command) => command.name)).toEqual(['compact']);
  });

  it('resolves a typed skill for a new turn and a steer with the original text and attachments', async () => {
    const h = harness({ 'skills/list': catalog });
    const session = h.create();
    const c = await h.running();
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    session.send({
      text: '$compact hello',
      images: [{ mediaType: 'image/png', dataBase64: 'AA==' }],
    });
    await vi.waitFor(() =>
      expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2),
    );
    const native = { type: 'skill', name: skill.name, path: skill.path };
    expect(c.calls.filter((call) => call.method === 'turn/start')[1]?.params.input).toEqual([
      { type: 'text', text: '$compact hello', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,AA==' },
      native,
    ]);
    session.send({ text: '$compact again' });
    await vi.waitFor(() =>
      expect(c.calls.find((call) => call.method === 'turn/steer')?.params.input).toEqual([
        { type: 'text', text: '$compact again', text_elements: [] },
        native,
      ]),
    );
    expect(c.calls.filter((call) => call.method === 'skills/list')).toHaveLength(1);
    expect(JSON.stringify(session.snapshot(100).items)).not.toContain(skill.path);
  });

  it('leaves unlisted, disabled, inline and path-like references as text', async () => {
    const h = harness({ 'skills/list': catalog });
    const session = h.create();
    const c = await h.running();
    const texts = ['$other', '$disabled', 'try $compact', '$compact/SKILL.md', '$../path'];
    for (const text of texts) session.send({ text });
    await vi.waitFor(() =>
      expect(
        c.calls.filter((call) => call.method === 'turn/steer').map((call) => call.params.input),
      ).toEqual(texts.map((text) => [{ type: 'text', text, text_elements: [] }])),
    );
  });

  it('keeps native commands when discovery fails or takes too long', async () => {
    const h = harness({
      'skills/list': () => {
        throw new CodexRpcError('Method not found', -32601);
      },
    });
    const session = h.create();
    const c = await h.running();
    const names = (await session.supportedCommands()).map((command) => command.name);
    expect(names).toEqual(['compact', 'review']);
    vi.useFakeTimers();
    try {
      vi.mocked(c.client.request).mockImplementationOnce(() => new Promise(() => {}));
      const pending = session.supportedCommands();
      await vi.advanceTimersByTimeAsync(1000);
      expect((await pending).map((command) => command.name)).toEqual(names);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cancelling Codex input before dispatch', () => {
  const delayed = async (method: string) => {
    const h = harness();
    const returned: string[] = [];
    const session = h.create('default', {
      onReturned: (_id, messages) => returned.push(...messages.map((m) => m.text)),
    });
    const c = await h.running();
    const original = vi.mocked(c.client.request).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(c.client.request).mockImplementation((name, params) => {
      if (name !== method) return original(name, params);
      c.calls.push({ method, params });
      return new Promise<Rec>((resolve) => {
        release = () => resolve({});
      });
    });
    const pending = () => vi.waitFor(() => expect(release).toBeDefined());
    const finish = async () => {
      release();
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { session, c, returned, pending, finish };
  };

  it('returns a preparing skill and later messages in order on Stop, without steering', async () => {
    const { session, c, returned, pending, finish } = await delayed('skills/list');
    session.send({ text: '$helper go' });
    session.send({ text: 'after' });
    await pending();
    await session.interrupt();
    expect(c.calls.some((call) => call.method === 'turn/interrupt')).toBe(true);
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    await finish();
    expect(returned).toEqual(['$helper go', 'after']);
    expect(session.status).toBe('idle');
    expect(c.calls.some((call) => call.method === 'turn/steer')).toBe(false);
    expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
  });

  it('allows withdrawal while a queued review waits for settings, then dispatches the next input', async () => {
    const { session, c, returned, pending, finish } = await delayed('thread/settings/update');
    await session.setEffort('high');
    session.send({ text: '/review' });
    session.send({ text: 'after' });
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await pending();
    expect(await session.withdraw(session.queued()[0]!.id)).toMatchObject({ text: '/review' });
    await finish();
    expect(c.calls.some((call) => call.method === 'review/start')).toBe(false);
    expect(c.calls.filter((call) => call.method === 'turn/start')[1]?.params.input).toMatchObject([
      { type: 'text', text: 'after' },
    ]);
    expect(returned).toEqual([]);
  });

  it('ends a direct review stopped while settings are pending without starting work, and gives it back', async () => {
    const { session, c, returned, pending, finish } = await delayed('thread/settings/update');
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await session.setPermissionMode('acceptEdits');
    expect(session.send({ text: '/review' })).toEqual({ queued: false });
    await pending();
    await session.interrupt();
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    // A native goal can start while a cancelled settings request is still in flight.
    c.event('turn/started', { turn: { id: 'native' } });
    await vi.waitFor(() => expect(session.status).toBe('working'));
    c.event('turn/completed', { turn: { id: 'native', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await finish();
    // Codex never had it: it goes back to the message box, as a queued one would.
    expect(returned).toEqual(['/review']);
    expect(c.calls.some((call) => call.method === 'review/start')).toBe(false);
    session.send({ text: 'try again' });
    await vi.waitFor(() =>
      expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2),
    );
    expect(returned).toEqual(['/review']);
  });

  it('gives back the first message when Stop comes while Codex is still starting up', async () => {
    let release!: () => void;
    const started = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      'thread/start': (() =>
        started.then(() => ({
          thread: { id: 'thread-123' },
          model: 'test-model',
          sandbox: { type: 'readOnly' },
        }))) as unknown as () => Rec,
    });
    const returned: string[] = [];
    const session = h.create('default', {
      onReturned: (_id, messages) => returned.push(...messages.map((m) => m.text)),
    });
    await vi.waitFor(() =>
      expect(h.connections.at(-1)?.calls.some((call) => call.method === 'thread/start')).toBe(true),
    );
    const stop = session.interrupt();
    release();
    await stop;
    await vi.waitFor(() => expect(returned).toEqual(['hello']));
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const c = h.connections.at(-1)!;
    expect(c.calls.some((call) => call.method === 'turn/start')).toBe(false);
    // Taken up and stopped later, a message is Codex's: nothing more comes back.
    session.send({ text: 'next' });
    await vi.waitFor(() =>
      expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1),
    );
    await session.interrupt();
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(returned).toEqual(['hello']);
  });
});

describe('read-only Codex catalogs', () => {
  it('only projects safe metadata from the live thread and its folder', async () => {
    const secret = 'https://private.example/path?token=redacted';
    const h = harness({
      'hooks/list': {
        data: [
          {
            cwd: dir,
            hooks: [
              {
                eventName: 'preToolUse',
                enabled: true,
                source: 'project',
                trustStatus: 'trusted',
                key: secret,
                sourcePath: secret,
                statusMessage: secret,
                matcher: secret,
                command: secret,
              },
            ],
          },
        ],
      },
      'plugin/list': {
        marketplaces: [
          {
            path: secret,
            plugins: [
              { name: 'Suggested', installed: false },
              { name: 'Installed', installed: true, enabled: false, id: secret, source: secret },
            ],
          },
        ],
      },
      'app/list': ({ cursor }) =>
        cursor
          ? {
              data: [
                {
                  name: 'Calendar',
                  isAccessible: true,
                  isEnabled: true,
                  description: secret,
                  installUrl: secret,
                },
              ],
            }
          : {
              data: [
                { name: 'Hidden', isAccessible: false, isEnabled: true },
                { name: 'Disabled', isAccessible: true, isEnabled: false },
              ],
              nextCursor: 'page-2',
            },
      'mcpServerStatus/list': {
        data: [
          {
            name: 'Repo',
            runtimeStatus: 'connected',
            httpUrl: secret,
            toolsError: secret,
            tools: {
              list: { name: 'list', description: secret, inputSchema: { key: secret } },
              read: { name: 'read', _meta: secret },
              bad: { name: secret },
            },
          },
        ],
      },
    });
    const session = h.create();
    const c = await h.running();
    expect(await session.codexCatalog('apps')).toEqual({
      items: [{ name: 'Calendar', detail: 'Enabled' }],
      truncated: false,
    });
    expect(await session.codexCatalog('plugins')).toEqual({
      items: [{ name: 'Installed', detail: 'Disabled' }],
      truncated: false,
    });
    expect(await session.codexCatalog('hooks')).toEqual({
      items: [{ name: 'preToolUse', detail: 'Enabled · project · trusted' }],
      truncated: false,
    });
    expect(await session.codexCatalog('mcp')).toEqual({
      items: [{ name: 'Repo', detail: 'Connected · list · read' }],
      truncated: true,
    });
    const threadId = 'thread-123';
    expect(c.calls).toContainEqual({ method: 'hooks/list', params: { threadId } });
    expect(c.calls).toContainEqual({
      method: 'plugin/list',
      params: { cwds: [dir], forceRefetch: false },
    });
    expect(c.calls).toContainEqual({
      method: 'app/list',
      params: { threadId, cursor: 'page-2', limit: 100, forceRefetch: false },
    });
    expect(c.calls).toContainEqual({
      method: 'mcpServerStatus/list',
      params: { threadId, limit: 100, detail: 'toolsAndAuthOnly' },
    });
    expect(c.calls.filter((x) => x.method.startsWith('turn/'))).toHaveLength(1);
    expect(session.status).toBe('working');
  });

  it('bounds lists and tool names, and stops on a repeating cursor', async () => {
    const h = harness({
      'app/list': { data: [], nextCursor: 'same' },
      'plugin/list': {
        marketplaces: [
          {
            plugins: Array.from({ length: 205 }, (_, i) => ({
              name: 'Plugin ' + i,
              installed: true,
              enabled: true,
            })),
          },
        ],
      },
      'mcpServerStatus/list': {
        data: [
          {
            name: 'Files',
            tools: Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['tool_' + i, {}])),
          },
          { name: '/usr/local/private' },
          { name: 'sk-test-veryprivate' },
        ],
      },
    });
    const session = h.create();
    const c = await h.running();
    const plugins = await session.codexCatalog('plugins');
    expect(plugins.items).toHaveLength(200);
    expect(plugins.truncated).toBe(true);
    const servers = await session.codexCatalog('mcp');
    expect(servers.items).toHaveLength(1);
    expect(servers.items[0]?.detail.length).toBeLessThanOrEqual(512);
    expect(servers.truncated).toBe(true);
    expect(await session.codexCatalog('apps')).toEqual({ items: [], truncated: true });
    expect(c.calls.filter((x) => x.method === 'app/list')).toHaveLength(2);
  });
});

describe('native Codex goals', () => {
  const threadId = 'thread-123';
  const goal = {
    objective: 'Ship the change',
    status: 'active',
    tokensUsed: 200,
    tokenBudget: null,
    timeUsedSeconds: 30,
  };
  const idle = async (h: ReturnType<typeof harness>) => {
    const session = h.create();
    const c = await h.running();
    c.event('turn/completed', { threadId, turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    return { session, c };
  };

  it('uses the live thread and explicit user provenance without sending another prompt', async () => {
    const { session, c } = await idle(
      harness({
        'thread/goal/get': { goal: null },
        'thread/goal/set': ({ status }) => ({
          goal: { ...goal, status, threadId, createdAt: 123 },
        }),
        'thread/goal/clear': { cleared: true },
      }),
    );
    expect(await session.codexGoal({ action: 'get' })).toEqual({ goal: null });
    await session.setPermissionMode('acceptEdits');
    const set = session.codexGoal({ action: 'set', objective: goal.objective });
    await vi.waitFor(() => expect(c.calls.some((x) => x.method === 'thread/goal/set')).toBe(true));
    const update = c.calls.findIndex((x) => x.method === 'thread/settings/update');
    expect(c.calls[update]?.params).toMatchObject({
      threadId,
      sandboxPolicy: { type: 'workspaceWrite' },
    });
    expect(update).toBeLessThan(c.calls.findIndex((x) => x.method === 'thread/goal/set'));
    c.event('turn/started', { threadId, turn: { id: 'goal-1' } });
    expect(await set).toEqual({ goal });
    await vi.waitFor(() => expect(session.status).toBe('working'));
    await expect(session.codexGoal({ action: 'resume' })).rejects.toThrow('Wait for Codex');
    expect(await session.codexGoal({ action: 'pause' })).toEqual({
      goal: { ...goal, status: 'paused' },
    });
    expect(session.status).toBe('working');
    c.event('turn/completed', { threadId, turn: { id: 'goal-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const resume = session.codexGoal({ action: 'resume' });
    await vi.waitFor(() =>
      expect(c.calls.filter((x) => x.method === 'thread/goal/set')).toHaveLength(3),
    );
    c.event('turn/started', { threadId, turn: { id: 'goal-2' } });
    expect(await resume).toEqual({ goal });
    await vi.waitFor(() => expect(session.status).toBe('working'));
    expect(await session.codexGoal({ action: 'clear' })).toEqual({ goal: null, cleared: true });
    expect(c.calls.filter((x) => x.method.startsWith('thread/goal/'))).toEqual([
      { method: 'thread/goal/get', params: { threadId } },
      {
        method: 'thread/goal/set',
        params: { threadId, origin: 'user', status: 'active', objective: goal.objective },
      },
      { method: 'thread/goal/set', params: { threadId, origin: 'user', status: 'paused' } },
      { method: 'thread/goal/set', params: { threadId, origin: 'user', status: 'active' } },
      { method: 'thread/goal/clear', params: { threadId, origin: 'user' } },
    ]);
    expect(c.calls.filter((x) => x.method.startsWith('turn/'))).toHaveLength(1);
    await session.interrupt();
    expect(c.calls).toContainEqual({
      method: 'turn/interrupt',
      params: { threadId, turnId: 'goal-2' },
    });
  });

  it('interrupts a native goal whose turn id arrives after Stop', async () => {
    const { session, c } = await idle(
      harness({ 'thread/goal/set': { goal: { ...goal, threadId } } }),
    );
    const resume = session.codexGoal({ action: 'resume' });
    await vi.waitFor(() => expect(c.calls.some((x) => x.method === 'thread/goal/set')).toBe(true));
    const stop = session.interrupt();
    await new Promise((resolve) => setImmediate(resolve));
    c.event('turn/started', { threadId, turn: { id: 'new-turn' } });
    await Promise.all([resume, stop]);
    expect(c.calls).toContainEqual({
      method: 'turn/interrupt',
      params: { threadId, turnId: 'new-turn' },
    });
  });

  it('leaves the live chat usable after an unavailable or mismatched goal response', async () => {
    const { session, c } = await idle(
      harness({
        'thread/goal/get': { goal: { ...goal, threadId: 'other-thread' } },
        'thread/goal/set': () => {
          throw new CodexRpcError('Method not found', -32601);
        },
      }),
    );
    await expect(session.codexGoal({ action: 'get' })).rejects.toThrow('invalid goal');
    await expect(session.codexGoal({ action: 'resume' })).rejects.toThrow('Update Codex');
    expect(session.status).toBe('idle');
    session.send({ text: 'still here' });
    await vi.waitFor(() =>
      expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(2),
    );
  });
});

describe('Codex provider', () => {
  describe('in Threadgarden', () => {
    const threadStart = (c: { calls: { method: string; params: Rec }[] }) =>
      c.calls.find((call) => call.method === 'thread/start')?.params;

    it('starts the thread with the Threadgarden text as developer instructions', async () => {
      const h = harness();
      h.create();
      const c = await h.running();
      expect(threadStart(c)?.developerInstructions).toBe(CODEX_INSTRUCTIONS);
      // The user's own are read for the chat's folder (a project's config may set them).
      expect(c.calls.some((call) => call.method === 'config/read' && call.params.cwd === dir)).toBe(
        true,
      );
    });

    it("keeps the user's own developer instructions first", async () => {
      const h = harness({
        'config/read': { config: { developer_instructions: 'Answer in French.' } },
      });
      h.create();
      const c = await h.running();
      expect(threadStart(c)?.developerInstructions).toBe(
        `Answer in French.\n\n${CODEX_INSTRUCTIONS}`,
      );
    });

    it("adds nothing when Codex can't say what the user's are (an older CLI)", async () => {
      const h = harness({
        'config/read': () => {
          throw new CodexRpcError('Method not found', -32601);
        },
      });
      h.create();
      const c = await h.running();
      expect(threadStart(c)).not.toHaveProperty('developerInstructions');
    });
  });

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
      codexRuntimeAvailable: () => true,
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

  it("shows Codex's plan as the chat's to-do list, and keeps it in history", async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event('turn/plan/updated', {
      threadId: 'thread-123',
      turnId: 'turn-1',
      explanation: 'Two steps',
      plan: [
        { step: 'Read the module', status: 'completed' },
        { step: 'Fix it', status: 'inProgress' },
      ],
    });
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const todo = {
      kind: 'todo',
      todos: [
        { content: 'Read the module', status: 'completed' },
        { content: 'Fix it', status: 'in_progress' },
      ],
    };
    expect(session.snapshot(100).items).toContainEqual(expect.objectContaining(todo));
    // Codex's own history has no plan: Threadgarden's journal keeps it.
    const history = await h.adapter.getSessionMessages(session.sessionId);
    const normalizer = new Normalizer();
    expect(history.flatMap((m) => normalizer.push(m).items)).toContainEqual(
      expect.objectContaining(todo),
    );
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

  it('counts cumulative and last-only reports once, including cache reads and writes', () => {
    const usage = new TurnUsage();
    const last = {
      inputTokens: 90,
      cachedInputTokens: 60,
      cacheWriteInputTokens: 10,
      outputTokens: 10,
    };
    const report = { total: { totalTokens: 100, ...last }, last };
    usage.add(report);
    usage.add({ total: { totalTokens: 100 }, last });
    usage.add(report);
    usage.add({ last });
    const extra = { inputTokens: 5, outputTokens: 5 };
    usage.add({ last: extra });
    usage.add({ last: extra });
    usage.add({
      total: { ...report.total, totalTokens: 110, inputTokens: 95, outputTokens: 15 },
      last: extra,
    });
    expect(usage.tokens).toEqual({
      input_tokens: 25,
      output_tokens: 15,
      cache_read_input_tokens: 60,
      cache_creation_input_tokens: 10,
    });
    usage.nextTurn();
    usage.add({ last: extra });
    expect(usage.tokens).toMatchObject({ input_tokens: 5, output_tokens: 5 });
  });

  it('counts the last request after a counter reset and uses the new baseline immediately', () => {
    const usage = new TurnUsage();
    const report = (total: number, last: number) =>
      usage.add({
        total: { totalTokens: total, inputTokens: total },
        last: { inputTokens: last },
      });
    report(1000, 10);
    report(30, 10);
    report(30, 10);
    report(45, 5);
    expect(usage.tokens?.input_tokens).toBe(10 + 10 + 15);
  });

  it('isolates usage when Codex starts a follow-up turn without another turn/start request', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    const turn = (id: string, total: number, last: number) => {
      c.event('turn/started', { turn: { id } });
      c.event('thread/tokenUsage/updated', {
        tokenUsage: {
          total: { totalTokens: total, inputTokens: total },
          last: { inputTokens: last },
        },
      });
      c.event('item/completed', {
        item: { type: 'agentMessage', id: id + '-reply', text: 'Done' },
      });
      c.event('turn/completed', { turn: { id, status: 'completed' } });
    };
    turn('turn-1', 100, 100);
    turn('turn-auto', 135, 35);
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const stats = new StatsCollector(0);
    stats.add(await h.adapter.getSessionMessages(session.sessionId));
    expect(stats.result().replies.map((r) => [r.id, r.inputTokens])).toEqual([
      ['turn-1', 100],
      ['turn-auto', 35],
    ]);
  });

  it("records each agent's token usage per turn, apart from the chat's own", async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    const usage = (threadId: string, turnId: string, total: number, last: number) =>
      c.event('thread/tokenUsage/updated', {
        threadId,
        turnId,
        tokenUsage: {
          total: { totalTokens: total, inputTokens: total, cachedInputTokens: 0, outputTokens: 0 },
          last: { totalTokens: last, inputTokens: last, cachedInputTokens: 0, outputTokens: 0 },
        },
      });
    c.event('turn/started', { threadId: 'thread-123', turn: { id: 'turn-1' } });
    c.event('item/completed', {
      threadId: 'thread-123',
      item: {
        id: 'spawn',
        type: 'subAgentActivity',
        kind: 'started',
        model: 'child-model',
        agentThreadId: 'child',
      },
    });
    usage('thread-123', 'turn-1', 100, 100);
    usage('child', 'child-1', 7, 7);
    usage('child', 'child-1', 10, 3);
    usage('child', 'child-1', 10, 3); // reported again: nothing new
    c.event('turn/completed', { threadId: 'child', turn: { id: 'child-1', status: 'completed' } });
    c.event('turn/started', { threadId: 'child', turn: { id: 'child-2' } });
    usage('child', 'child-2', 15, 5);
    const shown = session.snapshot(100).items.length;
    c.event('turn/completed', { threadId: 'child', turn: { id: 'child-2', status: 'completed' } });
    expect(session.snapshot(100).items).toHaveLength(shown);
    c.event('item/completed', {
      threadId: 'thread-123',
      item: { type: 'agentMessage', id: 'reply', text: 'Done' },
    });
    c.event('turn/completed', {
      threadId: 'thread-123',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const stats = new StatsCollector(0);
    stats.add(await h.adapter.getSessionMessages(session.sessionId));
    const { replies, days } = stats.result();
    expect(replies.map((r) => [r.id, r.model, r.inputTokens]).sort()).toEqual([
      ['child-1', 'child-model', 10],
      ['child-2', 'child-model', 5],
      ['turn-1', expect.any(String), 100],
    ]);
    // The agent's turns are no messages of the chat.
    expect(days.reduce((n, d) => n + d.assistantMessages, 0)).toBe(1);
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

  it('enables interactive questions and returns choices and free text by Codex id', async () => {
    const h = harness();
    const session = h.create();
    const connection = await h.running();
    expect(connection.calls.find((c) => c.method === 'thread/start')?.params.config).toEqual({
      'features.default_mode_request_user_input': true,
    });
    const questions = [
      { id: 'view', question: 'Camera?', options: [{ label: 'Follow' }, { label: 'Fixed' }] },
      { id: 'gpu', question: 'Hardware?', options: null },
    ];
    connection.event('item/tool/requestUserInput', { questions }, 70);
    await vi.waitFor(() => expect(session.status).toBe('needsYou'));
    expect(session.pendingRequests()[0]).toMatchObject({
      variant: 'question',
      input: { questions },
    });
    session.respond('codex-70', {
      decision: 'allow',
      updatedInput: { answers: { 'Camera?': 'Follow', 'Hardware?': 'Decide later' } },
    });
    await vi.waitFor(() =>
      expect(connection.replies).toContainEqual({
        id: 70,
        result: { answers: { view: { answers: ['Follow'] }, gpu: { answers: ['Decide later'] } } },
      }),
    );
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

  it('applies reasoning controls to a turn started after completion', async () => {
    const h = harness();
    const session = h.create();
    const connection = await h.running();
    await session.setEffort('high');
    connection.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    session.send({ text: 'second' });
    await vi.waitFor(() =>
      expect(connection.calls.filter((c) => c.method === 'turn/start')).toHaveLength(2),
    );
    expect(connection.calls.filter((c) => c.method === 'turn/start')[1]!.params).toMatchObject({
      effort: 'high',
      input: [{ type: 'text', text: 'second' }],
    });
    connection.event('turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await expect(session.setEffort('max')).rejects.toThrow('does not support');
  });

  it('shows reasoning summaries and tool output while the native tool is still running', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event('item/reasoning/summaryTextDelta', {
      itemId: 'reason',
      summaryIndex: 0,
      delta: 'Checking ',
    });
    c.event('item/reasoning/summaryTextDelta', {
      itemId: 'reason',
      summaryIndex: 0,
      delta: 'the result',
    });
    c.event('item/started', {
      item: { id: 'shell', type: 'commandExecution', command: 'echo hello' },
    });
    c.event('item/commandExecution/outputDelta', { itemId: 'shell', delta: 'hel' });
    c.event('item/commandExecution/outputDelta', { itemId: 'shell', delta: 'lo' });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'thinking',
          id: 'reason',
          text: 'Checking the result',
        }),
      ),
    );
    // Output deltas are batched, so "lo" can land after the reasoning text.
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'toolCall',
          toolUseId: 'shell',
          status: 'running',
          resultText: 'hello',
        }),
      ),
    );
    c.event('item/completed', {
      item: { id: 'reason', type: 'reasoning', summary: ['Checking the result'] },
    });
    c.event('item/completed', {
      item: {
        id: 'shell',
        type: 'commandExecution',
        aggregatedOutput: 'hello final',
        status: 'completed',
      },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'toolCall',
          toolUseId: 'shell',
          status: 'ok',
          resultText: 'hello final',
        }),
      ),
    );
    expect(session.snapshot(100).items.filter((item) => item.id === 'reason')).toHaveLength(1);
  });

  it('streams long output as its newest part, sent throttled rather than once per delta', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    const runtime = h.runtimes.at(-1)!;
    const sent: string[] = [];
    const push = runtime.messages.push.bind(runtime.messages);
    vi.spyOn(runtime.messages, 'push').mockImplementation((message) => {
      const block = rec((rec(rec(message).message).content as unknown[] | undefined)?.[0]);
      if (block.is_partial === true) sent.push(String(block.content));
      if (block.type === 'thinking') sent.push(String(block.thinking));
      push(message);
    });
    c.event('item/started', { item: { id: 'shell', type: 'commandExecution', command: 'yes' } });
    // 5,000 deltas, 55 KB: more than the UI keeps.
    for (let i = 0; i < 5_000; i++)
      c.event('item/commandExecution/outputDelta', {
        itemId: 'shell',
        delta: `line ${String(i).padStart(5, '0')}\n`,
      });
    for (let i = 0; i < 2_000; i++)
      c.event('item/reasoning/summaryTextDelta', { itemId: 'think', summaryIndex: 0, delta: 'x' });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          toolUseId: 'shell',
          status: 'running',
          resultText: expect.stringMatching(/line 04999\n$/),
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({ kind: 'thinking', id: 'think', text: 'x'.repeat(2_000) }),
      ),
    );
    const shown = session
      .snapshot(100)
      .items.find((item) => item.kind === 'toolCall' && item.toolUseId === 'shell');
    expect(shown).toMatchObject({ resultTruncated: false });
    const text = (shown as { resultText: string }).resultText;
    expect(text.startsWith(OUTPUT_CUT_MARKER)).toBe(true);
    expect(text.length).toBeLessThanOrEqual(RESULT_TEXT_LIMIT);
    // The first delta of each shows at once, the rest together: not 7,000 sends.
    expect(sent.length).toBeLessThan(20);
  });

  it('keeps the end of a long command output once it completes, as while it ran', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    const output = Array.from({ length: 5_000 }, (_, i) => `line ${String(i).padStart(5, '0')}\n`);
    c.event('item/completed', {
      item: {
        id: 'shell',
        type: 'commandExecution',
        command: 'yes',
        aggregatedOutput: output.join(''),
        status: 'completed',
      },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({ toolUseId: 'shell', status: 'ok' }),
      ),
    );
    const shown = session
      .snapshot(100)
      .items.find((item) => item.kind === 'toolCall' && item.toolUseId === 'shell') as {
      resultText: string;
    };
    expect(shown.resultText.startsWith(OUTPUT_CUT_MARKER)).toBe(true);
    expect(shown.resultText.endsWith('line 04999\n')).toBe(true);
    expect(shown.resultText.length).toBeLessThanOrEqual(RESULT_TEXT_LIMIT);
  });

  it('tracks a foreground command immediately and promotes one row to a stoppable terminal', async () => {
    let terminals: Rec[] = [];
    const h = harness({
      'thread/backgroundTerminals/list': () => ({ data: terminals }),
      'thread/backgroundTerminals/terminate': () => {
        terminals = [];
        return { terminated: true };
      },
    });
    const session = h.create();
    const c = await h.running();
    c.event('item/started', { item: { id: 'shell', type: 'commandExecution', command: 'watch' } });
    await vi.waitFor(() =>
      expect(session.tasks()).toMatchObject([
        { toolUseId: 'shell', description: 'watch', status: 'running', backgrounded: false },
      ]),
    );
    terminals = [{ itemId: 'shell', processId: '42', command: 'watch' }];
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() =>
      expect(session.tasks()).toMatchObject([
        { toolUseId: 'shell', status: 'running', backgrounded: true },
      ]),
    );
    expect(session.snapshot(100).items).toContainEqual(
      expect.objectContaining({
        toolUseId: 'shell',
        resultText: 'Running in the background.',
        status: 'ok',
      }),
    );
    await session.stopTask(session.tasks()[0]!.taskId);
    expect(c.calls).toContainEqual({
      method: 'thread/backgroundTerminals/terminate',
      params: { threadId: 'thread-123', processId: '42' },
    });
    await vi.waitFor(() => expect(session.tasks()[0]?.status).toBe('stopped'));
  });

  it('settles a missing command end when a confirmed terminal disappears mid-turn', async () => {
    let terminals: Rec[] = [];
    const h = harness({ 'thread/backgroundTerminals/list': () => ({ data: terminals }) });
    const session = h.create();
    const c = await h.running();
    c.event('item/started', { item: { id: 'shell', type: 'commandExecution', command: 'watch' } });
    const refresh = (id: string) =>
      c.event('item/completed', {
        item: { id, type: 'collabAgentToolCall', tool: 'wait' },
      });
    terminals = [{ itemId: 'shell', processId: '42', command: 'watch' }];
    refresh('poll-1');
    await vi.waitFor(() => expect(session.tasks()[0]?.backgrounded).toBe(true));
    terminals = [];
    refresh('poll-2');
    await vi.waitFor(() =>
      expect(session.tasks()[0]).toMatchObject({
        status: 'unknown',
        endedAt: expect.any(Number),
      }),
    );
    expect(session.snapshot(100).items).toContainEqual(
      expect.objectContaining({ toolUseId: 'shell', status: 'error' }),
    );
    expect(session.status).toBe('working');
  });

  it('takes the real end of a command that came after its terminal was gone', async () => {
    let terminals: Rec[] = [];
    const h = harness({ 'thread/backgroundTerminals/list': () => ({ data: terminals }) });
    const session = h.create();
    const c = await h.running();
    c.event('item/started', { item: { id: 'shell', type: 'commandExecution', command: 'watch' } });
    const refresh = (id: string) =>
      c.event('item/completed', { item: { id, type: 'collabAgentToolCall', tool: 'wait' } });
    terminals = [{ itemId: 'shell', processId: '42', command: 'watch' }];
    refresh('poll-1');
    await vi.waitFor(() => expect(session.tasks()[0]?.backgrounded).toBe(true));
    terminals = [];
    refresh('poll-2');
    await vi.waitFor(() => expect(session.tasks()[0]?.status).toBe('unknown'));
    c.event('item/completed', {
      item: {
        id: 'shell',
        type: 'commandExecution',
        command: 'watch',
        aggregatedOutput: 'all good',
        status: 'completed',
      },
    });
    await vi.waitFor(() => expect(session.tasks()[0]?.status).toBe('completed'));
    const rows = session
      .snapshot(100)
      .items.filter((item) => item.kind === 'toolCall' && item.toolUseId === 'shell');
    expect(rows).toMatchObject([{ resultText: 'all good', status: 'ok' }]);
  });

  it('says Stopped, not a missing result, for a terminal stopped mid-turn', async () => {
    let terminals: Rec[] = [];
    const h = harness({
      'thread/backgroundTerminals/list': () => ({ data: terminals }),
      'thread/backgroundTerminals/terminate': () => {
        terminals = [];
        return { terminated: true };
      },
    });
    const session = h.create();
    const c = await h.running();
    c.event('item/started', { item: { id: 'shell', type: 'commandExecution', command: 'watch' } });
    terminals = [{ itemId: 'shell', processId: '42', command: 'watch' }];
    c.event('item/completed', {
      item: { id: 'poll-1', type: 'collabAgentToolCall', tool: 'wait' },
    });
    await vi.waitFor(() => expect(session.tasks()[0]?.backgrounded).toBe(true));
    await session.stopTask(session.tasks()[0]!.taskId);
    await vi.waitFor(() => expect(session.tasks()[0]?.status).toBe('stopped'));
    expect(session.snapshot(100).items).toContainEqual(
      expect.objectContaining({ toolUseId: 'shell', resultText: 'Stopped' }),
    );
  });

  it('forgets the text of items a turn left unfinished, after showing its last state', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    const runtime = h.runtimes.at(-1)!;
    const partials = () => (runtime as unknown as { partials: Map<string, unknown> }).partials;
    c.event('item/started', { item: { id: 'shell', type: 'commandExecution', command: 'sleep' } });
    c.event('item/commandExecution/outputDelta', { itemId: 'shell', delta: 'first ' });
    c.event('item/commandExecution/outputDelta', { itemId: 'shell', delta: 'second' });
    c.event('item/started', { item: { id: 'silent', type: 'commandExecution', command: 'sleep' } });
    c.event('item/reasoning/summaryTextDelta', { itemId: 'think', delta: 'pondering' });
    expect(partials().size).toBe(2);
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    expect(partials().size).toBe(0);
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(session.snapshot(100).items).toContainEqual(
      expect.objectContaining({ toolUseId: 'shell', resultText: 'first second', status: 'error' }),
    );
    expect(session.snapshot(100).items).toContainEqual(
      expect.objectContaining({ toolUseId: 'silent', resultText: 'Stopped', status: 'error' }),
    );
    expect(session.tasks().map((t) => t.status)).toEqual(['stopped', 'stopped']);
  });

  it('nests early child and grandchild content beneath their native spawn calls without ending the main turn', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event('item/started', {
      threadId: 'thread-123',
      item: { id: 'spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: [] },
    });
    c.event('thread/started', { thread: { id: 'child', parentThreadId: 'thread-123' } });
    c.event('item/agentMessage/delta', {
      threadId: 'child',
      turnId: 'child-turn',
      itemId: 'child-reply',
      delta: 'child live',
    });
    c.event('item/completed', {
      threadId: 'thread-123',
      item: {
        id: 'spawn',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        receiverThreadIds: ['child'],
      },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'child live',
          parentToolUseId: 'spawn',
          streaming: true,
        }),
      ),
    );
    c.event('item/completed', {
      threadId: 'child',
      item: { id: 'child-reply', type: 'agentMessage', text: 'child final' },
    });
    c.event('item/completed', {
      threadId: 'child',
      item: {
        id: 'nested-spawn',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        receiverThreadIds: ['grandchild'],
      },
    });
    c.event('item/completed', {
      threadId: 'grandchild',
      item: { id: 'grandchild-reply', type: 'agentMessage', text: 'nested final' },
    });
    c.event('turn/completed', {
      threadId: 'child',
      turn: { id: 'child-turn', status: 'completed' },
    });
    c.event('turn/completed', {
      threadId: 'grandchild',
      turn: { id: 'nested-turn', status: 'completed' },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'nested final',
          // A child's ids carry its thread, its calls' ids too.
          parentToolUseId: 'child:nested-spawn',
        }),
      ),
    );
    expect(session.status).toBe('working');
    expect(session.snapshot(100).items.filter((item) => item.kind === 'result')).toHaveLength(0);
    const history = await h.adapter.getSessionMessages(session.sessionId);
    expect(history).toContainEqual(
      expect.objectContaining({
        uuid: 'child:child-reply',
        parent_tool_use_id: 'spawn',
        parent_agent_id: 'child',
      }),
    );
  });

  it("keeps the chat's own newest turn as the idle checkpoint when a child agent starts one", async () => {
    const h = harness();
    h.create();
    const c = await h.running();
    const runtime = h.runtimes.at(-1)!;
    c.event('turn/started', { threadId: 'thread-123', turn: { id: 'turn-1' } });
    c.event('item/completed', {
      threadId: 'thread-123',
      item: { id: 'spawn', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child' },
    });
    expect(runtime.historyInfo()?.lastTurnId).toBe('turn-1');
    c.event('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
    expect(runtime.historyInfo()?.lastTurnId).toBe('turn-1');
    c.event('turn/started', { threadId: 'thread-123', turn: { id: 'turn-2' } });
    expect(runtime.historyInfo()?.lastTurnId).toBe('turn-2');
  });

  it.each([true, false])(
    'shows one notice for both child end events (child first: %s)',
    async (childFirst) => {
      const h = harness();
      const session = h.create();
      const c = await h.running();
      const activity = (kind: string) =>
        c.event('item/completed', {
          item: { id: kind, type: 'subAgentActivity', kind, agentThreadId: 'child' },
        });
      const end = () =>
        c.event('turn/completed', {
          threadId: 'child',
          turn: { id: 'child-1', status: 'completed' },
        });
      activity('started');
      if (childFirst) end();
      activity('completed');
      if (!childFirst) end();
      c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      await vi.waitFor(() => expect(session.status).toBe('idle'));
      const items = session.snapshot(100).items;
      expect(
        items.filter((i) => i.kind === 'system' && i.text.startsWith('Task completed')),
      ).toHaveLength(1);
      expect(items).toContainEqual(expect.objectContaining({ toolUseId: 'started', status: 'ok' }));
    },
  );

  it('maps modern sub-agent activity to its child conversation and completes the original call', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event('item/completed', {
      threadId: 'thread-123',
      item: {
        id: 'native-spawn',
        type: 'subAgentActivity',
        kind: 'started',
        model: 'child-model',
        agentThreadId: 'child',
        agentPath: '/root/child',
      },
    });
    c.event('item/completed', {
      threadId: 'thread-123',
      item: { id: 'shared', type: 'agentMessage', text: 'parent note' },
    });
    c.event('item/completed', {
      threadId: 'child',
      item: { id: 'child-text', type: 'agentMessage', text: 'child done' },
    });
    // Codex may reuse an item id in another thread: the child's must not replace the chat's.
    c.event('item/completed', {
      threadId: 'child',
      item: { id: 'shared', type: 'agentMessage', text: 'child note' },
    });
    c.event('item/started', {
      threadId: 'child',
      item: { id: 'child-command', type: 'commandExecution', command: 'sleep' },
    });
    c.event('item/completed', {
      threadId: 'thread-123',
      item: {
        id: 'native-finished',
        type: 'subAgentActivity',
        kind: 'completed',
        agentThreadId: 'child',
        agentPath: '/root/child',
      },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'child done',
          parentToolUseId: 'native-spawn',
        }),
      ),
    );
    expect(session.snapshot(100).items).toContainEqual(
      expect.objectContaining({
        kind: 'toolCall',
        toolUseId: 'native-spawn',
        name: 'Agent',
        status: 'ok',
      }),
    );
    expect(session.snapshot(100).items).toContainEqual(
      expect.objectContaining({
        toolUseId: 'child:child-command',
        parentToolUseId: 'native-spawn',
        status: 'error',
      }),
    );
    const messages = await h.adapter.getSessionMessages(session.sessionId);
    expect(messages).toContainEqual(
      expect.objectContaining({
        uuid: 'child:child-text',
        message: expect.objectContaining({ model: 'child-model' }),
      }),
    );
    expect(JSON.stringify(messages)).toContain('parent note');
    expect(JSON.stringify(messages)).toContain('child note');
    // The call's end names the child thread, which the Timeline reads on demand.
    expect(messages).toContainEqual(
      expect.objectContaining({
        uuid: 'native-spawn-result',
        tool_use_result: { agentId: 'child' },
      }),
    );
    expect(session.tasks()).toContainEqual(
      expect.objectContaining({
        taskId: 'codex-agent-child',
        toolUseId: 'native-spawn',
        status: 'completed',
        model: 'child-model',
      }),
    );
    expect(session.snapshot(100).items.some((item) => item.kind === 'unknown')).toBe(false);
    c.event('item/completed', {
      item: {
        id: 'known-interaction',
        type: 'subAgentActivity',
        kind: 'interacted',
        agentThreadId: 'child',
        agentPath: '/root/child',
      },
    });
    c.event('item/completed', {
      threadId: 'child',
      item: { id: 'known-child-followup', type: 'agentMessage', text: 'continued child' },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'continued child',
          parentToolUseId: 'native-spawn',
        }),
      ),
    );
    expect(session.tasks()).toContainEqual(
      expect.objectContaining({
        taskId: 'codex-agent-child',
        toolUseId: 'native-spawn',
        status: 'running',
      }),
    );
    expect(
      session
        .snapshot(100)
        .items.some((item) => item.kind === 'toolCall' && item.toolUseId === 'known-interaction'),
    ).toBe(false);
  });

  it('keeps the main turn idle when a background child continues speaking', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event('item/completed', {
      threadId: 'thread-123',
      item: {
        id: 'spawn-idle',
        type: 'subAgentActivity',
        kind: 'started',
        model: 'child-model',
        agentThreadId: 'child',
        agentPath: '/root/child',
      },
    });
    c.event('turn/completed', {
      threadId: 'thread-123',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    c.event('item/completed', {
      threadId: 'child',
      turnId: 'child-turn',
      item: { id: 'background-text', type: 'agentMessage', text: 'still working' },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'still working',
          parentToolUseId: 'spawn-idle',
        }),
      ),
    );
    expect(session.status).toBe('idle');
    expect(session.header.model).toBe('codex:test-model');
    expect(session.tasks()).toContainEqual(
      expect.objectContaining({
        taskId: 'codex-agent-child',
        status: 'running',
        model: 'child-model',
      }),
    );
  });

  it('resolves approval lifetimes per native thread while background children continue', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event(
      'item/commandExecution/requestApproval',
      { threadId: 'thread-123', itemId: 'main-command' },
      91,
    );
    c.event(
      'item/commandExecution/requestApproval',
      { threadId: 'child', itemId: 'child-command' },
      92,
    );
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(2));
    c.event('turn/completed', {
      threadId: 'child',
      turn: { id: 'child-turn', status: 'completed' },
    });
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
    expect(session.pendingRequests()[0]).toMatchObject({ requestId: 'codex-91' });
    session.respond('codex-91', { decision: 'allow' });
    await vi.waitFor(() =>
      expect(c.replies).toContainEqual({ id: 91, result: { decision: 'accept' } }),
    );
    c.event(
      'item/commandExecution/requestApproval',
      { threadId: 'child', itemId: 'next-child-command' },
      93,
    );
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
    c.event('turn/completed', {
      threadId: 'thread-123',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.pendingRequests()[0]).toMatchObject({ requestId: 'codex-93' });
    session.respond('codex-93', { decision: 'allow' });
    await vi.waitFor(() =>
      expect(c.replies).toContainEqual({ id: 93, result: { decision: 'accept' } }),
    );
  });

  it('routes an existing child first observed through interaction after native resume', async () => {
    const h = harness();
    const id = 'codex-00000000-0000-4000-8000-000000000002';
    h.codex.store.save({
      id,
      threadId: 'thread-123',
      cwd: dir,
      createdAt: 1,
      updatedAt: 1,
      model: 'codex:test-model',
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
    const c = h.connections.at(-1)!;
    await vi.waitFor(() =>
      expect(c.calls.some((call) => call.method === 'thread/resume')).toBe(true),
    );
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    c.event('item/completed', {
      threadId: 'thread-123',
      item: {
        id: 'existing-interaction',
        type: 'subAgentActivity',
        kind: 'interacted',
        agentThreadId: 'existing-child',
        agentPath: '/root/existing',
      },
    });
    c.event('item/completed', {
      threadId: 'existing-child',
      item: { id: 'resumed-child-reply', type: 'agentMessage', text: 'existing child reply' },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(100).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'existing child reply',
          parentToolUseId: 'existing-interaction',
        }),
      ),
    );
    expect(session.snapshot(100).items).toContainEqual(
      expect.objectContaining({
        kind: 'toolCall',
        name: 'Agent',
        toolUseId: 'existing-interaction',
      }),
    );
    expect(session.status).toBe('idle');
    expect(session.tasks()).toContainEqual(
      expect.objectContaining({
        taskId: 'codex-agent-existing-child',
        toolUseId: 'existing-interaction',
        status: 'running',
      }),
    );
    expect(c.calls.some((call) => call.method === 'thread/read')).toBe(false);
  });

  it('continues routing sequential children after the bounded live registry fills', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    for (let i = 0; i < 129; i++) {
      c.event('item/completed', {
        item: {
          id: `spawn-${i}`,
          type: 'subAgentActivity',
          kind: 'started',
          agentThreadId: `child-${i}`,
          agentPath: `/root/child-${i}`,
        },
      });
      c.event('item/completed', {
        threadId: `child-${i}`,
        item: { id: `reply-${i}`, type: 'agentMessage', text: `reply ${i}` },
      });
      c.event('item/completed', {
        item: {
          id: `completed-${i}`,
          type: 'subAgentActivity',
          kind: 'completed',
          agentThreadId: `child-${i}`,
        },
      });
    }
    await vi.waitFor(() =>
      expect(session.snapshot(1000).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'reply 128',
          parentToolUseId: 'spawn-128',
        }),
      ),
    );
    c.event('item/completed', {
      item: {
        id: 'reactivated-child',
        type: 'subAgentActivity',
        kind: 'interacted',
        agentThreadId: 'child-0',
        agentPath: '/root/child-0',
      },
    });
    c.event('item/completed', {
      threadId: 'child-0',
      item: { id: 'reactivated-reply', type: 'agentMessage', text: 'reactivated child' },
    });
    await vi.waitFor(() =>
      expect(session.snapshot(1000).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'reactivated child',
          parentToolUseId: 'reactivated-child',
        }),
      ),
    );
  });

  it('explains when too many active children prevent live output routing', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    for (let i = 0; i < 129; i++)
      c.event('item/completed', {
        item: {
          id: `spawn-${i}`,
          type: 'subAgentActivity',
          kind: 'started',
          agentThreadId: `active-child-${i}`,
        },
      });
    await vi.waitFor(() =>
      expect(session.snapshot(1000).items).toContainEqual(
        expect.objectContaining({
          kind: 'system',
          level: 'warning',
          text: expect.stringContaining('128 active Codex agents'),
        }),
      ),
    );
  });

  it('recycles completed legacy child turns and restarts their task only when another turn begins', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    for (let i = 0; i < 129; i++) {
      c.event('item/completed', {
        item: {
          id: `legacy-${i}`,
          type: 'collabAgentToolCall',
          tool: 'spawnAgent',
          receiverThreadIds: [`legacy-child-${i}`],
        },
      });
      c.event('turn/started', { threadId: `legacy-child-${i}`, turn: { id: `child-turn-${i}` } });
      c.event('item/completed', {
        threadId: `legacy-child-${i}`,
        item: { id: `legacy-reply-${i}`, type: 'agentMessage', text: `legacy reply ${i}` },
      });
      c.event('turn/completed', {
        threadId: `legacy-child-${i}`,
        turn: { id: `child-turn-${i}`, status: 'completed' },
      });
    }
    await vi.waitFor(() =>
      expect(session.snapshot(1000).items).toContainEqual(
        expect.objectContaining({
          kind: 'assistantText',
          markdown: 'legacy reply 128',
          parentToolUseId: 'legacy-128',
        }),
      ),
    );
    expect(
      session.snapshot(1000).tasks.find((task) => task.taskId === 'codex-agent-legacy-child-128')
        ?.status,
    ).toBe('completed');
    c.event('turn/started', { threadId: 'legacy-child-128', turn: { id: 'followup-turn' } });
    await vi.waitFor(() =>
      expect(
        session.snapshot(1000).tasks.find((task) => task.taskId === 'codex-agent-legacy-child-128')
          ?.status,
      ).toBe('running'),
    );
  });

  it('keeps slash commands queued for native command handling after the active turn', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    session.send({ text: '/compact' });
    session.send({ text: 'after command' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(c.calls.filter((call) => call.method === 'turn/steer')).toHaveLength(0);
    expect(session.queued().map((m) => m.text)).toEqual(['/compact', 'after command']);
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() =>
      expect(c.calls.some((call) => call.method === 'thread/compact/start')).toBe(true),
    );
    c.event('turn/started', { turn: { id: 'native-compact' } });
    session.send({ text: 'during compaction' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(c.calls.filter((call) => call.method === 'turn/steer')).toHaveLength(0);
    expect(session.queued().map((m) => m.text)).toEqual(['after command', 'during compaction']);
    c.event('turn/completed', { turn: { id: 'native-compact', status: 'completed' } });
    await vi.waitFor(() =>
      expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2),
    );
    await vi.waitFor(() =>
      expect(c.calls.filter((call) => call.method === 'turn/steer')).toHaveLength(1),
    );
    expect(c.calls.find((call) => call.method === 'turn/steer')?.params).toMatchObject({
      expectedTurnId: 'turn-2',
      input: [{ type: 'text', text: 'during compaction', text_elements: [] }],
    });
  });

  /** A harness whose `turn/steer` waits for the test to answer it. */
  const steering = async (
    deps: Partial<LiveSessionDeps> = {},
    timing: Partial<CodexTiming> = {},
  ) => {
    const returned: string[] = [];
    const h = harness();
    h.codex.timing = { ...CODEX_TIMING, unreadSteerMs: 50, ...timing };
    const session = h.create('default', {
      onReturned: (_id, messages) => returned.push(...messages.map((m) => m.text)),
      ...deps,
    });
    const c = await h.running();
    const original = vi.mocked(c.client.request).getMockImplementation()!;
    const answers: { resolve: (value: Rec) => void; reject: (error: Error) => void }[] = [];
    vi.spyOn(c.client, 'request').mockImplementation((method, params) =>
      method === 'turn/steer'
        ? new Promise<Rec>((resolve, reject) => {
            c.calls.push({ method, params });
            answers.push({ resolve, reject });
          })
        : original(method, params),
    );
    const steered = () => c.calls.filter((call) => call.method === 'turn/steer');
    const users = (text: string) =>
      session.snapshot(100).items.filter((item) => item.kind === 'user' && item.text === text);
    return { h, session, c, answers, steered, users, returned };
  };

  it('steers active turns and counts a message delivered once Codex accepts it', async () => {
    const { session, c, answers, steered, users, returned } = await steering();
    session.send({ text: 'second' });
    await vi.waitFor(() => expect(steered()).toHaveLength(1));
    // In flight: still listed, marked as on its way, so it can't be taken back.
    await vi.waitFor(() =>
      expect(session.queued()).toEqual([
        expect.objectContaining({ text: 'second', delivering: true }),
      ]),
    );
    await expect(session.withdraw(session.queued()[0]!.id)).rejects.toMatchObject({
      code: 'NOT_QUEUED',
    });
    expect(steered()[0]?.params).toMatchObject({
      threadId: 'thread-123',
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: 'second', text_elements: [] }],
    });
    answers[0]!.resolve({ turnId: 'turn-1' });
    await vi.waitFor(() => expect(session.queued()).toEqual([]));
    expect(users('second')).toHaveLength(1);
    // A late echo, then the turn ending, change nothing: it was delivered.
    c.event('item/started', {
      item: {
        type: 'userMessage',
        id: 'native-user',
        clientId: steered()[0]?.params.clientUserMessageId,
      },
    });
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(users('second')).toHaveLength(1);
    expect(returned).toEqual([]);
    expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
  });

  it("shows a steered message from Codex's echo, by its text when the echo has no id", async () => {
    const { session, c, answers, users } = await steering();
    session.send({ text: 'echoed without an id' });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    c.event('item/started', {
      item: {
        type: 'userMessage',
        id: 'native-user',
        content: [{ type: 'text', text: 'echoed without an id' }],
      },
    });
    await vi.waitFor(() => expect(session.queued()).toEqual([]));
    answers[0]!.resolve({ turnId: 'turn-1' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(users('echoed without an id')).toHaveLength(1);
  });

  it.each([
    ['after its turn ended', true],
    ['before its turn ended without reading it', false],
  ])(
    'sends an accepted message again in a turn of its own when Codex answered %s',
    async (_when, answerLate) => {
      const { session, c, answers, users, returned } = await steering();
      session.send({ text: 'unread' });
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      if (!answerLate) {
        answers[0]!.resolve({ turnId: 'turn-1' });
        await vi.waitFor(() => expect(session.queued()).toEqual([]));
      }
      // No echo: the model never read it in this turn.
      c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
      if (answerLate) answers[0]!.resolve({ turnId: 'turn-1' });
      await vi.waitFor(() =>
        expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2),
      );
      expect(c.calls.filter((call) => call.method === 'turn/start')[1]?.params).toMatchObject({
        input: [{ type: 'text', text: 'unread', text_elements: [] }],
        clientUserMessageId: c.calls.find((call) => call.method === 'turn/steer')?.params
          .clientUserMessageId,
      });
      expect(session.status).toBe('working');
      c.event('turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
      await vi.waitFor(() => expect(session.status).toBe('idle'));
      expect(users('unread')).toHaveLength(1);
      expect(returned).toEqual([]);
    },
  );

  it('leaves an unread accepted message to a turn Codex starts for it by itself', async () => {
    const { session, c, answers, steered, users } = await steering({}, { unreadSteerMs: 100 });
    session.send({ text: 'carried' });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]!.resolve({ turnId: 'turn-1' });
    await vi.waitFor(() => expect(session.queued()).toEqual([]));
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    c.event('turn/started', { turn: { id: 'turn-auto' } });
    c.event('item/started', {
      item: { type: 'userMessage', id: 'echo', clientId: steered()[0]?.params.clientUserMessageId },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    c.event('turn/completed', { turn: { id: 'turn-auto', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
    expect(users('carried')).toHaveLength(1);
  });

  it("does not take an echo carrying another message's id for a pending one with the same text", async () => {
    const { session, c, answers, users, returned } = await steering();
    session.send({ text: 'same words' });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    c.event('item/started', {
      item: {
        type: 'userMessage',
        id: 'other',
        clientId: 'someone-elses-id',
        content: [{ type: 'text', text: 'same words' }],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.queued().map((m) => m.text)).toEqual(['same words']);
    answers[0]!.reject(new CodexRpcError('input too large', -32602));
    await vi.waitFor(() => expect(returned).toEqual(['same words']));
    expect(users('same words')).toHaveLength(0);
  });

  it('shows an unconfirmed steered message with a note, neither given back nor sent again', async () => {
    const { session, c, answers, steered, users, returned } = await steering();
    session.send({ text: 'uncertain' });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]!.reject(new Error('Codex turn/steer timed out'));
    await vi.waitFor(() => expect(session.queued()).toEqual([]));
    expect(users('uncertain')).toHaveLength(1);
    expect(JSON.stringify(session.snapshot(100).items)).toContain('did not confirm');
    expect(session.status).toBe('working');
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(returned).toEqual([]);
    expect(steered()).toHaveLength(1);
    expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
  });

  it('gives back a steered message Codex refused', async () => {
    const { session, answers, users, returned } = await steering();
    session.send({ text: 'refused' });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]!.reject(new CodexRpcError('input too large', -32602));
    await vi.waitFor(() => expect(returned).toEqual(['refused']));
    expect(users('refused')).toHaveLength(0);
  });

  it('keeps a message sent after an effort change for its own turn, where it can still be taken back', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    await session.setEffort('high');
    session.send({ text: 'take it back' });
    session.send({ text: 'at high effort' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(c.calls.some((call) => call.method === 'turn/steer')).toBe(false);
    expect(session.queued().map((m) => m.text)).toEqual(['take it back', 'at high effort']);
    await expect(session.withdraw(session.queued()[0]!.id)).resolves.toMatchObject({
      text: 'take it back',
    });
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() =>
      expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2),
    );
    expect(c.calls.filter((call) => call.method === 'turn/start')[1]?.params).toMatchObject({
      effort: 'high',
      input: [{ type: 'text', text: 'at high effort', text_elements: [] }],
    });
    // The new turn runs at the new effort: later messages steer into it again.
    session.send({ text: 'steered' });
    await vi.waitFor(() => expect(c.calls.some((call) => call.method === 'turn/steer')).toBe(true));
  });

  it('retries a rejected steering precondition once in the next turn without duplicating input', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    const original = vi.mocked(c.client.request).getMockImplementation()!;
    vi.spyOn(c.client, 'request').mockImplementation(async (method, params) => {
      if (method === 'turn/steer') {
        c.calls.push({ method, params });
        c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
        throw new CodexRpcError('no active turn to steer', -32600);
      }
      return original(method, params);
    });
    session.send({ text: 'race' });
    await vi.waitFor(() =>
      expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2),
    );
    await vi.waitFor(() => expect(session.queued()).toEqual([]));
    expect(c.calls.filter((call) => call.method === 'turn/steer')).toHaveLength(1);
    expect(c.calls.filter((call) => call.method === 'turn/start')[1]?.params.input).toEqual([
      { type: 'text', text: 'race', text_elements: [] },
    ]);
    expect(
      session.snapshot(100).items.filter((item) => item.kind === 'user' && item.text === 'race'),
    ).toHaveLength(1);
  });

  it('puts a message the turn could not take back in the queue, where it can be taken back', async () => {
    const { session, answers } = await steering();
    session.send({ text: 'back in line' });
    await vi.waitFor(() => expect(session.queued()[0]?.delivering).toBe(true));
    answers[0]!.reject(new CodexRpcError('no active turn to steer', -32600));
    await vi.waitFor(() => expect(session.queued()[0]?.delivering).toBeUndefined());
    await expect(session.withdraw(session.queued()[0]!.id)).resolves.toMatchObject({
      text: 'back in line',
    });
  });

  it('Stop interrupts at once, without waiting for an in-flight steer, and settles it after', async () => {
    const { session, c, answers, steered, returned } = await steering();
    session.send({ text: 'in flight' });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    session.send({ text: 'unsent' });
    // The steer is never answered before Stop is done.
    await session.interrupt();
    expect(c.calls.find((call) => call.method === 'turn/interrupt')?.params.turnId).toBe('turn-1');
    await vi.waitFor(() => expect(returned).toEqual(['unsent']));
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    // Codex refuses it now that its turn is over: it is given back, not sent to a new turn.
    answers[0]!.reject(new CodexRpcError('no active turn to steer', -32600));
    await vi.waitFor(() => expect(returned).toEqual(['unsent', 'in flight']));
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
    expect(steered()).toHaveLength(1);
  });

  it('says so when Codex accepted a message but Stop ended its turn before it was read', async () => {
    const { session, c, answers, users, returned } = await steering();
    session.send({ text: 'too late' });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await session.interrupt();
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    answers[0]!.resolve({ turnId: 'turn-1' });
    await vi.waitFor(() =>
      expect(JSON.stringify(session.snapshot(100).items)).toContain('stopped before reading'),
    );
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(users('too late')).toHaveLength(1);
    expect(returned).toEqual([]);
    expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
  });

  it('steers messages sent during initialization once the first turn is active', async () => {
    const h = harness();
    const session = h.create();
    expect(session.send({ text: 'arrived during startup' })).toEqual({ queued: true });
    const c = await h.running();
    await vi.waitFor(() => expect(c.calls.some((call) => call.method === 'turn/steer')).toBe(true));
    expect(c.calls.find((call) => call.method === 'turn/steer')?.params.expectedTurnId).toBe(
      'turn-1',
    );
    c.event('item/started', {
      item: {
        type: 'userMessage',
        id: 'startup-user',
        clientId: c.calls.find((call) => call.method === 'turn/steer')?.params.clientUserMessageId,
      },
    });
    await vi.waitFor(() => expect(session.queued()).toEqual([]));
    expect(c.calls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
  });

  it('does not reapply the previous model’s effort after a paused model change', async () => {
    // The config returned by resume can still name an effort the new model lacks.
    const h = harness({
      'thread/resume': {
        thread: { id: 'thread-123' },
        model: 'test-model',
        reasoningEffort: 'xhigh',
      },
    });
    const id = 'codex-00000000-0000-4000-8000-000000000002';
    h.codex.store.save({
      id,
      threadId: 'thread-123',
      cwd: dir,
      home: dir,
      createdAt: 1,
      updatedAt: 1,
      model: 'codex:deep',
      effort: 'xhigh',
    });
    const session = LiveSession.resume(id, dir, {
      adapter: h.adapter,
      registry: new MemoryRegistry(),
      model: 'codex:test-model',
      env: {},
      claudePath: '',
      now: Date.now,
      emit: () => {},
      onError: () => {},
    });
    sessions.push(session);
    session.send({ text: 'Continue' });
    const c = await h.running();
    const turn = c.calls.find((call) => call.method === 'turn/start')!.params;
    expect(turn.effort).toBeUndefined();
    expect(turn).toMatchObject({
      collaborationMode: { settings: { model: 'test-model', reasoning_effort: null } },
    });
    expect(session.header).toMatchObject({ effort: '', effortState: 'default' });
    expect(h.codex.store.read(id)?.effort).toBeUndefined();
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

describe('Codex /review', () => {
  const started = { turn: { id: 'review-root' } };
  const complete = { turn: { id: 'turn-1', status: 'completed' } };
  const finished = { turn: { id: 'review-root', status: 'completed' } };

  it('can open with a review and applies the full permission policy before starting', async () => {
    const h = harness({ 'review/start': started });
    const session = h.create('plan', {}, '/review');
    const c = h.connections[0]!;
    await vi.waitFor(() => expect(c.calls.some((x) => x.method === 'review/start')).toBe(true));
    expect(
      c.calls.filter((x) =>
        ['turn/start', 'thread/settings/update', 'review/start'].includes(x.method),
      ),
    ).toMatchObject([
      {
        method: 'thread/settings/update',
        params: {
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
          collaborationMode: { mode: 'plan' },
        },
      },
      { method: 'review/start' },
    ]);
    expect(h.codex.store.read(session.sessionId)?.firstPrompt).toBe('/review');
  });

  it('waits for its turn, keeps follow-ups out of the reviewer, and allows steering again afterwards', async () => {
    const h = harness({ 'review/start': started });
    const session = h.create();
    const c = await h.running();
    session.send({ text: '/review' });
    session.send({ text: 'fix findings' });
    expect(session.queued().map((m) => m.text)).toEqual(['/review', 'fix findings']);
    expect(c.calls.some((x) => x.method === 'review/start')).toBe(false);
    c.event('turn/completed', complete);
    await vi.waitFor(() =>
      expect(c.calls.find((x) => x.method === 'review/start')?.params).toEqual({
        threadId: 'thread-123',
        delivery: 'inline',
        target: { type: 'uncommittedChanges' },
      }),
    );
    c.event('turn/started', { turn: { id: 'review-worker', rootTurnId: 'review-root' } });
    await vi.waitFor(() => expect(session.queued().map((m) => m.text)).toEqual(['fix findings']));
    expect(c.calls.some((x) => x.method === 'turn/steer')).toBe(false);
    c.event('turn/completed', finished);
    await vi.waitFor(() =>
      expect(c.calls.filter((x) => x.method === 'turn/start')[1]?.params.input).toEqual([
        { type: 'text', text: 'fix findings', text_elements: [] },
      ]),
    );
    session.send({ text: 'only the first' });
    await vi.waitFor(() =>
      expect(c.calls.find((x) => x.method === 'turn/steer')?.params.expectedTurnId).toBe('turn-2'),
    );
  });

  it.each([
    ['/review --base origin/main', { type: 'baseBranch', branch: 'origin/main' }],
    ['/review --commit 0abf123', { type: 'commit', sha: '0abf123' }],
    [
      '/review  Focus on\nerror handling ',
      { type: 'custom', instructions: 'Focus on\nerror handling' },
    ],
  ] as const)('starts %s inline and interrupts the active review turn', async (text, target) => {
    const h = harness({ 'review/start': started });
    const session = h.create();
    const c = await h.running();
    c.event('turn/completed', complete);
    session.send({ text });
    await vi.waitFor(() =>
      expect(c.calls.find((x) => x.method === 'review/start')?.params.target).toEqual(target),
    );
    c.event('turn/started', { turn: { id: 'review-worker', rootTurnId: 'review-root' } });
    await session.interrupt();
    expect(c.calls.find((x) => x.method === 'turn/interrupt')?.params.turnId).toBe('review-worker');
    c.event('item/completed', {
      item: { id: 'exit', type: 'exitedReviewMode', review: 'No response.' },
    });
    c.event('item/completed', {
      item: { id: 'note', type: 'agentMessage', text: 'Review interrupted.' },
    });
    c.event('turn/completed', { turn: { id: 'review-root', status: 'interrupted' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(session.snapshot(100).items.filter((i) => i.kind === 'assistantText')).toMatchObject([
      { markdown: 'Review interrupted.' },
    ]);
  });

  it('shows review markdown once, live and restored, including a server that echoes the result', async () => {
    const thread = { id: '11111111-2222-4333-8444-555555555555', historyMode: 'paginated' };
    const review = '**P1** Handle missing files';
    const entered = { id: 'enter', type: 'enteredReviewMode', review: 'current changes' };
    const exited = { id: 'exit', type: 'exitedReviewMode', review };
    const echo = { id: 'echo', type: 'agentMessage', text: review };
    const h = harness({
      'thread/start': { thread, model: 'test-model' },
      'thread/read': { thread },
      'thread/fork': { thread: { ...thread, id: '22222222-2222-4333-8444-555555555555' } },
      'review/start': started,
      'thread/turns/list': {
        data: [
          { ...finished.turn, items: [entered, exited, echo] },
          {
            id: 'worker',
            rootTurnId: 'review-root',
            status: 'interrupted',
            items: [
              {
                id: 'prompt',
                type: 'userMessage',
                content: [{ type: 'text', text: 'generated review prompt' }],
              },
            ],
          },
        ],
      },
    });
    const session = h.create();
    const c = await h.running();
    c.event('turn/completed', complete);
    session.send({ text: '/review' });
    await vi.waitFor(() => expect(c.calls.some((x) => x.method === 'review/start')).toBe(true));
    c.event('item/completed', { item: entered });
    c.event('turn/started', { turn: { id: 'worker', rootTurnId: 'review-root' } });
    c.event('item/started', { item: exited });
    c.event('item/completed', { item: exited });
    const answers = () => session.snapshot(100).items.filter((i) => i.kind === 'assistantText');
    await vi.waitFor(() => expect(answers()).toMatchObject([{ markdown: review }]));
    c.event('item/completed', { item: echo });
    c.event('turn/completed', finished);
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(answers()).toHaveLength(1);
    const saved = await h.adapter.getSessionMessages(session.sessionId);
    expect(saved.filter((m) => m.type === 'assistant')).toMatchObject([
      { uuid: 'exit', message: { content: [{ type: 'text', text: review }] } },
    ]);
    expect(saved.some((m) => ['prompt', 'worker-result', 'echo'].includes(m.uuid))).toBe(false);
    expect(saved.filter((m) => m.type === 'user')).toHaveLength(2);
    // Both the command and its user row fork through the native review reply.
    await h.adapter.forkSession(session.sessionId, {
      upToMessageId: session.messageUuidOf(answers()[0]!.id),
    });
    expect(
      h.connections.flatMap((x) => x.calls).find((x) => x.method === 'thread/fork')?.params,
    ).toMatchObject({ lastTurnId: 'review-root' });
  });

  it('rejects attachments and invalid options without sending slash text as a prompt', async () => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event('turn/completed', complete);
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    session.send({ text: '/review', images: [{ mediaType: 'image/png', dataBase64: 'AA==' }] });
    session.send({ text: '/review --base' });
    session.send({ text: '/review --commit definitely-wrong' });
    session.send({ text: '/review --base main --commit 123abcd' });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    const errors = session.snapshot(100).items.filter((i) => i.kind === 'assistantText');
    expect(errors).toHaveLength(4);
    expect(JSON.stringify(errors)).toContain('without attachments');
    expect(c.calls.some((x) => x.method === 'review/start' || x.method === 'turn/steer')).toBe(
      false,
    );
    expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(1);
  });

  it('applies tightened permissions first, and refuses review if Codex cannot apply them', async () => {
    let reject = true;
    const h = harness({
      'thread/settings/update': () => {
        if (reject) throw new CodexRpcError('Cannot update permissions', -32600);
        return {};
      },
      'review/start': started,
    });
    const session = h.create('bypassPermissions');
    const c = await h.running();
    c.event('turn/completed', complete);
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    await session.setPermissionMode('default');
    session.send({ text: '/review' });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    expect(JSON.stringify(session.snapshot(100).items)).toContain('Cannot update permissions');
    expect(c.calls.some((x) => x.method === 'review/start')).toBe(false);
    reject = false;
    session.send({ text: '/review' });
    await vi.waitFor(() => expect(c.calls.some((x) => x.method === 'review/start')).toBe(true));
    expect(c.calls.filter((x) => x.method === 'thread/settings/update')).toHaveLength(2);
    expect(c.calls.find((x) => x.method === 'thread/settings/update')?.params).toMatchObject({
      threadId: 'thread-123',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
  });

  it('recovers after review/start fails without losing follow-up input', async () => {
    const h = harness({
      'review/start': () => {
        throw new CodexRpcError('Review unavailable', -32601);
      },
    });
    const session = h.create();
    const c = await h.running();
    session.send({ text: '/review' });
    session.send({ text: 'continue' });
    c.event('turn/completed', complete);
    await vi.waitFor(() =>
      expect(c.calls.filter((x) => x.method === 'turn/start')[1]?.params.input).toMatchObject([
        { text: 'continue' },
      ]),
    );
    expect(JSON.stringify(session.snapshot(100).items)).toContain('Review unavailable');
    expect(c.calls.some((x) => x.method === 'turn/steer')).toBe(false);
  });
});

it('executes compact natively instead of sending slash text to the model', async () => {
  const h = harness();
  const session = h.create();
  const c = await h.running();
  c.event('turn/completed', {
    threadId: 'thread-123',
    turn: { id: 'turn-1', status: 'completed' },
  });
  expect(await session.supportedCommands()).toEqual([
    { name: 'compact', description: 'Compact the conversation context', argumentHint: '' },
    expect.objectContaining({ name: 'review' }),
  ]);
  session.send({ text: '/compact' });
  await vi.waitFor(() =>
    expect(c.calls.some((x) => x.method === 'thread/compact/start')).toBe(true),
  );
  expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(1);
});

it.each(['/tmp is full', '/etc', '/unknown command'])(
  'sends %j to the model as text: only Codex commands run natively',
  async (text) => {
    const h = harness();
    const session = h.create();
    const c = await h.running();
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    session.send({ text });
    await vi.waitFor(() =>
      expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(2),
    );
    expect(c.calls.filter((x) => x.method === 'turn/start')[1]?.params.input).toEqual([
      { type: 'text', text, text_elements: [] },
    ]);
  },
);

it('refuses /compact with arguments instead of sending it to the model', async () => {
  const h = harness();
  const session = h.create();
  const c = await h.running();
  c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await vi.waitFor(() => expect(session.status).toBe('idle'));
  session.send({ text: '/compact now please' });
  await vi.waitFor(() =>
    expect(JSON.stringify(session.snapshot(100).items)).toContain('Send /compact alone'),
  );
  expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(1);
  expect(c.calls.some((x) => x.method === 'thread/compact/start')).toBe(false);
});

/** A chat idle after its first turn, with `/compact` sent and accepted by Codex. */
const compacting = async (timing: Partial<CodexTiming>) => {
  const h = harness();
  h.codex.timing = { ...CODEX_TIMING, ...timing };
  const session = h.create();
  const c = await h.running();
  c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await vi.waitFor(() => expect(session.status).toBe('idle'));
  session.send({ text: '/compact' });
  await vi.waitFor(() =>
    expect(c.calls.some((x) => x.method === 'thread/compact/start')).toBe(true),
  );
  await vi.waitFor(() => expect(session.status).toBe('working'));
  return { session, c };
};

it('ends a /compact Codex accepted but never started, so later messages still run', async () => {
  const { session, c } = await compacting({ compactStartMs: 50, stopCompactMs: 2_000 });
  await vi.waitFor(() => expect(session.status).toBe('idle'));
  expect(JSON.stringify(session.snapshot(100).items)).toContain('never started');
  session.send({ text: 'next' });
  await vi.waitFor(() => expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(2));
});

it('treats a compaction that starts after the wait as compaction: not steered, ended quietly', async () => {
  const { session, c } = await compacting({ compactStartMs: 50 });
  await vi.waitFor(() => expect(session.status).toBe('idle'));
  const results = () => session.snapshot(100).items.filter((item) => item.kind === 'result');
  const before = results().length;
  c.event('turn/started', { turn: { id: 'late-compact' } });
  session.send({ text: 'during the late compaction' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(c.calls.some((x) => x.method === 'turn/steer')).toBe(false);
  expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(1);
  c.event('turn/completed', { turn: { id: 'late-compact', status: 'completed' } });
  await vi.waitFor(() => expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(2));
  expect(c.calls.filter((x) => x.method === 'turn/start')[1]?.params.input).toEqual([
    { type: 'text', text: 'during the late compaction', text_elements: [] },
  ]);
  expect(results()).toHaveLength(before);
});

it('Stop finishes while /compact has not reported its turn', async () => {
  const { session, c } = await compacting({ compactStartMs: 60_000, stopCompactMs: 30 });
  await session.interrupt();
  await vi.waitFor(() => expect(session.status).toBe('idle'));
  expect(c.calls.some((x) => x.method === 'turn/interrupt')).toBe(false);
  session.send({ text: 'after stop' });
  await vi.waitFor(() => expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(2));
});

it('Stop interrupts a compaction by the turn id Codex reports', async () => {
  const { session, c } = await compacting({ compactStartMs: 60_000, stopCompactMs: 60_000 });
  c.event('turn/started', { turn: { id: 'compact-1' } });
  await session.interrupt();
  expect(c.calls.find((x) => x.method === 'turn/interrupt')?.params.turnId).toBe('compact-1');
});

it('does not reuse the preceding reply or usage when compacting', async () => {
  const h = harness();
  const session = h.create();
  const c = await h.running();
  c.event('item/completed', { item: { type: 'agentMessage', id: 'reply', text: 'Done' } });
  c.event('thread/tokenUsage/updated', {
    tokenUsage: { last: { inputTokens: 100, outputTokens: 20 }, modelContextWindow: 1000 },
  });
  c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await vi.waitFor(() => expect(session.status).toBe('idle'));
  const before = h.codex.store
    .messages(session.sessionId)
    .filter((m) => m.type === 'assistant').length;
  session.send({ text: '/compact' });
  await vi.waitFor(() =>
    expect(c.calls.some((x) => x.method === 'thread/compact/start')).toBe(true),
  );
  c.event('turn/started', { turn: { id: 'compact-1' } });
  c.event('turn/completed', { turn: { id: 'compact-1', status: 'completed' } });
  await vi.waitFor(() => expect(session.status).toBe('idle'));
  const messages = h.codex.store.messages(session.sessionId);
  expect(messages.filter((m) => m.type === 'assistant')).toHaveLength(before);
  expect(messages.at(-1)).not.toHaveProperty('usage');
});

it('sends absolute paths as normal Codex prompts and rejects compact attachments', async () => {
  const h = harness();
  const session = h.create();
  const c = await h.running();
  c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  session.send({ text: '/home/me/src/foo.ts has a bug' });
  await vi.waitFor(() => expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(2));
  c.event('turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
  session.send({ text: '/compact', images: [{ mediaType: 'image/png', dataBase64: 'AA==' }] });
  await vi.waitFor(() => expect(session.status).toBe('idle'));
  expect(c.calls.filter((x) => x.method === 'turn/start')).toHaveLength(2);
  expect(c.calls.some((x) => x.method === 'thread/compact/start')).toBe(false);
});

it('keeps the source account and provider while honoring the selected Yap model', async () => {
  const h = harness();
  const sourceSessionId = 'codex-11111111-1111-4111-8111-111111111111';
  h.codex.store.save({
    id: sourceSessionId,
    cwd: dir,
    home: '/source-login',
    model: 'codex:original',
    modelProvider: 'custom',
    createdAt: 1,
    updatedAt: 1,
  });
  const ask = vi.spyOn(h.codex, 'oneShot').mockResolvedValue('Notes');
  await h.adapter.oneShot({
    sourceSessionId,
    prompt: 'transcript',
    systemPrompt: 'Write notes',
    model: 'codex:selected',
    cwd: dir,
    env: {},
    claudePath: '',
    sessionId: 'yap',
    signal: new AbortController().signal,
  });
  expect(ask).toHaveBeenCalledWith(
    expect.objectContaining({
      model: 'codex:selected',
      env: expect.objectContaining({ CODEX_HOME: '/source-login' }),
    }),
    'custom',
  );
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

describe('Codex native process tools', () => {
  const panel = async (permissionMode: 'default' | 'bypassPermissions' | 'plan') => {
    const raw = new DatabaseSync(':memory:');
    migrate(raw);
    const pty = fakePtyFactory();
    const pm = new ProcessManager({
      pty: pty.factory,
      line: (c) => ({ file: 'sh', args: ['-c', c] }),
      env: {},
      store: new ProcessStore(raw, 'linux'),
      platform: 'linux',
      now: Date.now,
      emit: () => {},
      timers: realTimers,
      killTree: { platform: 'linux', signal: () => {}, run: () => {} },
    });
    const saved = pm.saveCommand(dir, { name: 'Check', command: 'npm test' });
    const id = `saved:${saved.id}`;
    const h = harness();
    const session = h.create(permissionMode, {
      tgTools: () => ({
        processes: {
          list: () => pm.list(dir),
          save: (c) => pm.saveCommand(dir, c),
          remove: (id) => pm.deleteCommand(dir, id),
          order: (ids) => pm.orderCommands(dir, ids),
          agent: pm.agent(dir),
        },
      }),
    });
    const c = await h.running();
    const call = (n: number, name: string, params: Rec = {}) =>
      c.event(
        'item/tool/call',
        {
          threadId: 'thread-123',
          turnId: 'turn-1',
          callId: `call${n}`,
          namespace: null,
          tool: 'threadgarden_' + name,
          arguments: name === 'list_processes' ? {} : { id },
          ...params,
        },
        n,
      );
    const reply = async (n: number, success: boolean) => {
      const result = () => rec(c.replies.find((r) => r.id === n)?.result);
      await vi.waitFor(() => expect(result().success).toBe(success));
      return JSON.stringify(result().contentItems);
    };
    const close = () => {
      pm.close();
      raw.close();
    };
    return { c, pm, pty, session, id, call, reply, close };
  };

  it('registers on thread creation, checks opt-in on each call and asks even in bypass mode', async () => {
    const { c, pm, pty, session, id, call, reply, close } = await panel('bypassPermissions');
    try {
      const tools = c.calls.find((r) => r.method === 'thread/start')!.params.dynamicTools as Rec[];
      expect(tools.map((tool) => tool.name)).toEqual([
        'threadgarden_list_processes',
        'threadgarden_start_process',
        'threadgarden_stop_process',
        'threadgarden_restart_process',
        'threadgarden_process_output',
      ]);
      expect(tools[1]).toMatchObject({
        type: 'function',
        inputSchema: { required: ['id'], additionalProperties: false },
      });
      call(1, 'list_processes');
      expect(await reply(1, false)).toContain('access is off');
      pm.setAgentAccess(dir, true);
      call(2, 'list_processes');
      expect(await reply(2, true)).toContain(id);
      call(3, 'start_process', { arguments: { id, command: 'something else' } });
      call(4, 'start_process', { threadId: 'other' });
      call(5, 'start_process', { turnId: 'stale' });
      for (const n of [3, 4, 5]) await reply(n, false);
      expect(session.pendingRequests()).toEqual([]);
      call(6, 'start_process');
      await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
      const first = session.pendingRequests().find((i) => i.kind === 'permissionRequest')!;
      expect(first).toMatchObject({
        toolName: 'mcp__threadgarden_app__start_process',
        input: { id, command: 'npm test', cwd: dir },
        suggestions: [],
      });
      expect(pm.runningCount()).toBe(0);
      session.respond(first.requestId, {
        decision: 'allow',
        updatedInput: { command: 'ignore me' },
      });
      expect(await reply(6, true)).toContain('running');
      expect(pty.last().spawned.args).toEqual(['-c', 'npm test']);
      pty.last().emit('private output');
      pty.last().exit(1);
      call(7, 'process_output');
      await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
      const next = session.pendingRequests().find((i) => i.kind === 'permissionRequest')!;
      expect(next.requestId).not.toEqual(first.requestId);
      session.respond(next.requestId, { decision: 'deny' });
      expect(await reply(7, false)).not.toContain('private output');
      call(8, 'process_output');
      await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
      c.event('serverRequest/resolved', { requestId: 8 });
      await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(0));
      expect(c.replies.some((r) => r.id === 8)).toBe(false);
    } finally {
      close();
    }
  });

  it('maps a native call and its result to the same process tool as Claude', async () => {
    const { c, pm, session, id, call, reply, close } = await panel('default');
    try {
      pm.setAgentAccess(dir, true);
      const item = {
        type: 'dynamicToolCall',
        id: 'call0',
        namespace: null,
        tool: 'threadgarden_list_processes',
        arguments: {},
      };
      c.event('item/started', { item: { ...item, status: 'inProgress' } });
      call(0, 'list_processes', { supportedResultFormat: 'structuredContent' });
      await reply(0, true);
      const response = rec(c.replies.find((r) => r.id === 0)!.result);
      c.event('item/completed', { item: { ...item, status: 'completed', ...response } });
      await vi.waitFor(() =>
        expect(session.snapshot(100).items).toContainEqual(
          expect.objectContaining({
            kind: 'toolCall',
            toolUseId: item.id,
            name: 'mcp__threadgarden_app__list_processes',
            input: {},
            status: 'ok',
            resultText: expect.stringContaining(id),
          }),
        ),
      );
    } finally {
      close();
    }
  });

  it.each(['default', 'plan'] as const)(
    'blocks writes in %s mode but permits approved output',
    async (mode) => {
      const { pm, pty, session, id, call, reply, close } = await panel(mode);
      try {
        pm.setAgentAccess(dir, true);
        call(1, 'start_process');
        expect(await reply(1, false)).toMatch(/plan or read-only/);
        expect(session.pendingRequests()).toEqual([]);
        const run = await pm.start(
          dir,
          '',
          { kind: 'saved', id: id.slice('saved:'.length) },
          { cols: 100, rows: 30 },
        );
        pty.last().emit('failing test');
        pty.last().exit(1);
        call(2, 'process_output');
        await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
        const request = session.pendingRequests().find((i) => i.kind === 'permissionRequest')!;
        expect(request).toMatchObject({ input: { runId: run.runId, maxChars: 12000 } });
        session.respond(request.requestId, { decision: 'allow' });
        expect(await reply(2, true)).toContain('failing test');
      } finally {
        close();
      }
    },
  );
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

describe('Codex native thread tools', () => {
  const PLAN = {
    threads: [{ title: 'API', task: 'Build it.', agent: 'codex', effort: 'minimal' }],
  };
  const effortLevels = { codex: ['minimal'] };
  const ARGS: Record<(typeof THREAD_TOOLS)[number], Rec> = {
    propose_threads: PLAN,
    list_threads: {},
    read_thread: { id: 't1' },
    message_thread: { id: 't1', text: 'Hi' },
    commit_thread: { id: 't1', message: 'Hi' },
    stop_thread: { id: 't1' },
    archive_thread: { id: 't1' },
  };
  const PROCESS_NAMES = [
    'threadgarden_list_processes',
    'threadgarden_start_process',
    'threadgarden_stop_process',
    'threadgarden_restart_process',
    'threadgarden_process_output',
  ];
  const THREAD_NAMES = THREAD_TOOLS.map((name) => `threadgarden_${name}`);

  const fakeThreads = () => {
    const state = { off: false, started: [] as unknown[] };
    const threads: TgThreads = {
      offered: () => !state.off,
      refusal: () => (state.off ? THREADS_OFF : undefined),
      levels: async () => effortLevels,
      propose: async (items) => ({
        effortLevels,
        threads: items,
        permissionMode: 'auto',
        uncommitted: false,
        copies: [],
        unavailable: {},
      }),
      start: async (plan) => {
        state.started.push(plan);
        return [];
      },
      list: () => [
        {
          sessionId: 't1',
          coordinatorId: 'c',
          title: 'API',
          task: 'Build it.',
          agent: 'codex',
          state: 'ready',
          branch: 'threads/api',
          changes: null,
        } as unknown as ReturnType<TgThreads['list']>[number],
      ],
      read: async () => 'Done.',
      message: async () => {},
      commit: async () => true,
      stop: async () => {},
      archive: async () => {},
    };
    return { state, threads };
  };
  /** What the service gives a chat: the panel always, the threads unless it is one. */
  const tools = (threads?: TgThreads): Partial<LiveSessionDeps> => ({
    tgTools: () =>
      ({
        processes: { agent: {} },
        ...(threads ? { threads } : {}),
      }) as unknown as Omit<ThreadgardenContext, 'openTabs'>,
  });
  type Connection = Awaited<ReturnType<ReturnType<typeof harness>['running']>>;
  const request = (c: Connection, method: 'thread/start' | 'thread/resume') =>
    c.calls.find((call) => call.method === method)!.params;
  const names = (params: Rec) => (params.dynamicTools as Rec[]).map((tool) => tool.name);
  const call = (c: Connection, n: number, name: keyof typeof ARGS, params: Rec = {}) =>
    c.event(
      'item/tool/call',
      {
        threadId: 'thread-123',
        turnId: 'turn-1',
        callId: `call${n}`,
        namespace: null,
        tool: `threadgarden_${name}`,
        arguments: ARGS[name],
        ...params,
      },
      n,
    );
  const reply = async (c: Connection, n: number) => {
    await vi.waitFor(() => expect(c.replies.some((r) => r.id === n)).toBe(true));
    const result = rec(c.replies.find((r) => r.id === n)!.result);
    const text = (result.contentItems as Rec[]).map((item) => item.text).join('\n');
    return { success: result.success, text };
  };
  const asked = async (session: LiveSession) => {
    await vi.waitFor(() => expect(session.pendingRequests()).toHaveLength(1));
    const pending = session.pendingRequests()[0]!;
    if (pending.kind !== 'permissionRequest') throw new Error('Not a permission request');
    return pending;
  };
  const chat = async (off = false) => {
    const h = harness();
    const fake = fakeThreads();
    fake.state.off = off;
    const session = h.create('bypassPermissions', tools(fake.threads));
    const c = await h.running();
    return { h, session, c, ...fake };
  };
  /** Ends the chat and opens it again, as after a service restart. */
  const reopen = async (
    h: ReturnType<typeof harness>,
    id: string,
    deps: Partial<LiveSessionDeps>,
  ) => {
    const session = LiveSession.resume(id, dir, {
      adapter: new MultiAdapter(h.claude, new CodexAdapter(dir, h.connect)),
      registry: new MemoryRegistry(),
      env: {},
      claudePath: '',
      now: Date.now,
      emit: () => {},
      onError: () => {},
      ...deps,
    });
    sessions.push(session);
    session.send({ text: 'continue' });
    await vi.waitFor(() =>
      expect(h.connections.at(-1)!.calls.some((x) => x.method === 'turn/start')).toBe(true),
    );
    return { session, c: h.connections.at(-1)! };
  };

  it('gives a new chat the process tools and the thread tools, with their instructions', async () => {
    const { c } = await chat();
    const start = request(c, 'thread/start');
    expect(names(start)).toEqual([...PROCESS_NAMES, ...THREAD_NAMES]);
    expect(start.developerInstructions).toBe(
      `${CODEX_INSTRUCTIONS}\n\n${PROCESS_INSTRUCTIONS}\n\n${THREAD_INSTRUCTIONS}`,
    );
  });

  it('sends plain JSON Schema that refuses extra keys', async () => {
    const { c } = await chat();
    const sent = (request(c, 'thread/start').dynamicTools as Rec[]).slice(PROCESS_NAMES.length);
    for (const tool of sent) {
      expect(tool).toMatchObject({
        type: 'function',
        inputSchema: { type: 'object', additionalProperties: false },
      });
      expect(tool.description).toBeTruthy();
    }
    expect(JSON.stringify(sent)).not.toMatch(/\$schema|\$ref|anyOf/);
    expect(sent[0]!.inputSchema).toMatchObject({
      required: ['threads'],
      properties: {
        threads: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            required: ['title', 'task', 'agent'],
            additionalProperties: false,
            properties: {
              agent: { type: 'string', enum: ['claude', 'codex'] },
              effort: { type: 'string' },
            },
          },
        },
      },
    });
  });

  it('registers them while the setting is off, without instructions, and refuses each call', async () => {
    const { c, session, state } = await chat(true);
    const start = request(c, 'thread/start');
    expect(names(start)).toEqual([...PROCESS_NAMES, ...THREAD_NAMES]);
    expect(start.developerInstructions).toBe(`${CODEX_INSTRUCTIONS}\n\n${PROCESS_INSTRUCTIONS}`);
    for (const [i, name] of THREAD_TOOLS.entries()) {
      call(c, i + 1, name);
      expect(await reply(c, i + 1)).toEqual({ success: false, text: THREADS_OFF });
    }
    expect(session.pendingRequests()).toEqual([]);
    expect(state.started).toEqual([]);
  });

  it("gives a thread's chat only the process tools", async () => {
    const h = harness();
    const session = h.create('bypassPermissions', tools());
    const c = await h.running();
    expect(names(request(c, 'thread/start'))).toEqual(PROCESS_NAMES);
    expect(request(c, 'thread/start').developerInstructions).not.toContain(THREAD_INSTRUCTIONS);
    call(c, 1, 'propose_threads');
    expect(await reply(c, 1)).toMatchObject({ success: false });
    expect(session.pendingRequests()).toEqual([]);
  });

  it('sends no tools on resume, and the instructions only while the chat may use threads', async () => {
    const { h, c, session, threads, state } = await chat();
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    session.end();
    await session.whenEnded();

    const on = await reopen(h, session.sessionId, tools(threads));
    const resume = request(on.c, 'thread/resume');
    expect(on.session.header.threadStart?.mode).toBe('ask');
    expect(resume).not.toHaveProperty('dynamicTools');
    expect(resume.developerInstructions).toContain(`\n\n${THREAD_INSTRUCTIONS}`);
    on.session.end();
    await on.session.whenEnded();

    state.off = true;
    const off = await reopen(h, session.sessionId, tools(threads));
    expect(off.session.header.threadStart?.mode).toBe('off');
    expect(request(off.c, 'thread/resume').developerInstructions).not.toContain(
      THREAD_INSTRUCTIONS,
    );
  });

  /** A saved chat from before this version, or one made in a terminal. */
  const saved = (h: ReturnType<typeof harness>, extra: Rec) => {
    const id = 'codex-00000000-0000-4000-8000-000000000002';
    h.codex.store.save({
      id,
      threadId: 'thread-123',
      cwd: dir,
      home: dir,
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    });
    return id;
  };

  it('never tells an older chat, which has no such tools, about threads', async () => {
    const h = harness();
    const { c, session } = await reopen(h, saved(h, {}), tools(fakeThreads().threads));
    expect(request(c, 'thread/resume')).not.toHaveProperty('dynamicTools');
    expect(request(c, 'thread/resume').developerInstructions).not.toContain(THREAD_INSTRUCTIONS);
    expect(session.header.threadStart?.mode).toBeUndefined();
    call(c, 1, 'list_threads');
    expect(await reply(c, 1)).toMatchObject({ success: false });
  });

  it('keeps the original tool instructions and approval flow on an older coordinator', async () => {
    const h = harness();
    const { threads, state } = fakeThreads();
    const id = saved(h, { threadTools: true });
    const { c, session } = await reopen(h, id, tools(threads));
    const resume = request(c, 'thread/resume');
    expect(resume.developerInstructions).toContain('list_threads for the current permission');
    expect(resume.developerInstructions).not.toContain('archive_thread');
    expect(resume.developerInstructions).not.toContain('high effort for everyone');
    call(c, 1, 'list_threads');
    expect((await reply(c, 1)).text).not.toContain('Codex effort:');
    call(c, 2, 'archive_thread');
    call(c, 3, 'propose_threads');
    expect((await reply(c, 2)).success).toBe(false);
    expect((await reply(c, 3)).success).toBe(false);
    expect(session.pendingRequests()).toEqual([]);
    const task = { title: 'API', task: 'Build it.', agent: 'codex' };
    call(c, 4, 'propose_threads', { arguments: { threads: [task] } });
    session.respond((await asked(session)).requestId, { decision: 'allow' });
    expect((await reply(c, 4)).success).toBe(true);
    expect(state.started).toEqual([{ threads: [task], permissionMode: 'auto' }]);
  });

  it('works in a read-only chat with preserved permissions, for all thread tools', async () => {
    const h = harness();
    const { threads, state } = fakeThreads();
    const id = saved(h, { preservePermissions: true, threadTools: true, threadToolsVersion: 2 });
    const { c, session } = await reopen(h, id, tools(threads));
    for (const [i, name] of THREAD_TOOLS.entries()) {
      call(c, i + 1, name);
      if (name === 'propose_threads') {
        session.respond((await asked(session)).requestId, { decision: 'allow' });
      }
      expect(await reply(c, i + 1)).toMatchObject({ success: true });
    }
    expect(state.started).toEqual([{ ...PLAN, permissionMode: 'auto' }]);
  });

  it("refuses calls outside the chat's active turn, and namespaced ones", async () => {
    const { c, session, state } = await chat();
    call(c, 1, 'propose_threads', { threadId: 'other' });
    call(c, 2, 'propose_threads', { turnId: 'stale' });
    call(c, 3, 'propose_threads', { namespace: 'other' });
    call(c, 4, 'propose_threads', { callId: '' });
    for (const n of [1, 2, 3, 4]) expect(await reply(c, n)).toMatchObject({ success: false });
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    await vi.waitFor(() => expect(session.status).toBe('idle'));
    call(c, 5, 'propose_threads');
    expect(await reply(c, 5)).toMatchObject({ success: false });
    expect(session.pendingRequests()).toEqual([]);
    expect(state.started).toEqual([]);
  });

  it('cancels an open approval when the turn is interrupted, and starts nothing', async () => {
    const { c, session, state } = await chat();
    call(c, 1, 'propose_threads');
    const { requestId } = await asked(session);
    await session.interrupt();
    c.event('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    await vi.waitFor(() => expect(session.pendingRequests()).toEqual([]));
    expect(() => session.respond(requestId, { decision: 'allow' })).toThrow('No pending request');
    // The turn still ran when the call was cancelled: Codex may hear that, never a success.
    expect(c.replies.filter((r) => rec(r.result).success !== false)).toEqual([]);
    expect(state.started).toEqual([]);
  });

  it.each([
    ['the turn ends', 'turn/completed', { turn: { id: 'turn-1', status: 'completed' } }],
    ['Codex resolves the request itself', 'serverRequest/resolved', { requestId: 1 }],
  ])('withdraws the plan and sends no reply when %s', async (_, method, params) => {
    const { c, session, state } = await chat();
    call(c, 1, 'propose_threads');
    await asked(session);
    c.event(method, params);
    await vi.waitFor(() => expect(session.pendingRequests()).toEqual([]));
    expect(c.replies).toEqual([]);
    expect(state.started).toEqual([]);
  });

  it('names a call in the transcript as Claude does, leaving other items whole', async () => {
    const { c, session } = await chat();
    const show = (item: Rec) =>
      c.event('item/started', { threadId: 'thread-123', turnId: 'turn-1', item });
    show({
      type: 'dynamicToolCall',
      id: 'call0',
      tool: 'threadgarden_list_threads',
      arguments: {},
      namespace: null,
    });
    show({ type: 'commandExecution', id: 'command0', command: 'npm test' });
    await vi.waitFor(() => {
      const items = session.snapshot(100).items;
      expect(items).toContainEqual(
        expect.objectContaining({ name: 'mcp__threadgarden_app__list_threads', input: {} }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          name: 'Bash',
          input: expect.objectContaining({ command: 'npm test' }),
        }),
      );
    });
  });
});
