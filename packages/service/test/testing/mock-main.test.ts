import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import {
  PROTOCOL_VERSION,
  loadOf,
  minuteOf,
  type ChatItem,
  type EventMsg,
  type MachineHistory,
  type MachineStats,
  type PowerConfig,
} from '@threadgarden/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { connectToMachine } from '../../src/away/deliverer.js';
import { pairWithMachine } from '../../src/machine/pairing-client.js';
import { createSwitch } from '../../src/power/switch.js';
import {
  MOCK_FORGET_MOVES,
  MOCK_SAMPLE_PROJECT,
  PHONE_NAME,
  REMOTE_MACHINE_NAME,
  refusedByThePhone,
  REMOTE_PROJECT_PATH,
  startMockService,
  type MockService,
} from '../../src/testing/mock-main.js';
import { MOCK_OFF, MOCK_PEAK } from '../../src/testing/mock-load.js';
import { TestClient, chatStatus, eventually } from '../e2e/ws-client.js';

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
  });

const itemsOf = (events: EventMsg[], sessionId: string): ChatItem[] => {
  const map = new Map<string, ChatItem>();
  for (const e of events) {
    const d = e.data as { sessionId?: string; items?: ChatItem[] };
    if (e.event === 'chat.items' && d.sessionId === sessionId)
      for (const i of d.items ?? []) map.set(i.id, i);
  }
  return [...map.values()];
};

const HELLO = { protocolVersion: PROTOCOL_VERSION, client: 'test' };

let mock: MockService | undefined;
let client: TestClient | undefined;
afterEach(async () => {
  await client?.close();
  if (mock) {
    await mock.svc.close();
    await mock.removed;
  }
  mock = undefined;
  client = undefined;
});

describe('mock service', () => {
  it('serves the corpus on a fixed port and token and follows the script', async () => {
    const port = await freePort();
    mock = await startMockService({
      sessions: 20,
      projects: 3,
      bigSessionMessages: 10,
      port,
      token: 'mock-token',
      installSignalHandlers: false,
    });
    expect(mock.svc.port).toBe(port);
    const c = (client = await TestClient.connect(port, 'mock-token'));
    await eventually(async () => (await c.call<{ all: number }>('places.counts', {})).all === 21);

    // The corpus's folders (/work/proj-N) are not on disk, yet no project counts as missing.
    await c.call('projects.list', {});
    await new Promise((r) => setTimeout(r, 300));
    const projects = await c.call<{ exists: boolean }[]>('projects.list', {});
    expect(projects).toHaveLength(3);
    expect(projects.every((p) => p.exists)).toBe(true);

    // v1.3: some mock projects have an icon (found by the real search in fixtures), others not.
    const iconOf = async (n: number) => {
      const id = (projects as unknown as { projectId: string; displayName: string }[]).find(
        (p) => p.displayName === `proj-${n}`,
      )!.projectId;
      return (await c.call<{ dataUrl: string | null }>('projects.icon', { projectId: id })).dataUrl;
    };
    expect(await iconOf(0)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(await iconOf(1)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(await iconOf(2)).toMatch(/^data:image\/svg\+xml;base64,/);

    // Plain reply: streamed text, then idle.
    const plain = await c.call<{ sessionId: string }>('chat.create', { cwd: '/work', text: 'hi' });
    await c.waitFor(chatStatus(plain.sessionId, 'idle'), 10_000);
    const reply = itemsOf(c.events, plain.sessionId).find((i) => i.kind === 'assistantText');
    expect(reply).toMatchObject({ streaming: false });
    expect((reply as { markdown: string }).markdown).toMatch(/Threadgarden mock service/);
    const header = await c.call<{ header: { auth?: { kind: string } } }>('chat.open', {
      sessionId: plain.sessionId,
      tail: 10,
    });
    expect(header.header.auth?.kind).toBe('subscription');
    // v1.2 C1: named from its first message at once, then by the fake small model.
    const titleOf = async (id: string) =>
      (await c.call<{ items: { title: string }[] }>('sessions.summaries', { sessionIds: [id] }))
        .items[0]?.title;
    await eventually(async () => (await titleOf(plain.sessionId)) === 'Mock: hi', 5_000);

    // "perm" → Bash permission request → allowed → tool call runs.
    const perm = await c.call<{ sessionId: string }>('chat.create', {
      cwd: '/work',
      text: 'check perm please',
    });
    await c.waitFor(chatStatus(perm.sessionId, 'needsYou'), 10_000);
    const req = itemsOf(c.events, perm.sessionId).find((i) => i.kind === 'permissionRequest') as {
      requestId: string;
      toolName: string;
    };
    expect(req.toolName).toBe('Bash');
    await c.call('chat.respond', {
      sessionId: perm.sessionId,
      requestId: req.requestId,
      decision: 'allow',
    });
    await c.waitFor(chatStatus(perm.sessionId, 'idle'), 10_000);
    expect(itemsOf(c.events, perm.sessionId).find((i) => i.kind === 'toolCall')).toMatchObject({
      name: 'Bash',
      status: 'ok',
    });

    // "ask" → AskUserQuestion; "plan" → ExitPlanMode.
    for (const [text, toolName, variant] of [
      ['ask me', 'AskUserQuestion', 'question'],
      ['make a plan', 'ExitPlanMode', 'plan'],
    ] as const) {
      const s = await c.call<{ sessionId: string }>('chat.create', { cwd: '/work', text });
      await c.waitFor(chatStatus(s.sessionId, 'needsYou'), 10_000);
      expect(
        itemsOf(c.events, s.sessionId).find((i) => i.kind === 'permissionRequest'),
      ).toMatchObject({ toolName, variant });
    }

    expect((await c.call<unknown[]>('chat.commands', { sessionId: plain.sessionId })).length).toBe(
      10,
    );
  }, 30_000);
  it('"agent" runs a subagent task to completion; "server" keeps a shell task until stopped; "showcase" shows code and an edit', async () => {
    mock = await startMockService({
      sessions: 2,
      projects: 1,
      bigSessionMessages: 4,
      port: await freePort(),
      token: 'mock-token',
      installSignalHandlers: false,
    });
    const c = (client = await TestClient.connect(mock.svc.port, 'mock-token'));
    type Task = {
      taskId: string;
      kind: string;
      status: string;
      description: string;
      model?: string;
    };
    const tasksOf = (sessionId: string): Task[] | undefined =>
      c.events
        .filter(
          (e) =>
            e.event === 'chat.tasks' && (e.data as { sessionId: string }).sessionId === sessionId,
        )
        .map((e) => (e.data as { tasks: Task[] }).tasks)
        .at(-1);

    // "agent": a subagent that progresses, then completes about 3 s later.
    const agent = await c.call<{ sessionId: string }>('chat.create', {
      cwd: '/work',
      text: 'use an agent to explore',
    });
    await eventually(() => tasksOf(agent.sessionId)?.[0]?.status === 'running', 5_000);
    expect(tasksOf(agent.sessionId)?.[0]).toMatchObject({
      kind: 'agent',
      subagentType: 'Explore',
      toolUseId: expect.any(String),
      model: 'haiku',
      prompt: expect.any(String),
    });
    await eventually(
      () => (tasksOf(agent.sessionId)?.[0] as { tokens?: number } | undefined)?.tokens,
      5_000,
    );
    // Its nested subagent, whose model only its streamed messages tell.
    await eventually(() => tasksOf(agent.sessionId)?.[1]?.model === 'claude-sonnet-4-5', 5_000);
    expect(tasksOf(agent.sessionId)?.[1]).toMatchObject({
      parentTaskId: tasksOf(agent.sessionId)?.[0]?.taskId,
      spawnDepth: 2,
    });
    await eventually(() => tasksOf(agent.sessionId)?.[0]?.status === 'completed', 8_000);
    expect(tasksOf(agent.sessionId)?.[1]?.status).toBe('completed');
    await c.waitFor(chatStatus(agent.sessionId, 'idle'), 5_000);
    const calls = itemsOf(c.events, agent.sessionId).filter((i) => i.kind === 'toolCall');
    expect(calls).toEqual([
      expect.objectContaining({ name: 'Agent', status: 'ok' }),
      expect.objectContaining({ name: 'Agent', status: 'ok', parentToolUseId: expect.any(String) }),
      expect.objectContaining({ name: 'Grep', status: 'ok', parentToolUseId: expect.any(String) }),
    ]);

    // "server": a background shell that keeps running after the turn ends.
    const server = await c.call<{ sessionId: string }>('chat.create', {
      cwd: '/work',
      text: 'start the dev server',
    });
    await c.waitFor(chatStatus(server.sessionId, 'idle'), 10_000);
    const opened = await c.call<{ tasks: Task[] }>('chat.open', {
      sessionId: server.sessionId,
      tail: 20,
    });
    expect(opened.tasks).toEqual([
      expect.objectContaining({
        kind: 'shell',
        description: 'npm run dev',
        status: 'running',
        backgrounded: true,
      }),
    ]);
    await new Promise((r) => setTimeout(r, 300));
    expect(tasksOf(server.sessionId)?.[0]?.status).toBe('running');
    await c.call('chat.stopTask', { sessionId: server.sessionId, taskId: opened.tasks[0]!.taskId });
    await eventually(() => tasksOf(server.sessionId)?.[0]?.status === 'stopped', 5_000);

    // "showcase": a reply with a code block, then a file edit (the theme screenshots use it).
    const showcase = await c.call<{ sessionId: string }>('chat.create', {
      cwd: '/work',
      text: 'showcase the colours',
    });
    await c.waitFor(chatStatus(showcase.sessionId, 'idle'), 15_000);
    const shown = itemsOf(c.events, showcase.sessionId);
    const texts = shown
      .filter((i) => i.kind === 'assistantText')
      .map((i) => (i as { markdown: string }).markdown);
    expect(texts.some((t) => /```ts\n[\s\S]+\n```/.test(t))).toBe(true);
    expect(shown.find((i) => i.kind === 'toolCall')).toMatchObject({
      name: 'Edit',
      status: 'ok',
      input: {
        file_path: expect.stringMatching(/\.ts$/),
        old_string: expect.any(String),
        new_string: expect.any(String),
      },
    });
  }, 45_000);

  it('v1.3 B: shows usage from the start; "limit" refuses turns until the reset', async () => {
    mock = await startMockService({
      sessions: 2,
      projects: 1,
      bigSessionMessages: 4,
      port: await freePort(),
      token: 'mock-token',
      installSignalHandlers: false,
    });
    const c = (client = await TestClient.connect(mock.svc.port, 'mock-token'));
    type Usage = {
      windows: { key: string; utilization?: number; status?: string; source: string }[];
      refused: { sessionId: string; resetsAt?: number }[];
      subscriptionType?: string;
    };
    const first = await c.call<Usage>('usage.get', {});
    expect(first.windows.map((w) => [w.key, Math.round(w.utilization ?? 0)])).toEqual([
      ['five_hour', 42],
      ['seven_day', 23],
    ]);

    const s = await c.call<{ sessionId: string }>('chat.create', {
      cwd: '/work',
      text: 'use up the limit',
    });
    await c.waitFor(chatStatus(s.sessionId, 'idle'), 10_000);
    const limited = await c.call<Usage>('usage.get', {});
    expect(limited.windows.find((w) => w.key === 'five_hour')).toMatchObject({
      status: 'rejected',
      utilization: 100,
    });
    expect(limited.refused).toEqual([
      expect.objectContaining({ sessionId: s.sessionId, resetsAt: expect.any(Number) }),
    ]);
    const reply = itemsOf(c.events, s.sessionId).find((i) => i.kind === 'assistantText');
    expect((reply as { markdown: string }).markdown).toMatch(/usage limit/);

    // The reading of a running session adds the weekly and per-model windows.
    const read = await c.call<Usage>('usage.get', { refresh: true });
    expect(read.subscriptionType).toBe('max');
    expect(read.windows.map((w) => w.key)).toEqual(
      expect.arrayContaining(['five_hour', 'seven_day', 'seven_day_opus', 'model:Fable']),
    );
    const scheduled = await c.call<{ sendAt: number }>('scheduled.create', {
      sessionId: s.sessionId,
      text: 'carry on',
      whenLimitResets: true,
    });
    expect(scheduled.sendAt).toBeGreaterThan(Date.now());

    // The reset, without the wait: the next turn is answered.
    await c.call('mock.limitReset', {});
    const fresh = await c.call<Usage>('usage.get', {});
    expect(fresh.windows.find((w) => w.key === 'five_hour')).toMatchObject({ status: 'allowed' });
    const next = await c.call<{ sessionId: string }>('chat.create', {
      cwd: '/work',
      text: 'hello',
    });
    await c.waitFor(chatStatus(next.sessionId, 'idle'), 10_000);
    expect((await c.call<Usage>('usage.get', {})).refused.map((r) => r.sessionId)).not.toContain(
      next.sessionId,
    );
  }, 30_000);
});

describe('mock service: how loaded it is', () => {
  const small = { sessions: 1, projects: 1, bigSessionMessages: 2, installSignalHandlers: false };
  const statsOf = async (m: MockService): Promise<MachineStats> => {
    client = await TestClient.connect(m.svc.port, m.svc.token);
    return client.call<MachineStats>('machine.stats', {});
  };

  it('makes its figures up, whatever computer it runs on', async () => {
    mock = await startMockService(small);
    const stats = await statsOf(mock);
    expect(stats.memory.total).toBe(32 * 1024 ** 3);
    expect(stats.cpu.cores).toBe(16);
    expect(loadOf(stats).disk).toBe(61);
  });

  it('has a day behind it when it starts', async () => {
    const started = minuteOf(Date.now());
    mock = await startMockService(small);
    client = await TestClient.connect(mock.svc.port, mock.svc.token);
    const { from, ram, cpu } = await client.call<MachineHistory>('machine.history', {});
    const top = minuteOf(from) + ram.indexOf(Math.max(...ram.map((v) => v ?? 0)));
    // The minute may change while it starts.
    expect(Math.abs(started - MOCK_PEAK - top)).toBeLessThanOrEqual(1);
    const off = ram.filter((v) => v === null).length;
    expect(Math.abs(off - (MOCK_OFF.from - MOCK_OFF.to))).toBeLessThanOrEqual(1);
    expect(cpu.filter((v) => v === null)).toHaveLength(off);
  });

  it('is another computer as the remote mock', async () => {
    mock = await startMockService({
      ...small,
      remote: { port: await freePort(), pairingCode: 'TEST-TEST-TEST' },
    });
    const stats = await statsOf(mock);
    expect(stats.memory.total).toBe(64 * 1024 ** 3);
    expect(stats.cpu.cores).toBe(24);
    // One that is worth a look.
    expect(loadOf(stats).ram).toBeGreaterThanOrEqual(80);
  });
});

describe('mock service: MCP servers in the chat (protocol 12)', () => {
  type Listed = {
    live: boolean;
    waiting: string[];
    servers: { name: string; status: string; error?: string; source: string }[];
  };
  const open = async (m: MockService, cwd: string) => {
    mock = m;
    const c = (client = await TestClient.connect(m.svc.port, m.svc.token));
    const { sessionId } = await c.call<{ sessionId: string }>('chat.create', { cwd, text: 'hi' });
    await c.waitFor(chatStatus(sessionId, 'idle'), 10_000);
    const list = () => c.call<Listed>('mcp.list', { sessionId });
    const statusOf = async (name: string) =>
      (await list()).servers.find((s) => s.name === name)?.status;
    return { c, sessionId, list, statusOf };
  };
  const start = (remote = false) =>
    startMockService({
      sessions: 2,
      projects: 1,
      bigSessionMessages: 0,
      installSignalHandlers: false,
      ...(remote ? { remote: { port: 0, pairingCode: 'TEST-TEST-TEST' } } : {}),
    });

  it('a proj-0 chat lists servers in every state', async () => {
    const { list } = await open(await start(), '/work/proj-0');
    const state = await list();
    expect(state.live).toBe(true);
    expect(
      Object.fromEntries(state.servers.map((s) => [s.name, [s.status, s.source, s.error]])),
    ).toEqual({
      'mock-etoro': ['unapproved', 'project', undefined],
      'mock-notion': ['needs-auth', 'claudeai', undefined],
      'mock-oauth': ['needs-auth', 'user', undefined],
      context7: ['failed', 'plugin', 'timeout'],
      'mock-slow': ['pending', 'user', undefined],
      github: ['connected', 'user', undefined],
      'mock-off': ['disabled', 'local', undefined],
    });
    expect(state.waiting).toEqual(['mock-etoro']);
  });

  it('a chat elsewhere has no mock-etoro', async () => {
    const { list } = await open(await start(), '/work/other');
    expect((await list()).waiting).toEqual([]);
  });

  it('approve brings mock-etoro up', async () => {
    const { c, sessionId, statusOf } = await open(await start(), '/work/proj-0');
    await c.call('mcp.approve', { sessionId, name: 'mock-etoro' });
    expect(await statusOf('mock-etoro')).toBe('pending');
    await eventually(async () => (await statusOf('mock-etoro')) === 'connected', 5_000);
  });

  it('acts on servers: reconnect, turn off and on, clear sign-in; local sign-in connects after a reconnect', async () => {
    const { c, sessionId, statusOf } = await open(await start(), '/work/proj-0');
    const act = (name: string, action: string) => c.call('mcp.act', { sessionId, name, action });
    await act('context7', 'reconnect');
    expect(await statusOf('context7')).toBe('pending');
    await eventually(async () => (await statusOf('context7')) === 'connected', 5_000);
    await act('github', 'disable');
    expect(await statusOf('github')).toBe('disabled');
    await act('github', 'enable');
    expect(await statusOf('github')).toBe('pending');

    const { url } = await c.call<{ url: string }>('mcp.signIn', { sessionId, name: 'mock-oauth' });
    expect(url).toBe(`http://127.0.0.1:${mock!.svc.port}/mock-oauth?server=mock-oauth`);
    // The sign-in finishes by itself, but the server needs a reconnect to come up.
    await new Promise((r) => setTimeout(r, 800));
    expect(await statusOf('mock-oauth')).toBe('needs-auth');
    await act('mock-oauth', 'reconnect');
    expect(await statusOf('mock-oauth')).toBe('pending');
    await eventually(async () => (await statusOf('mock-oauth')) === 'connected', 5_000);
    // As Claude Code: forgetting the token leaves the live connection up until a reconnect.
    await act('mock-oauth', 'clearAuth');
    expect(await statusOf('mock-oauth')).toBe('connected');
    await act('mock-oauth', 'reconnect');
    expect(await statusOf('mock-oauth')).toBe('needs-auth');
  });

  it('the remote mock wants a pasted callback', async () => {
    const { c, sessionId, statusOf } = await open(await start(true), REMOTE_PROJECT_PATH);
    await c.call('mcp.signIn', { sessionId, name: 'mock-oauth' });
    await new Promise((r) => setTimeout(r, 800));
    expect(await statusOf('mock-oauth')).toBe('needs-auth');
    await expect(
      c.call('mcp.submitCallback', {
        sessionId,
        name: 'mock-oauth',
        url: 'http://localhost:1/callback?state=x',
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining('Missing authorization code') });
    await c.call('mcp.submitCallback', {
      sessionId,
      name: 'mock-oauth',
      url: 'http://localhost:1/callback?code=abc&state=x',
    });
    // The token is saved, but the server stays down until reconnected.
    expect(await statusOf('mock-oauth')).toBe('needs-auth');
    await c.call('mcp.act', { sessionId, name: 'mock-oauth', action: 'reconnect' });
    await eventually(async () => (await statusOf('mock-oauth')) === 'connected', 5_000);
  });

  describe('adding and removing servers', () => {
    const http = { type: 'http', url: 'https://example.com/mcp' };
    const add = (c: TestClient, sessionId: string, name: string, scope = 'local') =>
      c.call('mcp.add', { sessionId, scope, name, config: http });

    it('adding a server lists it in this chat', async () => {
      const { c, sessionId, list } = await open(await start(), '/work/other');
      await add(c, sessionId, 'extra');
      const added = (await list()).servers.find((s) => s.name === 'extra');
      expect(added).toMatchObject({ status: 'needs-auth', source: 'local' });
    });

    it('a user server shows in every chat, a local one only in its folder', async () => {
      const { c, sessionId } = await open(await start(), '/work/other');
      await add(c, sessionId, 'mine-everywhere', 'user');
      await add(c, sessionId, 'mine-here');
      const second = await c.call<{ sessionId: string }>('chat.create', {
        cwd: '/work/elsewhere',
        text: 'hi',
      });
      await c.waitFor(chatStatus(second.sessionId, 'idle'), 10_000);
      const names = (await c.call<Listed>('mcp.list', { sessionId: second.sessionId })).servers.map(
        (s) => s.name,
      );
      expect(names).toContain('mine-everywhere');
      expect(names).not.toContain('mine-here');
    });

    it("a taken name is refused in Claude Code's words", async () => {
      const { c, sessionId } = await open(await start(), '/work/other');
      await expect(add(c, sessionId, 'github', 'user')).rejects.toMatchObject({
        message: expect.stringContaining('MCP server github already exists in user config'),
      });
      await expect(add(c, sessionId, 'mock-off')).rejects.toMatchObject({
        message: expect.stringContaining('MCP server mock-off already exists in local config'),
      });
    });

    it('removing mock-off takes it off the list; an unknown name is refused', async () => {
      const { c, sessionId, statusOf } = await open(await start(), '/work/other');
      await c.call('mcp.remove', { sessionId, scope: 'local', name: 'mock-off' });
      expect(await statusOf('mock-off')).toBeUndefined();
      await expect(
        c.call('mcp.remove', { sessionId, scope: 'user', name: 'nope' }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('No MCP server named "nope" in user scope'),
      });
      await add(c, sessionId, 'extra');
      await c.call('mcp.remove', { sessionId, scope: 'local', name: 'extra' });
      expect(await statusOf('extra')).toBeUndefined();
    });

    it('mock.mcpReset forgets added and removed servers', async () => {
      const { c, sessionId, statusOf } = await open(await start(), '/work/other');
      await add(c, sessionId, 'extra');
      await c.call('mcp.remove', { sessionId, scope: 'user', name: 'github' });
      expect(await statusOf('github')).toBeUndefined();
      await c.call('mock.mcpReset', {});
      expect(await statusOf('extra')).toBeUndefined();
      expect(await statusOf('github')).toBe('connected');
    });
  });

  it('mock.mcpReset forgets approvals', async () => {
    const { c, sessionId, list, statusOf } = await open(await start(), '/work/proj-0');
    await c.call('mcp.approve', { sessionId, name: 'mock-etoro' });
    await c.call('mcp.act', { sessionId, name: 'github', action: 'disable' });
    await c.call('mock.mcpReset', {});
    expect(await statusOf('mock-etoro')).toBe('unapproved');
    expect(await statusOf('github')).toBe('connected');
    expect((await list()).waiting).toEqual(['mock-etoro']);
  });
});

describe('mock service --remote (v1.4)', () => {
  it('is a headless "Ubuntu" with tg-cli on 127.0.0.1 that keeps its fixed code live', async () => {
    mock = await startMockService({
      remote: { port: 0, pairingCode: 'TEST-TEST-TEST' },
      installSignalHandlers: false,
    });
    expect(mock.svc.remote?.addresses).toEqual(['127.0.0.1']);
    const remotePort = mock.svc.remote!.port;
    const c = (client = await TestClient.connect(mock.svc.port, mock.svc.token));
    await eventually(async () => (await c.call<{ all: number }>('places.counts', {})).all === 20);
    const projects = await c.call<{ displayName: string; path: string }[]>('projects.list', {});
    // (Paths are in this OS's form: backslashes on Windows.)
    expect(projects.map((p) => [p.displayName, p.path.replace(/\\/g, '/')])).toEqual([
      ['tg-cli', REMOTE_PROJECT_PATH],
    ]);

    // Paired with the fixed code (typed any way); the spent code is live again soon after.
    const pairAs = (deviceName: string) =>
      pairWithMachine({
        address: '127.0.0.1',
        port: remotePort,
        code: 'test-test-test',
        deviceName,
      });
    const first = await pairAs('Desk');
    expect(first.machine).toMatchObject({ name: REMOTE_MACHINE_NAME, headless: true });
    await eventually(
      () =>
        pairAs('Laptop').then(
          () => true,
          () => new Promise<false>((r) => setTimeout(() => r(false), 200)),
        ),
      5_000,
    );
    const devices = await c.call<{ name: string }[]>('devices.list', {});
    expect(devices.map((d) => d.name)).toEqual(['Desk', 'Laptop']);
  }, 30_000);

  it('fails when its device port is taken', async () => {
    const taken = createServer();
    await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
    const { port } = taken.address() as { port: number };
    try {
      await expect(
        startMockService({
          remote: { port, pairingCode: 'TEST-TEST-TEST' },
          installSignalHandlers: false,
        }),
      ).rejects.toThrow(/device listener did not start/);
    } finally {
      await new Promise((r) => taken.close(r));
    }
  });

  it('refuses a pairing code that cannot be one', async () => {
    await expect(
      startMockService({
        remote: { port: 0, pairingCode: 'TEST-TEST' },
        installSignalHandlers: false,
      }),
    ).rejects.toThrow(/Invalid pairing code/);
  });
});

describe("mock service --remote: a device socket's hello names its events", () => {
  it('an alert link gets the alerts of a busy turn, not its streamed output', async () => {
    mock = await startMockService({
      remote: { port: 0, pairingCode: 'TEST-TEST-TEST' },
      sessions: 3,
      installSignalHandlers: false,
    });
    const c = (client = await TestClient.connect(mock.svc.port, mock.svc.token));
    const { token } = await pairWithMachine({
      address: '127.0.0.1',
      port: mock.svc.remote!.port,
      code: 'TEST-TEST-TEST',
      deviceName: 'Phone',
    });
    /** A device socket that said hello (with `events`, or without), and what it received. */
    const device = async (events?: string[]) => {
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(
          `wss://127.0.0.1:${mock!.svc.remote!.port}`,
          [`threadgarden-device.${token}`],
          { rejectUnauthorized: false },
        );
        s.once('open', () => resolve(s));
        s.once('error', reject);
      });
      const got = { bytes: 0, events: [] as string[], answers: new Map<number, unknown>() };
      ws.on('message', (d) => {
        const text = String(d);
        const m = JSON.parse(text) as { id?: number; event?: string };
        if (m.event === undefined) got.answers.set(m.id!, m);
        else {
          got.bytes += Buffer.byteLength(text);
          got.events.push(m.event);
        }
      });
      ws.send(JSON.stringify({ id: 1, method: 'hello', params: { ...HELLO, events } }));
      await eventually(async () => got.answers.has(1));
      // Until its hello, a socket gets every event (the service starts with some of its own).
      got.events.length = 0;
      got.bytes = 0;
      return { ws, got };
    };
    const alerts = await device(['needsYou', 'chatFinished']);
    const screen = await device();

    // A busy turn: streamed text, a permission request, a tool call, more text.
    const chat = await c.call<{ sessionId: string }>('chat.create', {
      cwd: REMOTE_PROJECT_PATH,
      text: 'check perm please',
    });
    await c.waitFor(chatStatus(chat.sessionId, 'needsYou'), 10_000);
    const req = itemsOf(c.events, chat.sessionId).find((i) => i.kind === 'permissionRequest') as {
      requestId: string;
    };
    await c.call('chat.respond', {
      sessionId: chat.sessionId,
      requestId: req.requestId,
      decision: 'allow',
    });
    await c.waitFor(chatStatus(chat.sessionId, 'idle'), 10_000);
    await eventually(async () => alerts.got.events.includes('chatFinished'), 5_000);
    // A round trip on each: whatever was sent before it has arrived.
    for (const d of [alerts, screen]) {
      d.ws.send(JSON.stringify({ id: 2, method: 'machine.get', params: {} }));
      await eventually(async () => d.got.answers.has(2));
    }

    expect(alerts.got.events).toEqual(['needsYou', 'chatFinished']);
    expect(screen.got.events).toEqual(expect.arrayContaining(['chat.items', 'chat.status']));
    expect(screen.got.events).toEqual(expect.arrayContaining(['needsYou', 'chatFinished']));
    // Most of a busy turn is streamed output the alert link no longer gets.
    expect(alerts.got.bytes * 10).toBeLessThan(screen.got.bytes);
    console.info(
      `busy mock turn: ${screen.got.bytes} bytes of events without the list, ${alerts.got.bytes} with it`,
    );
    alerts.ws.close();
    screen.ws.close();
  }, 30_000);
});

describe('mock service: updating a machine (protocol 10)', () => {
  type Progress = {
    state: string;
    version?: string;
    from?: string;
    stage?: string;
    reason?: string;
  };
  const progress = (c: TestClient): Progress[] =>
    c.events.filter((e) => e.event === 'update.progress').map((e) => e.data as Progress);
  const start = async () => {
    mock = await startMockService({
      remote: { port: 0, pairingCode: 'TEST-TEST-TEST' },
      sessions: 3,
      installSignalHandlers: false,
    });
    return (client = await TestClient.connect(mock.svc.port, mock.svc.token));
  };
  const deviceSocket = async (token: string): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `wss://127.0.0.1:${mock!.svc.remote!.port}`,
        [`threadgarden-device.${token}`],
        {
          rejectUnauthorized: false,
        },
      );
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  const helloOf = (ws: WebSocket): Promise<{ serviceVersion: string }> =>
    new Promise((resolve) => {
      const onMessage = (d: unknown) => {
        const m = JSON.parse(String(d)) as { id?: number; result?: { serviceVersion: string } };
        if (m.id !== 1) return;
        ws.off('message', onMessage);
        resolve(m.result!);
      };
      ws.on('message', onMessage);
      ws.send(JSON.stringify({ id: 1, method: 'hello', params: HELLO }));
    });

  it('the remote mock updates to 0.99.0 and reports it in hello after the pretend restart', async () => {
    const c = await start();
    expect(
      (await c.call<{ machine: { capabilities: string[] } }>('hello', HELLO)).machine.capabilities,
    ).toContain('update');
    const paired = await pairWithMachine({
      address: '127.0.0.1',
      port: mock!.svc.remote!.port,
      code: 'TEST-TEST-TEST',
      deviceName: 'Desk',
    });
    const device = await deviceSocket(paired.token);
    const before = (await helloOf(device)).serviceVersion;
    expect(before).not.toBe('0.99.0');
    const dropped = new Promise<void>((r) => device.once('close', () => r()));

    expect(await c.call('update.latest', {})).toEqual({ version: '0.99.0' });
    expect(await c.call('update.start', { version: '0.99.0', force: false })).toEqual({
      started: true,
    });
    await dropped;
    await eventually(
      async () => (await c.call<{ state: string }>('update.status', {})).state === 'done',
    );

    expect(progress(c).map((p) => p.stage ?? p.state)).toEqual([
      'downloading',
      'installing',
      'restarting',
      'done',
    ]);
    expect(await c.call('update.status', {})).toMatchObject({
      state: 'done',
      version: '0.99.0',
      from: before,
    });
    const again = await deviceSocket(paired.token);
    expect((await helloOf(again)).serviceVersion).toBe('0.99.0');
    again.close();
  }, 30_000);

  it('failNextUpdate(checksum) makes the next update fail with checksum', async () => {
    const c = await start();
    await c.call('mock.failNextUpdate', { reason: 'checksum' });
    await c.call('update.start', { version: '0.99.0', force: true });
    await eventually(
      async () => (await c.call<{ state: string }>('update.status', {})).state === 'failed',
    );
    expect(progress(c).at(-1)).toMatchObject({
      state: 'failed',
      version: '0.99.0',
      reason: 'checksum',
    });
    expect(await c.call('update.status', {})).toMatchObject({
      state: 'failed',
      reason: 'checksum',
    });
    // The version didn't change, and the failure was for that one update only.
    expect((await c.call<{ serviceVersion: string }>('hello', HELLO)).serviceVersion).not.toBe(
      '0.99.0',
    );
    await c.call('update.start', { version: '0.99.0', force: true });
    await eventually(
      async () => (await c.call<{ state: string }>('update.status', {})).state === 'done',
    );
  }, 30_000);

  it('a busy machine is not updated without force, and a second start is refused while running', async () => {
    const c = await start();
    await c.call('mock.setBusy', { count: 2 });
    expect(await c.call('update.start', { version: '0.99.0', force: false })).toEqual({
      started: false,
      busy: 2,
    });
    expect(await c.call('update.status', {})).toEqual({ state: 'idle' });
    expect(await c.call('update.start', { version: '0.99.0', force: true })).toEqual({
      started: true,
    });
    await expect(c.call('update.start', { version: '0.99.0', force: true })).rejects.toMatchObject({
      code: 'UPDATE_RUNNING',
    });
  }, 30_000);

  it('the main mock answers update.latest from THREADGARDEN_MOCK_LATEST', async () => {
    mock = await startMockService({ sessions: 3, installSignalHandlers: false });
    const c = (client = await TestClient.connect(mock.svc.port, mock.svc.token));
    expect(await c.call('update.latest', {})).toEqual({ version: '0.99.0' });
  });
});

describe('mock service --fake-tasmota', () => {
  it('a shutdown reaches the mock power-off, never systemctl', async () => {
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      written.push(String(chunk));
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      mock = await startMockService({
        remote: { port: 0, pairingCode: 'TEST-TEST-TEST' },
        fakeTasmota: { port: 0 },
        sessions: 3,
        port: await freePort(),
        token: 'mock-token',
        installSignalHandlers: false,
      });
      const c = (client = await TestClient.connect(mock.svc.port, 'mock-token'));
      await c.call('power.adopt', {
        config: {
          kind: 'tasmota-zigbee',
          address: mock.fakeTasmota!.address,
          device: 'MockPlug',
          offWatts: 5,
          minOffSeconds: 90,
          measured: { running: null, standby: null },
        },
        password: 'mock-switch',
      });
      await c.call('power.shutdown', { force: true });
      await eventually(async () => written.some((w) => w.includes('mock: would power off')));
    } finally {
      process.stderr.write = write;
    }
  });
});

describe('mock service: a machine that is away', () => {
  const PLUG: PowerConfig = {
    kind: 'tasmota-zigbee',
    address: '',
    device: 'MockPlug',
    offWatts: 5,
    minOffSeconds: 90,
    measured: { running: null, standby: null },
  };
  /** The remote mock with its plug, paired with a device; a link as the deliverer opens one. */
  const start = async () => {
    mock = await startMockService({
      remote: { port: 0, pairingCode: 'TEST-TEST-TEST' },
      fakeTasmota: { port: 0 },
      sessions: 3,
      installSignalHandlers: false,
    });
    const c = (client = await TestClient.connect(mock.svc.port, mock.svc.token));
    const paired = await pairWithMachine({
      address: '127.0.0.1',
      port: mock.svc.remote!.port,
      code: 'TEST-TEST-TEST',
      deviceName: 'Desk',
    });
    const machine = {
      id: paired.machine.id,
      name: paired.machine.name,
      address: '127.0.0.1',
      addresses: ['127.0.0.1'],
      port: mock.svc.remote!.port,
      certPem: paired.certPem,
      fingerprint: paired.fingerprint,
      deviceId: paired.deviceId,
      addedAt: 0,
      unlocked: true,
    };
    const connect = connectToMachine(
      { get: () => machine, token: () => paired.token },
      { linkTimeoutMs: 2_000 },
    );
    const plug = createSwitch({ ...PLUG, address: mock.fakeTasmota!.address }, 'mock-switch', {
      readWaitMs: 0,
    });
    return { c, connect: () => connect(machine.id), plug };
  };

  it('goAway drops the devices and answers none, its plug reads Off; switched on, it is back about 2 s later', async () => {
    const { c, connect, plug } = await start();
    const link = await connect();
    expect(await link!.request('hello', HELLO)).toMatchObject({ machine: { name: 'Ubuntu' } });
    expect(await plug.reading()).toMatchObject({ on: true, watts: 47 });

    await c.call('mock.goAway', {});
    // Its link is cut.
    await expect(link!.request('hello', HELLO)).rejects.toThrow();
    // Not reachable, as a PC without power: never a refusal, which would mean "pair again".
    expect(await connect()).toBeNull();
    expect(await plug.reading()).toMatchObject({ on: false, watts: 0 });

    await plug.setPower(true);
    const on = Date.now();
    expect(await connect()).toBeNull();
    const back = (await eventually(connect, 10_000))!;
    expect(Date.now() - on).toBeGreaterThanOrEqual(1_500);
    expect(await back.request('hello', HELLO)).toMatchObject({ machine: { name: 'Ubuntu' } });
    back.close();
  }, 30_000);

  it('comeBack lets the devices in again at once, with the plug on', async () => {
    const { c, connect, plug } = await start();
    await c.call('mock.goAway', {});
    expect(await connect()).toBeNull();
    await c.call('mock.comeBack', {});
    const link = await connect();
    expect(link).not.toBeNull();
    link!.close();
    expect(await plug.reading()).toMatchObject({ on: true, watts: 47 });
  }, 30_000);

  it('only the remote mock has them, for its own callers only', async () => {
    const { c } = await start();
    const asDevice = await mock!.svc.router.dispatch(
      { id: 1, method: 'mock.goAway', params: {} },
      { clientId: 't', origin: 'remote', deviceId: 'd' },
    );
    expect(asDevice).toMatchObject({ error: { code: 'METHOD_NOT_FOUND' } });
    await c.close();
    client = undefined;
    await mock!.svc.close();
    await mock!.removed;
    mock = await startMockService({ sessions: 3, installSignalHandlers: false });
    const main = (client = await TestClient.connect(mock.svc.port, mock.svc.token));
    await expect(main.call('mock.goAway', {})).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND' });
  }, 30_000);
});

describe('mock service: moving a chat (protocol 9)', () => {
  const started: MockService[] = [];
  afterEach(async () => {
    for (const m of started.splice(0)) {
      await m.svc.close();
      await m.removed;
    }
  });

  const ok = async <T = unknown>(m: MockService, method: string, params: unknown): Promise<T> => {
    const r = await m.svc.router.dispatch(
      { id: 1, method, params },
      { clientId: 't', origin: 'local' },
    );
    if ('error' in r) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
    return r.result as T;
  };
  const active = async (m: MockService) => (await ok<{ all: number }>(m, 'places.counts', {})).all;

  type Key = { subpath?: string; entries: { type: string; message?: { content?: unknown } }[] };
  /** A chat's export from `m`, every key of every part (then let go of). */
  const exported = async (m: MockService, sessionId: string, exportId: string): Promise<Key[]> => {
    const begun = await ok<{ parts: number }>(m, 'move.exportBegin', { sessionId, exportId });
    const keys: Key[] = [];
    for (let index = 0; index < begun.parts; index++) {
      keys.push(...(await ok<{ keys: Key[] }>(m, 'move.exportPart', { exportId, index })).keys);
    }
    return keys;
  };

  it('fakes clean git, moves a chat to the remote mock and keeps its first note’s plain reply in the store', async () => {
    const here = await startMockService({
      sessions: 30,
      projects: 3,
      bigSessionMessages: 4,
      port: await freePort(),
      token: 'mock-token',
      installSignalHandlers: false,
    });
    started.push(here);
    const there = await startMockService({
      remote: { port: 0, pairingCode: 'TEST-TEST-TEST' },
      installSignalHandlers: false,
    });
    started.push(there);
    await eventually(async () => (await active(here)) === 31);
    await eventually(async () => (await active(there)) === 20);

    // No real git runs on the mocks' folders (not on disk): each project is a clean clone on main.
    const id = 'session-25';
    expect(await ok(here, 'move.check', { sessionId: id })).toEqual({
      cwd: '/work/proj-1',
      busy: null,
      git: { kind: 'clean', branch: 'main', origin: 'https://github.com/owner/proj-1.git' },
    });
    expect(await ok(there, 'move.check', { sessionId: 'session-3' })).toMatchObject({
      git: { kind: 'clean', branch: 'main', origin: 'https://github.com/owner/tg-cli.git' },
    });

    // On the remote, a chat of that repo goes where New project would put it: in the mock's temp dir.
    const target = await ok<{ folder: string }>(there, 'move.target', {
      origin: 'https://github.com/owner/proj-1.git',
      repoName: 'proj-1',
      branch: 'main',
    });
    const createIn = join(dirname(there.dataDir), 'projects');
    expect(target).toEqual({ folder: join(createIn, 'proj-1'), matched: true, inUse: null });

    // The transfer, as the desktop drives it.
    const keys = await exported(here, id, 'export-1');
    await ok(there, 'move.importPart', {
      importId: 'i-1',
      sessionId: id,
      index: 0,
      parts: 1,
      keys,
    });
    await ok(there, 'move.commit', {
      importId: 'i-1',
      sessionId: id,
      cwd: target.folder,
      from: { machineId: 'this-pc', name: 'This PC' },
    });
    await ok(here, 'move.markMoved', {
      exportId: 'export-1',
      sessionId: id,
      begunAt: Date.now(),
      to: { machineId: 'ubuntu', name: REMOTE_MACHINE_NAME },
    });
    // The mock makes no folder for it.
    expect(existsSync(target.folder)).toBe(false);
    expect(await active(here)).toBe(30);
    await eventually(async () => (await active(there)) === 21);

    // The first note says "ask", yet gets the plain reply: no question blocks a move back.
    await ok(there, 'chat.send', {
      sessionId: id,
      text: '[Threadgarden] This chat moved from This PC to Ubuntu.\n\nIf so, stop and ask the owner.',
    });
    const reply = 'This is the Threadgarden mock service answering.';
    type Items = { items: { kind: string; markdown?: string; streaming?: boolean }[] };
    const items = await eventually(async () => {
      const { items } = await ok<Items>(there, 'chat.open', { sessionId: id, tail: 50 });
      const last = items.filter((i) => i.kind === 'assistantText').at(-1);
      const done = !!last?.markdown?.includes(reply) && !last.streaming;
      const idle = async () =>
        (await ok<{ busy: unknown }>(there, 'move.check', { sessionId: id })).busy === null;
      return done && (await idle()) ? items : null;
    }, 10_000);
    expect(items!.some((i) => i.kind === 'permissionRequest')).toBe(false);
    expect(items!.filter((i) => i.kind === 'assistantText').at(-1)?.markdown).toContain(reply);

    // Like the SDK, a store-backed turn is recorded in the store only: the move back carries it.
    expect(there.adapter.sessions.has(id)).toBe(false);
    const back = await exported(there, id, 'export-2');
    const said = (back[0]?.entries ?? []).map((e) => JSON.stringify(e.message?.content ?? ''));
    expect(said.some((s) => s.includes('[Threadgarden] This chat moved'))).toBe(true);
    expect(said.some((s) => s.includes(reply))).toBe(true);
    await ok(there, 'move.abort', { exportId: 'export-2' });

    // The mock's test reset: the chat is This PC's own again, and the remote lets go of its copy.
    expect(await ok(here, MOCK_FORGET_MOVES, {})).toEqual({});
    expect(await active(here)).toBe(31);
    expect(await ok(here, 'chat.open', { sessionId: id, tail: 1 })).toMatchObject({
      movedTo: null,
    });
    await ok(there, MOCK_FORGET_MOVES, {});
    await eventually(async () => (await active(there)) === 20);
    // A paired device can't call it.
    const remote = await there.svc.router.dispatch(
      { id: 2, method: MOCK_FORGET_MOVES, params: {} },
      { clientId: 't', origin: 'remote', deviceId: 'd' },
    );
    expect(remote).toMatchObject({ error: { code: 'METHOD_NOT_FOUND' } });
  }, 30_000);
});

describe('mock service MOCK_PHONE (phone plan, Task 11)', () => {
  it("answers like the phone's core, with the remote mock paired", async () => {
    const remoteMock = await startMockService({
      remote: { port: 0, pairingCode: 'TEST-TEST-TEST' },
      installSignalHandlers: false,
    });
    try {
      mock = await startMockService({
        phone: { pairWith: { port: remoteMock.svc.remote!.port, pairingCode: 'TEST-TEST-TEST' } },
        installSignalHandlers: false,
      });
      const c = (client = await TestClient.connect(mock.svc.port, mock.svc.token));
      // As the core says: an empty machine that isn't headless and can do nothing itself.
      const hello = await c.call<{ machine: Record<string, unknown> }>('hello', HELLO);
      expect(hello.machine).toEqual({
        id: expect.any(String),
        name: PHONE_NAME,
        platform: 'linux',
        headless: false,
        home: '',
        capabilities: [],
      });
      // Nothing of its own: no chats, no projects, no usage, no Claude Code.
      expect(await c.call('projects.list', {})).toEqual([]);
      expect(
        await c.call<{ items: unknown[] }>('sessions.list', {
          place: { kind: 'active' },
          limit: 50,
        }),
      ).toMatchObject({ items: [] });
      expect(await c.call('places.counts', {})).toMatchObject({ needsYou: 0, running: 0, all: 0 });
      expect(await c.call<{ windows: unknown[] }>('usage.get', {})).toMatchObject({ windows: [] });
      expect(await c.call('system.status', {})).toMatchObject({ claude: { found: false } });
      // The update check, with the release's APK as the core gives it.
      const latest = await c.call<{ version: string; url: string }>('update.latest', {});
      expect(latest.url).toBe(
        `https://github.com/JiriPlasek/ThreadGarden/releases/download/v${latest.version}/threadgarden-${latest.version}.apk`,
      );

      // What the core refuses, the mock refuses: every method of the core's contract table
      // (it changes as the core learns more, so the test reads it too, never a copy).
      const refused = refusedByThePhone();
      expect(refused).toEqual(expect.arrayContaining(['chat.create', 'analytics.get']));
      expect(refused).not.toContain('machines.list');
      for (const method of refused) {
        await expect(c.call(method, {}), method).rejects.toMatchObject({
          code: 'METHOD_NOT_FOUND',
        });
      }

      // The remote mock, paired and unlocked by the mock itself (the core holds the token).
      await mock.paired;
      const list = await c.call<{ name: string; unlocked: boolean }[]>('machines.list', {});
      expect(list).toEqual([
        expect.objectContaining({ name: REMOTE_MACHINE_NAME, unlocked: true }),
      ]);
      const r = await TestClient.connect(remoteMock.svc.port, remoteMock.svc.token);
      try {
        const devices = await r.call<{ name: string }[]>('devices.list', {});
        expect(devices.map((d) => d.name)).toEqual([PHONE_NAME]);
      } finally {
        await r.close();
      }
    } finally {
      await remoteMock.svc.close();
      await remoteMock.removed;
    }
  }, 30_000);
});

describe('mock service: ! commands', () => {
  const start = (remote = false) =>
    startMockService({
      sessions: 2,
      projects: 1,
      bigSessionMessages: 0,
      installSignalHandlers: false,
      ...(remote ? { remote: { port: 0, pairingCode: 'TEST-TEST-TEST' } } : {}),
    });

  const open = async () => {
    mock = await start();
    const c = (client = await TestClient.connect(mock.svc.port, mock.svc.token));
    const { sessionId } = await c.call<{ sessionId: string }>('chat.create', {
      cwd: '/work',
      text: 'hi',
    });
    await c.waitFor(chatStatus(sessionId, 'idle'), 10_000);
    const run = (command: string) =>
      c.call<{ runId: string }>('shell.start', { sessionId, command, cols: 80, rows: 24 });
    const ended = (runId: string) =>
      c.waitFor(
        (e) =>
          e.event === 'shell.run' &&
          (e.data as { runId: string; state: string }).runId === runId &&
          (e.data as { state: string }).state === 'ended',
        10_000,
      );
    const output = (runId: string) =>
      c.events
        .filter((e) => e.event === 'shell.output' && (e.data as { runId: string }).runId === runId)
        .map((e) => (e.data as { data: string }).data)
        .join('');
    return { c, sessionId, run, ended, output };
  };

  it('a ! command runs in the mock terminal and its output reaches the next reply', async () => {
    const { c, sessionId, run, ended, output } = await open();
    const { runId } = await run('ls');
    await ended(runId);
    expect(output(runId)).toContain('\u001b[34mdocs\u001b[0m');
    await eventually(
      async () =>
        itemsOf(c.events, sessionId).some(
          (i) => i.kind === 'system' && i.text.includes('package.json'),
        ),
      5_000,
    );
    // Appending starts no turn: still idle, and Claude has said nothing new.
    expect(itemsOf(c.events, sessionId).filter((i) => i.kind === 'assistantText')).toHaveLength(1);
    const before = c.events.length;
    await c.call('chat.send', { sessionId, text: 'what happened?' });
    await eventually(
      async () =>
        itemsOf(c.events, sessionId).filter((i) => i.kind === 'assistantText').length === 2,
      10_000,
    );
    await c.waitFor(
      (e) => c.events.indexOf(e) >= before && chatStatus(sessionId, 'idle')(e),
      10_000,
    );
    const replies = itemsOf(c.events, sessionId).filter((i) => i.kind === 'assistantText');
    expect((replies[1] as { markdown: string }).markdown).toMatch(
      /^I can see the output of `! ls`\./,
    );
  }, 30_000);

  it('sudo asks for a password and never shows it', async () => {
    const { c, sessionId, run, ended, output } = await open();
    const { runId } = await run('sudo apt upgrade');
    await eventually(async () => output(runId).includes('[sudo] password for mock: '), 5_000);
    await c.call('shell.input', { runId, data: 'hunter2-secret\r' });
    await eventually(async () => output(runId).includes('Do you want to continue? [Y/n] '), 5_000);
    expect(output(runId)).not.toContain('hunter2');
    await c.call('shell.input', { runId, data: '\r' });
    await ended(runId);
    expect(output(runId)).toContain('100%');
    expect(output(runId)).toContain('Done.');
    expect(output(runId)).not.toContain('hunter2');
    await eventually(
      async () =>
        itemsOf(c.events, sessionId).some((i) => i.kind === 'system' && i.text.includes('Done.')),
      5_000,
    );
    expect(JSON.stringify(itemsOf(c.events, sessionId))).not.toContain('hunter2');
    expect(JSON.stringify(c.events)).not.toContain('hunter2');
  }, 30_000);

  it('n aborts sudo with exit 1, and Ctrl-C ends sleep with 130', async () => {
    const { c, run, ended, output } = await open();
    const sudo = await run('sudo true');
    // Type after each prompt, as a person does: the fake drops what comes before.
    await eventually(async () => output(sudo.runId).includes('password for mock: '), 5_000);
    await c.call('shell.input', { runId: sudo.runId, data: 'pw\r' });
    await eventually(async () => output(sudo.runId).includes('[Y/n] '), 5_000);
    await c.call('shell.input', { runId: sudo.runId, data: 'n\r' });
    expect(await ended(sudo.runId)).toMatchObject({ data: { exitCode: 1 } });
    const sleep = await run('sleep 30');
    await c.call('shell.input', { runId: sleep.runId, data: '\u0003' });
    expect(await ended(sleep.runId)).toMatchObject({ data: { exitCode: 130 } });
  }, 30_000);

  it('the remote mock offers shell', async () => {
    mock = await start(true);
    client = await TestClient.connect(mock.svc.port, mock.svc.token);
    const hello = await client.call<{ machine: { capabilities: string[] } }>('hello', HELLO);
    expect(hello.machine.capabilities).toContain('shell');
    expect(hello.machine.capabilities).toContain('processes');
  }, 30_000);

  it("This PC's mock offers processes, with none running", async () => {
    mock = await start();
    client = await TestClient.connect(mock.svc.port, mock.svc.token);
    const hello = await client.call<{ machine: { capabilities: string[] } }>('hello', HELLO);
    expect(hello.machine.capabilities).toContain('processes');
    expect(await client.call('processes.all', {})).toEqual({ runs: [] });
  }, 30_000);
});

describe('mock service: signing in to Claude (protocol 14)', () => {
  const start = (remote: boolean) =>
    startMockService({
      sessions: remote ? 20 : 2,
      projects: 1,
      bigSessionMessages: 0,
      installSignalHandlers: false,
      ...(remote ? { remote: { port: 0, pairingCode: 'TEST-TEST-TEST' } } : {}),
    });
  const connect = async (remote: boolean) => {
    mock = await start(remote);
    return (client = await TestClient.connect(mock.svc.port, mock.svc.token));
  };
  type Account = {
    account: { email?: string; plan?: string } | null;
    expired: boolean;
    signingIn: boolean;
  };

  it('the mock signs out and signs back in with MOCK-CODE; and signs in with MOCK-CODE and refuses another', async () => {
    const c = await connect(false);
    const hello = await c.call<{ machine: { capabilities: string[] } }>('hello', HELLO);
    expect(hello.machine.capabilities).toContain('claude-login');
    expect(await c.call('claude.account', {})).toEqual({
      account: { kind: 'login', email: 'mock@example.com', plan: 'max' },
      expired: false,
      signingIn: false,
    });
    expect(await c.call('claude.signIn', {})).toEqual({
      url: 'https://claude.ai/oauth/authorize?mock=1',
    });
    expect((await c.call<Account>('claude.account', {})).signingIn).toBe(true);

    // A wrong code ends the sign-in.
    await expect(c.call('claude.signInCode', { code: 'nope' })).rejects.toMatchObject({
      code: 'LOGIN_FAILED',
      message: 'Invalid code',
    });
    expect((await c.call<Account>('claude.account', {})).signingIn).toBe(false);

    await c.call('claude.signIn', {});
    await c.call('claude.signInCancel', {});
    expect((await c.call<Account>('claude.account', {})).signingIn).toBe(false);

    await c.call('claude.signIn', {});
    const done = await c.call<{ account: unknown }>('claude.signInCode', { code: 'MOCK-CODE' });
    expect(done.account).toEqual({ kind: 'login', email: 'other@example.com', plan: 'pro' });
    expect(c.events.filter((e) => e.event === 'claude.account').at(-1)?.data).toEqual({
      account: { kind: 'login', email: 'other@example.com', plan: 'pro' },
      expired: false,
      signingIn: false,
    });

    // /logout signs out; signing in again with MOCK-CODE works.
    await c.call('claude.signOut', {});
    expect(c.events.filter((e) => e.event === 'claude.account').at(-1)?.data).toEqual({
      account: null,
      expired: false,
      signingIn: false,
    });
    await c.call('claude.signIn', {});
    expect(
      (await c.call<{ account: unknown }>('claude.signInCode', { code: 'MOCK-CODE' })).account,
    ).toEqual({ kind: 'login', email: 'other@example.com', plan: 'pro' });
    await c.call('claude.signOut', {});

    // The test reset puts the start back.
    await mock!.svc.router.dispatch(
      { id: 1, method: 'mock.claudeLoginReset', params: {} },
      { clientId: 'test', origin: 'local' },
    );
    expect((await c.call<Account>('claude.account', {})).account?.email).toBe('mock@example.com');
  }, 30_000);

  it('the remote mock starts expired and session-2 fails on login', async () => {
    const c = await connect(true);
    expect(await c.call<Account>('claude.account', {})).toMatchObject({
      account: { email: 'mock@example.com' },
      expired: true,
      signingIn: false,
    });
    const sessionId = 'session-2';
    const lines = () =>
      itemsOf(c.events, sessionId).filter(
        (i) => i.kind === 'system' && (i as { signIn?: boolean }).signIn === true,
      );
    // Indexed newest first: an older chat may not be known for a moment.
    await eventually(async () =>
      c.call('chat.open', { sessionId, tail: 50 }).then(
        () => true,
        () => false,
      ),
    );
    await c.call('chat.send', { sessionId, text: 'hello?' });
    await eventually(async () => lines().length === 1, 10_000);
    expect(lines()[0]).toMatchObject({
      level: 'error',
      text: `Claude Code isn't signed in on ${REMOTE_MACHINE_NAME}, or its sign-in expired.`,
      signIn: true,
    });

    await c.call('claude.signIn', {});
    await c.call('claude.signInCode', { code: 'MOCK-CODE' });
    await c.call('chat.send', { sessionId, text: 'and now?' });
    await eventually(
      async () =>
        itemsOf(c.events, sessionId).some(
          (i) =>
            i.kind === 'assistantText' &&
            (i as { markdown: string }).markdown.includes('Threadgarden mock service'),
        ),
      10_000,
    );
    expect(lines()).toHaveLength(1);
  }, 30_000);
});

describe('mock service: files in a chat', () => {
  it('gives the chats of proj-47 a real sample project with edits and a git change', async () => {
    mock = await startMockService({
      sessions: 100,
      projects: 50,
      bigSessionMessages: 0,
      port: await freePort(),
      token: 'mock-token',
      installSignalHandlers: false,
    });
    const root = mock.sampleProject;
    expect(root).toBeDefined();
    expect(root!.replace(/\\/g, '/')).toMatch(/\/proj-47$/);
    const c = (client = await TestClient.connect(mock.svc.port, 'mock-token'));
    await c.call('hello', HELLO);
    type Listing = { entries: { name: string; kind: string; ignored: boolean }[] };
    const top = await c.call<Listing>('files.list', { sessionId: 'session-47', path: '' });
    const ignored = Object.fromEntries(top.entries.map((e) => [e.name, e.ignored]));
    expect(ignored).toMatchObject({
      src: false,
      assets: false,
      notes: false,
      dist: true,
      'debug.log': true,
      'package.json': false,
    });
    expect(
      await c.call('files.read', { sessionId: 'session-47', path: 'notes/windows.txt' }),
    ).toMatchObject({ kind: 'text', eol: 'crlf' });
    expect(
      await c.call('files.read', { sessionId: 'session-47', path: 'assets/logo.png' }),
    ).toMatchObject({ kind: 'image', mime: 'image/png' });

    type Changes = {
      edited: { path: string }[];
      sinceStart: { files: { path: string; change: string }[] } | null;
    };
    const changes = await c.call<Changes>('files.changes', { sessionId: 'session-47' });
    // Only greet.ts's edit is on disk: math.ts is as it was, not listed.
    expect(changes.edited.map((f) => f.path)).toEqual(['src/greet.ts']);
    expect(changes.sinceStart?.files).toEqual([
      expect.objectContaining({ path: 'src/greet.ts', change: 'modified' }),
    ]);
    const other = await c.call<Changes>('files.changes', { sessionId: 'session-97' });
    // Its README.md edit isn't on disk: the file is as it was, not listed.
    expect(other.edited).toEqual([]);
    expect(
      await c.call('files.baseline', {
        sessionId: 'session-47',
        path: 'src/greet.ts',
        source: 'edited',
      }),
    ).toMatchObject({ kind: 'text', content: expect.stringContaining('(name: string): string') });
    // How the desktop's e2e finds it.
    expect(await c.call(MOCK_SAMPLE_PROJECT, {})).toEqual({
      path: root,
      sessionIds: ['session-47', 'session-97'],
    });
  }, 60_000);
});
