import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Db } from '../../src/history/db.js';
import { startService, type ServiceHandle, type StartOptions } from '../../src/main.js';
import { FakeAdapter, type FakeSession } from '../../src/testing/fake-adapter.js';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import type { EventMsg } from '@threadgarden/protocol';
import { TestClient, eventually } from '../e2e/ws-client.js';
import {
  sdk,
  result as turnResult,
  assistantText,
  settle,
  started as taskStarted,
  ManualTimers,
} from '../chat/live-helpers.js';

let dir: string;
let svc: ServiceHandle | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tg-continue-'));
});
afterEach(async () => {
  await svc?.close();
  svc = undefined;
  await rm(dir, { recursive: true, force: true });
});
const call = async (method: string, params: unknown) =>
  svc!.router.dispatch(
    { id: 1, method, params },
    { clientId: 'test', origin: 'local' },
  ) as Promise<{ result?: unknown; error?: { code: string; message: string } }>;
const ok = async <T = unknown>(method: string, params: unknown): Promise<T> => {
  const r = await call(method, params);
  if (r.error) throw new Error(r.error.code + ': ' + r.error.message);
  return r.result as T;
};
const history = (adapter: FakeAdapter, id: string) => {
  adapter.sessions.set(id, {
    info: {
      sessionId: id,
      summary: 'Repair Safari login',
      cwd: dir,
      lastModified: 1,
      fileSize: 100,
    },
    messages: [
      {
        type: 'user',
        uuid: 'u1',
        session_id: id,
        message: { role: 'user', content: 'Fix the Safari login redirect' },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: id,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'The callback loses returnUrl' }],
        },
        parent_tool_use_id: null,
      },
    ] as SessionMessage[],
  });
};
const start = async (
  adapter: FakeAdapter,
  externalRun: () => Promise<string> = async () => '[]',
  overrides: Partial<StartOptions> = {},
  listed = adapter.sessions.size,
) => {
  await mkdir(join(dir, 'claude'), { recursive: true });
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun,
    installSignalHandlers: false,
    ...overrides,
  });
  await eventually(async () => (await ok<{ all: number }>('places.counts', {})).all === listed);
};
const readyAdapter = () =>
  Object.assign(new FakeAdapter(), { requireCodex: vi.fn(async () => {}) });
/** The first message a session was sent, as text. */
const promptOf = (session: FakeSession): string => {
  const content = session.sent[0]!.message.content;
  return typeof content === 'string'
    ? content
    : content.map((b) => ('text' in b ? b.text : '')).join('');
};
it.each(['claude', 'codex'])(
  'saves choices for a paused %s peer and applies them on resume',
  async (provider) => {
    const adapter = Object.assign(readyAdapter(), {
      getSessionHeader: async () => ({ model: provider === 'codex' ? 'codex:old' : 'sonnet' }),
      models: async () => [
        {
          value: 'codex:fast',
          displayName: 'Fast',
          description: '',
          supportedEffortLevels: ['high'],
          isDefault: true,
        },
      ],
    });
    const codex = provider === 'codex';
    const source = (codex ? 'codex-' : '') + randomUUID();
    const target = (codex ? '' : 'codex-') + randomUUID();
    const model = codex ? 'codex:fast' : 'opus';
    history(adapter, source);
    await start(adapter);
    const set = (method: 'chat.setModel' | 'chat.setEffort', value: string) =>
      call(method, { sessionId: source, value });
    expect((await set('chat.setModel', model)).error?.code).toBe('NOT_LIVE');
    await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
    const active = adapter.lastSession();
    expect((await set('chat.setModel', codex ? 'opus' : 'codex:fast')).error?.code).toBe(
      'INVALID_PARAMS',
    );
    expect((await set('chat.setEffort', 'bogus')).error?.code).toBe('INVALID_PARAMS');
    await ok('chat.setModel', { sessionId: source, value: model });
    await ok('chat.setEffort', { sessionId: source, value: 'high' });
    expect(await ok('chat.open', { sessionId: source, tail: 20 })).toMatchObject({
      header: { model, effort: 'high' },
    });
    expect(adapter.lastSession()).toBe(active);
    await ok('chat.switchAgent', { sessionId: target, targetSessionId: source });
    await ok('chat.send', { sessionId: source, text: 'Continue' });
    expect(adapter.lastSession().options).toMatchObject({ model, effort: 'high' });
  },
);
it.each(['claude', 'codex'])(
  'uses edits made after idle reclaim of a %s teammate',
  async (provider) => {
    const adapter = Object.assign(readyAdapter(), {
      models: async () => [
        {
          value: 'codex:fast',
          displayName: 'Fast',
          description: '',
          supportedEffortLevels: ['high'],
        },
      ],
    });
    const codex = provider === 'codex';
    const source = (codex ? 'codex-' : '') + randomUUID();
    const target = (codex ? '' : 'codex-') + randomUUID();
    history(adapter, source);
    await start(adapter);
    await ok('chat.wake', { sessionId: source });
    await ok('chat.setModel', { sessionId: source, value: codex ? 'codex:old' : 'sonnet' });
    await ok('chat.setEffort', { sessionId: source, value: 'medium' });
    await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
    svc!.host!.get(source)!.reclaim();
    const active = adapter.lastSession();
    const model = codex ? 'codex:fast' : 'opus';
    const effort = codex ? 'high' : 'max';
    await ok('chat.setModel', { sessionId: source, value: model });
    await ok('chat.setEffort', { sessionId: source, value: effort });
    expect(adapter.lastSession()).toBe(active);
    await ok('chat.switchAgent', { sessionId: target, targetSessionId: source });
    await ok('chat.send', { sessionId: source, text: 'Continue' });
    expect(adapter.lastSession().options).toMatchObject({ model, effort });
  },
);

it('drops a paused Codex peer’s saved effort that its new model lacks', async () => {
  const adapter = Object.assign(readyAdapter(), {
    getSessionHeader: async () => ({ model: 'codex:deep', effort: 'xhigh' }),
    models: async () => [
      {
        value: 'codex:deep',
        displayName: 'Deep',
        description: '',
        supportedEffortLevels: ['high', 'xhigh'],
        isDefault: true,
      },
      {
        value: 'codex:mini',
        displayName: 'Mini',
        description: '',
        supportedEffortLevels: ['high'],
      },
    ],
  });
  const source = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  await ok('chat.switchAgent', { sessionId: source, targetSessionId: randomUUID() });
  await ok('chat.setEffort', { sessionId: source, value: 'xhigh' });
  await ok('chat.setModel', { sessionId: source, value: 'codex:mini' });
  const { header } = await ok<{ header: { model?: string; effort?: string } }>('chat.open', {
    sessionId: source,
    tail: 20,
  });
  expect(header).toMatchObject({ model: 'codex:mini' });
  expect(header.effort).toBeUndefined();
  expect((await call('chat.setEffort', { sessionId: source, value: 'xhigh' })).error?.code).toBe(
    'INVALID_PARAMS',
  );
});
it.each(['claude', 'codex'])(
  'switches from %s in one sidebar entry, syncing only new turns',
  async (provider) => {
    const adapter = readyAdapter();
    const source = (provider === 'codex' ? 'codex-' : '') + randomUUID();
    const target = (provider === 'claude' ? 'codex-' : '') + randomUUID();
    history(adapter, source);
    await start(adapter);
    const params = { sessionId: source, targetSessionId: target };
    const sidebar = async () => {
      const list = await ok<{ items: { sessionId: string }[] }>('sessions.list', {
        place: { kind: 'all' },
        limit: 20,
      });
      return list.items.map((i) => i.sessionId);
    };
    await ok('chat.switchAgent', params);
    await ok('chat.switchAgent', params);
    expect(await sidebar()).toEqual([target]);
    expect(await ok('places.counts', {})).toMatchObject({ all: 1 });
    expect(await ok('chat.open', { sessionId: target, tail: 20 })).toMatchObject({
      summary: { agentPair: { peerId: source, activeId: target } },
      items: [],
    });
    const session = adapter.lastSession();
    expect(session.sent).toHaveLength(0);
    await ok('chat.send', { sessionId: target, text: 'Please review' });
    expect(promptOf(session)).toContain('callback loses returnUrl');
    expect(await ok('chat.open', { sessionId: target, tail: 20 })).toMatchObject({
      items: [{ text: 'Please review' }],
    });
    const back = { sessionId: target, targetSessionId: source };
    expect((await call('chat.switchAgent', back)).error?.code).toBe('TURN_BUSY');
    expect(session.interrupted).toBe(0);
    session.emit(turnResult('done'));
    await settle();
    await ok('chat.switchAgent', back);
    expect(await sidebar()).toEqual([source]);
    await ok('chat.send', { sessionId: source, text: 'Ready?' });
    const resumed = adapter.lastSession();
    expect(promptOf(resumed)).toContain('Please review');
    expect(promptOf(resumed)).not.toContain('callback loses returnUrl');
    resumed.emit(turnResult('again'));
    await settle();
    await ok('chat.switchAgent', params);
    await ok('chat.send', { sessionId: target, text: 'Continue' });
    expect(JSON.stringify(session.sent[1])).toContain('Ready?');
    expect(JSON.stringify(session.sent[1])).not.toContain('callback loses returnUrl');
  },
);

it('rejects stale sends, loops and wakes before starting or feeding an inactive agent', async () => {
  const adapter = readyAdapter();
  const source = randomUUID();
  const target = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
  for (const text of ['Stale tab', '/loop 1m check']) {
    const stale = await call('chat.send', { sessionId: source, text });
    expect(stale.error?.code).toBe('INACTIVE_AGENT');
  }
  expect((await call('chat.wake', { sessionId: source })).error?.code).toBe('INACTIVE_AGENT');
  const shell = { sessionId: source, command: 'ls', cols: 80, rows: 24 };
  expect((await call('shell.start', shell)).error?.code).toBe('INACTIVE_AGENT');
  expect(adapter.started).toHaveLength(1);
  const codex = adapter.lastSession();
  await ok('chat.switchAgent', { sessionId: target, targetSessionId: source });
  expect((await call('chat.send', { sessionId: target, text: 'Old tab' })).error?.code).toBe(
    'INACTIVE_AGENT',
  );
  expect(codex.sent).toHaveLength(0);
  await ok('chat.send', { sessionId: source, text: 'Active again' });
  expect(promptOf(adapter.lastSession())).toContain('Active again');
});

it('interrupts only on request, then keeps the original native session and its choices', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const target = 'codex-' + randomUUID();
  const { sessionId: source } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'First',
    model: 'sonnet',
    permissionMode: 'plan',
  });
  const session = adapter.lastSession();
  const params = { sessionId: source, targetSessionId: target };
  expect((await call('chat.switchAgent', params)).error?.code).toBe('TURN_BUSY');
  const switching = ok('chat.switchAgent', { ...params, interrupt: true });
  await eventually(() => session.interrupted === 1);
  session.emit(turnResult('stopped'));
  await switching;
  expect(adapter.lastSession().options.permissionMode).not.toBe('plan');
  await ok('chat.switchAgent', { sessionId: target, targetSessionId: source });
  await ok('chat.send', { sessionId: source, text: 'Continue now' });
  expect(session.sent).toHaveLength(2);
  expect(adapter.started).toHaveLength(2);
});

it('blocks a switch with a user send pending and refuses stale scheduling or moving after a switch', async () => {
  const adapter = readyAdapter();
  const sessionId = randomUUID();
  const targetSessionId = 'codex-' + randomUUID();
  history(adapter, sessionId);
  await start(adapter);
  const scheduled = { sessionId, text: 'Later', sendAt: Date.now() + 3600000 };
  const { id } = await ok<{ id: string }>('scheduled.create', scheduled);
  const params = { sessionId, targetSessionId };
  expect((await call('chat.switchAgent', params)).error).toMatchObject({
    code: 'TASKS_RUNNING',
    message: expect.stringContaining('scheduled messages'),
  });
  expect(adapter.started).toHaveLength(0);
  expect(await ok('scheduled.list', { sessionId })).toMatchObject({
    items: [{ id, state: 'pending' }],
  });
  await ok('scheduled.cancel', { id });
  await ok('chat.switchAgent', params);
  expect((await call('scheduled.create', scheduled)).error?.code).toBe('INACTIVE_AGENT');
  for (const method of ['move.check', 'move.exportBegin', 'move.commit']) {
    const result = await call(method, {
      sessionId,
      exportId: randomUUID(),
      importId: randomUUID(),
      cwd: dir,
      from: { machineId: 'origin', name: 'Origin' },
    });
    expect(result.error).toMatchObject({
      code: 'NOT_SUPPORTED',
      message: expect.stringContaining('switched agents'),
    });
  }
});

it('syncs only the new turns when an ended peer reopens with different history IDs', async () => {
  const adapter = readyAdapter();
  const source = randomUUID();
  const target = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  await ok('chat.send', { sessionId: source, text: 'Investigate this callback' });
  const peer = adapter.lastSession();
  peer.emit(assistantText('stream-block', 'Already shared investigation'));
  peer.emit(turnResult('done'));
  await settle();
  const params = { sessionId: source, targetSessionId: target };
  await ok('chat.switchAgent', params);
  await ok('chat.send', { sessionId: target, text: 'Review it' });
  const receiver = adapter.lastSession();
  expect(promptOf(receiver)).toContain('Already shared investigation');
  receiver.emit(turnResult('reviewed'));
  await settle();
  adapter.sessions.get(source)!.messages.push(
    ...([
      {
        type: 'user',
        uuid: 'saved-user',
        session_id: source,
        message: { role: 'user', content: 'Investigate this callback' },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'saved-reply',
        session_id: source,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Already shared investigation' }],
        },
        parent_tool_use_id: null,
      },
    ] as SessionMessage[]),
  );
  await ok('chat.end', { sessionId: source });
  await ok('chat.switchAgent', { sessionId: target, targetSessionId: source });
  await ok('chat.send', { sessionId: source, text: 'New work after reopening' });
  const resumed = adapter.lastSession();
  expect(resumed).not.toBe(peer);
  resumed.emit(turnResult('new-work'));
  await settle();
  await ok('chat.switchAgent', params);
  await ok('chat.send', { sessionId: target, text: 'Review latest' });
  const second = JSON.stringify(receiver.sent[1]);
  expect(second).toContain('New work after reopening');
  expect(second).not.toContain('Already shared investigation');
  expect(second).not.toContain('callback loses returnUrl');
});

it('refuses goal controls even on the active Codex side of a paired chat', async () => {
  const adapter = readyAdapter();
  const source = randomUUID();
  const target = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
  const goal = vi.fn(async () => ({ goal: null }));
  Object.assign(adapter.lastSession(), { codexGoal: goal });
  expect((await call('codex.goal', { sessionId: target, action: 'clear' })).error?.code).toBe(
    'INVALID_PARAMS',
  );
  expect(goal).not.toHaveBeenCalled();
});

it('does not pair a chat to an unrelated existing session', async () => {
  const adapter = readyAdapter();
  const source = randomUUID();
  const target = 'codex-' + randomUUID();
  history(adapter, source);
  history(adapter, target);
  await start(adapter);
  expect(
    (await call('chat.switchAgent', { sessionId: source, targetSessionId: target })).error?.code,
  ).toBe('INVALID_PARAMS');
  expect(adapter.started).toHaveLength(0);
});

const handoff = (target: string) => join(dir, 'data', 'handoffs', target, 'history.md');
const exists = async (p: string) => (await stat(p).catch(() => null)) !== null;

it.each(['claude', 'codex'] as const)(
  'continues %s in the opposite runtime with history and reciprocal links',
  async (provider) => {
    const adapter = readyAdapter();
    const source = (provider === 'codex' ? 'codex-' : '') + randomUUID();
    const target = (provider === 'claude' ? 'codex-' : '') + randomUUID();
    history(adapter, source);
    await start(adapter);
    const params = { sessionId: source, targetSessionId: target, stopSource: true };
    expect(await ok('chat.continue', params)).toEqual({ sessionId: target });
    const session = adapter.lastSession();
    expect(session.options.cwd).toBe(dir);
    expect(session.options.resume).toBeUndefined();
    expect(session.options.model).toBe(provider === 'claude' ? 'codex:default' : undefined);
    expect(session.options.permissionMode).not.toBe('bypassPermissions');
    const folder = join(dir, 'data', 'handoffs', target);
    const file = join(folder, 'history.md');
    // A Claude target may read exactly its history's folder; Codex reads it as it is.
    expect(session.options.additionalDirectories).toEqual(
      provider === 'codex' ? [folder] : undefined,
    );
    const prompt = promptOf(session);
    expect(prompt).toContain(`\n${file}\n`);
    expect(prompt).toContain('inspect');
    const exported = await readFile(file, 'utf8');
    expect(exported).toContain('Fix the Safari login redirect');
    expect(exported).toContain('callback loses returnUrl');
    expect(adapter.oneShots).toHaveLength(0);
    expect(await ok('chat.continue', params)).toEqual({ sessionId: target });
    expect(adapter.started).toHaveLength(1);
    const original = await ok<{ continuationLinks: { to: string[] } }>('chat.open', {
      sessionId: source,
      tail: 100,
    });
    expect(original.continuationLinks.to).toEqual([target]);
    const next = await ok<{ continuationLinks: { from: string } }>('chat.open', {
      sessionId: target,
      tail: 100,
    });
    expect(next.continuationLinks.from).toBe(source);
  },
);

it('ends an owned source process before starting the target and exports its live text', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId: source } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
    permissionMode: 'bypassPermissions',
  });
  const old = adapter.lastSession();
  old.emit(
    sdk({
      type: 'assistant',
      uuid: 'live-a',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Unfinished live investigation' }],
      },
    }),
  );
  await settle();
  const target = 'codex-' + randomUUID();
  const originalStart = adapter.start.bind(adapter);
  vi.spyOn(adapter, 'start').mockImplementation((options) => {
    expect(old.closed).toBe(true);
    return originalStart(options);
  });
  const indexed = vi.spyOn(adapter, 'getSessionInfo');
  await ok('chat.continue', { sessionId: source, targetSessionId: target, stopSource: true });
  expect(old.closed).toBe(true);
  // Ended the way chat.end ends a chat: the host lets it go and it is indexed.
  expect(svc!.host!.get(source)).toBeUndefined();
  expect(indexed.mock.calls.some(([id]) => id === source)).toBe(true);
  expect(adapter.lastSession().options.permissionMode).not.toBe('bypassPermissions');
  expect(await readFile(handoff(target), 'utf8')).toContain('Unfinished live investigation');
});

it('refuses a missing destination runtime before ending the source', async () => {
  const adapter = new FakeAdapter();
  await start(adapter);
  const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
  });
  const source = adapter.lastSession();
  const failed = await call('chat.continue', {
    sessionId,
    targetSessionId: 'codex-' + randomUUID(),
    stopSource: true,
  });
  expect(failed.error?.code).toBe('CODEX_MISSING');
  expect(source.closed).toBe(false);
});

it('rejects unsafe ids, same-runtime continuations and unknown sources without starting work', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  expect(
    (
      await call('chat.continue', {
        sessionId: 'source',
        targetSessionId: '../escape',
        stopSource: true,
      })
    ).error?.code,
  ).toBe('INVALID_PARAMS');
  expect(
    (
      await call('chat.continue', {
        sessionId: 'source',
        targetSessionId: randomUUID(),
        stopSource: true,
      })
    ).error?.code,
  ).toBe('INVALID_PARAMS');
  expect(
    (
      await call('chat.continue', {
        sessionId: 'missing',
        targetSessionId: 'codex-' + randomUUID(),
        stopSource: true,
      })
    ).error?.code,
  ).toBe('NOT_FOUND');
  expect(adapter.started).toHaveLength(0);
});

it('recovers an interrupted prepared handoff instead of returning a nonexistent chat', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const target = 'codex-' + randomUUID();
  const raw = new DatabaseSync(join(dir, 'data', 'threadgarden.db'));
  raw
    .prepare('INSERT INTO chat_continuations (session_id, source_session_id, at) VALUES (?, ?, ?)')
    .run(target, 'source', 1);
  raw.close();
  await ok('chat.continue', { sessionId: 'source', targetSessionId: target, stopSource: true });
  expect(adapter.started).toHaveLength(1);
  expect(adapter.lastSession().options.sessionId).toBe(target);
});

it('replaces an orphan handoff export left before target creation', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const target = 'codex-' + randomUUID();
  await mkdir(join(dir, 'data', 'handoffs', target), { recursive: true });
  await writeFile(handoff(target), 'Incomplete old export');
  await ok('chat.continue', { sessionId: 'source', targetSessionId: target, stopSource: true });
  expect(adapter.started).toHaveLength(1);
  expect(await readFile(handoff(target), 'utf8')).toContain('Fix the Safari login redirect');
});

it('fails instead of silently exporting only live items when established history cannot be read', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  await ok('chat.send', { sessionId: 'source', text: 'Continue investigating' });
  const read = adapter.getSessionMessages.bind(adapter);
  vi.spyOn(adapter, 'getSessionMessages').mockImplementation(async (id, options) => {
    if (id === 'source') throw new Error('History unavailable');
    return read(id, options);
  });
  const target = 'codex-' + randomUUID();
  const result = await call('chat.continue', {
    sessionId: 'source',
    targetSessionId: target,
    stopSource: true,
  });
  expect(result.error).toBeDefined();
  expect(adapter.started).toHaveLength(1);
  // The history is read before anything stops: the source keeps running, untouched.
  const running = adapter.lastSession();
  expect(running.closed).toBe(false);
  expect(running.interrupted).toBe(0);
  expect(svc!.host!.get('source')?.live).toBe(true);
  expect(await exists(handoff(target))).toBe(false);
  expect(svc!.moveLocks.isLocked('source')).toBe(false);
});

it('coalesces retries, rejects a conflicting source and locks source messages until the handoff ends', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  history(adapter, 'other-source');
  await start(adapter);
  let ready!: () => void;
  adapter.requireCodex.mockImplementation(
    () =>
      new Promise<void>((r) => {
        ready = r;
      }),
  );
  const target = 'codex-' + randomUUID();
  const params = { sessionId: 'source', targetSessionId: target, stopSource: true };
  const first = call('chat.continue', params);
  const retry = call('chat.continue', params);
  expect((await call('chat.continue', { ...params, sessionId: 'other-source' })).error?.code).toBe(
    'INVALID_PARAMS',
  );
  expect(
    (await call('chat.send', { sessionId: 'source', text: 'New concurrent task' })).error?.code,
  ).toBe('MOVING');
  ready();
  expect((await first).error).toBeUndefined();
  expect(await retry).toEqual(await first);
  expect(adapter.started).toHaveLength(1);
  expect(svc!.moveLocks.isLocked('source')).toBe(false);
});

it('refuses tracked background work without closing the source', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
  });
  const old = adapter.lastSession();
  old.emit(taskStarted('background-agent'));
  await settle();
  const result = await call('chat.continue', {
    sessionId,
    targetSessionId: 'codex-' + randomUUID(),
    stopSource: true,
  });
  expect(result.error?.code).toBe('TASKS_RUNNING');
  expect(old.closed).toBe(false);
  expect(adapter.started).toHaveLength(1);
});

it('requires an external source to be stopped and explicit confirmation to start any handoff', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter, async () =>
    JSON.stringify([
      { pid: 7, cwd: dir, kind: 'interactive', startedAt: 1, sessionId: 'source', status: 'busy' },
    ]),
  );
  const target = 'codex-' + randomUUID();
  expect(
    (
      await call('chat.continue', {
        sessionId: 'source',
        targetSessionId: target,
        stopSource: true,
      })
    ).error?.code,
  ).toBe('RESUME_BLOCKED');
  expect(
    (await call('chat.continue', { sessionId: 'source', targetSessionId: target })).error?.code,
  ).toBe('INVALID_PARAMS');
  expect(adapter.started).toHaveLength(0);
});

it('does not close a source later or start a target after an interrupt timeout', async () => {
  const timers = new ManualTimers();
  const adapter = readyAdapter();
  await start(adapter, async () => '[]', { sessionTimers: timers });
  const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
  });
  const source = adapter.lastSession();
  let interrupted!: () => void;
  vi.spyOn(source, 'interrupt').mockImplementation(
    () =>
      new Promise<void>((r) => {
        interrupted = r;
      }),
  );
  const pending = call('chat.continue', {
    sessionId,
    targetSessionId: 'codex-' + randomUUID(),
    stopSource: true,
  });
  await eventually(() => interrupted !== undefined);
  timers.advance(10_000);
  expect((await pending).error?.code).toBe('STOP_FAILED');
  expect(source.closed).toBe(false);
  interrupted();
  await settle();
  expect(source.closed).toBe(false);
  expect(adapter.started).toHaveLength(1);
});

it('keeps reciprocal links and retry identity after a service restart', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const target = 'codex-' + randomUUID();
  const params = { sessionId: 'source', targetSessionId: target, stopSource: true };
  await ok('chat.continue', params);
  await svc!.close();
  svc = undefined;
  const next = readyAdapter();
  history(next, 'source');
  history(next, target);
  await start(next);
  expect(await ok('chat.continue', params)).toEqual({ sessionId: target });
  expect(next.started).toHaveLength(0);
  const original = await ok<{ continuationLinks: { to: string[] } }>('chat.open', {
    sessionId: 'source',
    tail: 1,
  });
  expect(original.continuationLinks.to).toEqual([target]);
  const continued = await ok<{ continuationLinks: { from: string } }>('chat.open', {
    sessionId: target,
    tail: 1,
  });
  expect(continued.continuationLinks.from).toBe('source');
});

it('keeps a pair usable when the peer’s history writes its folder in another form', async () => {
  const adapter = readyAdapter();
  const source = randomUUID();
  const target = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
  await ok('chat.switchAgent', { sessionId: target, targetSessionId: source });
  await ok('chat.end', { sessionId: target });
  await svc!.close();
  svc = undefined;
  const next = readyAdapter();
  history(next, source);
  history(next, target);
  // Codex records C:\ where Claude Code records c:\ on Windows: still one folder.
  const flip = (d: string) => (d === d.toLowerCase() ? d.toUpperCase() : d.toLowerCase());
  next.sessions.get(target)!.info.cwd =
    process.platform === 'win32' ? dir.replace(/^[a-z]:/i, flip) : dir + '/';
  await start(next, undefined, {}, 1); // the pair is one conversation
  await ok('chat.send', { sessionId: source, text: 'Continue' });
  next.lastSession().emit(turnResult('done'));
  await settle();
  await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
});

it('hands queued messages to the target as pending instructions', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId: source } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
  });
  const old = adapter.lastSession();
  old.emit(
    sdk({
      type: 'assistant',
      uuid: 'live-a',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Looking into it' }] },
    }),
  );
  await settle();
  // Sent while the first turn runs: queued, never read by the source.
  expect(await ok('chat.send', { sessionId: source, text: 'Also update the changelog' })).toEqual({
    queued: true,
  });
  const target = 'codex-' + randomUUID();
  await ok('chat.continue', { sessionId: source, targetSessionId: target, stopSource: true });
  const exported = await readFile(handoff(target), 'utf8');
  expect(exported).toContain('Pending instructions');
  expect(exported).toContain('Also update the changelog');
  expect(exported.indexOf('Also update the changelog')).toBeLessThan(
    exported.indexOf('Looking into it'),
  );
});

it('refuses a source holding a /loop wake-up without stopping it', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Watch the deploy',
  });
  const old = adapter.lastSession();
  vi.spyOn(svc!.host!.get(sessionId)!, 'scheduled', 'get').mockReturnValue(true);
  const result = await call('chat.continue', {
    sessionId,
    targetSessionId: 'codex-' + randomUUID(),
    stopSource: true,
  });
  expect(result.error?.code).toBe('TASKS_RUNNING');
  expect(result.error?.message).toContain('/loop');
  expect(old.closed).toBe(false);
  expect(old.interrupted).toBe(0);
  expect(adapter.started).toHaveLength(1);
});

it('refuses a Claude target while Claude Code is signed out, before stopping the source', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  // A Claude chat's turn fails on login: this machine's sign-in is known to have expired.
  await ok('chat.create', { cwd: dir, text: 'Hello' });
  const claudeChat = adapter.lastSession();
  claudeChat.emit({
    type: 'assistant',
    uuid: 'a-login',
    session_id: 's',
    parent_tool_use_id: null,
    error: 'authentication_failed',
    message: {
      id: 'msg_login',
      role: 'assistant',
      content: [{ type: 'text', text: 'Not logged in. Please run /login' }],
    },
  } as never);
  claudeChat.emit(
    sdk({
      type: 'result',
      subtype: 'success',
      uuid: 'r-login',
      session_id: 's',
      is_error: true,
      result: 'Not logged in. Please run /login',
      duration_ms: 1,
      total_cost_usd: 0,
    }),
  );
  await settle();
  const { sessionId: source } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
    model: 'codex:default',
  });
  const codexChat = adapter.lastSession();
  const result = await call('chat.continue', {
    sessionId: source,
    targetSessionId: randomUUID(),
    stopSource: true,
  });
  expect(result.error?.code).toBe('SIGNED_OUT');
  expect(codexChat.closed).toBe(false);
  expect(adapter.started).toHaveLength(2);
});

it("deletes the handoff once the target's first turn ends", async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const target = 'codex-' + randomUUID();
  await ok('chat.continue', { sessionId: 'source', targetSessionId: target, stopSource: true });
  expect(await exists(handoff(target))).toBe(true);
  adapter.lastSession().emit(
    sdk({
      type: 'result',
      subtype: 'success',
      uuid: 'r1',
      session_id: target,
      is_error: false,
      duration_ms: 1,
      total_cost_usd: 0,
    }),
  );
  await eventually(async () => !(await exists(join(dir, 'data', 'handoffs', target))));
});

it("sends both chats' links when the target starts, and never shows one to a chat that is gone", async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const client = await TestClient.connect(svc!.port, svc!.token);
  try {
    const target = 'codex-' + randomUUID();
    await ok('chat.continue', { sessionId: 'source', targetSessionId: target, stopSource: true });
    const linked = (id: string) => (e: EventMsg) =>
      e.event === 'chat.continuation' && (e.data as { sessionId: string }).sessionId === id;
    expect((await client.waitFor(linked('source'))).data).toEqual({
      sessionId: 'source',
      links: { to: [target] },
    });
    expect((await client.waitFor(linked(target))).data).toEqual({
      sessionId: target,
      links: { from: 'source', to: [] },
    });
  } finally {
    await client.close();
  }
  // Links whose target this machine doesn't know (it failed to start, then a restart).
  const raw = new DatabaseSync(join(dir, 'data', 'threadgarden.db'));
  const insert = raw.prepare(
    'INSERT INTO chat_continuations (session_id, source_session_id, at) VALUES (?, ?, ?)',
  );
  insert.run('codex-' + randomUUID(), 'source', Date.now());
  const old = 'codex-' + randomUUID();
  insert.run(old, 'source', Date.now() - 2 * 24 * 60 * 60_000);
  raw.close();
  const opened = await ok<{ continuationLinks: { to: string[] } }>('chat.open', {
    sessionId: 'source',
    tail: 10,
  });
  expect(opened.continuationLinks.to).toHaveLength(1);
  // One unknown for more than a day is forgotten; a recent one waits for the index.
  const check = new DatabaseSync(join(dir, 'data', 'threadgarden.db'));
  const rows = check
    .prepare('SELECT session_id FROM chat_continuations WHERE source_session_id = ?')
    .all('source') as { session_id: string }[];
  check.close();
  expect(rows.map((r) => r.session_id)).not.toContain(old);
  expect(rows).toHaveLength(2);
});

it('records no link when the target fails to start', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const target = 'codex-' + randomUUID();
  vi.spyOn(svc!.host!, 'create').mockImplementation(() => {
    throw new Error('spawn failed');
  });
  const result = await call('chat.continue', {
    sessionId: 'source',
    targetSessionId: target,
    stopSource: true,
  });
  expect(result.error).toBeDefined();
  const opened = await ok<{ continuationLinks: { to: string[] } }>('chat.open', {
    sessionId: 'source',
    tail: 10,
  });
  expect(opened.continuationLinks.to).toEqual([]);
  expect(await exists(join(dir, 'data', 'handoffs', target))).toBe(false);
});

it("gives a Claude target its history's folder on every start until a good turn", async () => {
  const adapter = readyAdapter();
  const source = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  const target = randomUUID();
  const folder = join(dir, 'data', 'handoffs', target);
  await ok('chat.continue', { sessionId: source, targetSessionId: target, stopSource: true });
  expect(adapter.lastSession().options.additionalDirectories).toEqual([folder]);
  const finish = (uuid: string, extra: Record<string, unknown> = {}) =>
    adapter.lastSession().emit(
      sdk({
        type: 'result',
        subtype: 'success',
        uuid,
        session_id: target,
        is_error: false,
        duration_ms: 1,
        total_cost_usd: 0,
        ...extra,
      }),
    );
  // A usage limit: the history was never read, and the next process may still read it.
  finish('r-limit', { is_error: true, result: 'usage limit' });
  await settle();
  history(adapter, target);
  await ok('chat.end', { sessionId: target });
  await ok('chat.send', { sessionId: target, text: 'Try again' });
  expect(adapter.lastSession().options.resume).toBe(target);
  expect(adapter.lastSession().options.additionalDirectories).toEqual([folder]);
  // A good turn: the history goes, and so does the grant.
  finish('r-ok');
  await eventually(async () => !(await exists(folder)));
  await ok('chat.end', { sessionId: target });
  await ok('chat.send', { sessionId: target, text: 'Carry on' });
  expect(adapter.lastSession().options.resume).toBe(target);
  expect(adapter.lastSession().options.additionalDirectories).toBeUndefined();
});

it('leaves a queued message the stopping turn took up out of the pending instructions', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId: source } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
  });
  const old = adapter.lastSession();
  await ok('chat.send', { sessionId: source, text: 'TAKEN UP AT THE END' });
  const queued = await ok<{ queued: { id: string }[] }>('chat.open', {
    sessionId: source,
    tail: 10,
  });
  const id = queued.queued[0]!.id;
  const interrupt = old.interrupt.bind(old);
  vi.spyOn(old, 'interrupt').mockImplementation(async () => {
    // The turn takes the queued message up just before it stops.
    old.emit(
      sdk({
        type: 'result',
        subtype: 'success',
        uuid: 'r-take',
        session_id: source,
        is_error: false,
        duration_ms: 1,
        total_cost_usd: 0,
        user_message_uuids: [id],
      }),
    );
    await settle();
    await interrupt();
  });
  const target = 'codex-' + randomUUID();
  await ok('chat.continue', { sessionId: source, targetSessionId: target, stopSource: true });
  const exported = await readFile(handoff(target), 'utf8');
  expect(exported.split('TAKEN UP AT THE END')).toHaveLength(2);
  expect(exported).not.toContain('Pending instructions');
});

it('keeps the handoff through a failed first turn and deletes it after a good one', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const target = 'codex-' + randomUUID();
  await ok('chat.continue', { sessionId: 'source', targetSessionId: target, stopSource: true });
  const session = adapter.lastSession();
  const end = (uuid: string, extra: Record<string, unknown>) =>
    session.emit(
      sdk({
        type: 'result',
        subtype: 'success',
        uuid,
        session_id: target,
        is_error: false,
        duration_ms: 1,
        total_cost_usd: 0,
        ...extra,
      }),
    );
  // A usage limit or an overloaded API: the target never read the file.
  end('r-limit', { subtype: 'error_during_execution', is_error: true });
  await settle();
  end('r-error', { is_error: true, result: 'API Error: 529 Overloaded' });
  await settle();
  expect(await exists(handoff(target))).toBe(true);
  end('r-ok', {});
  await eventually(async () => !(await exists(join(dir, 'data', 'handoffs', target))));
});

it('exports what the turn adds while it is being stopped exactly once', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId: source } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
  });
  const old = adapter.lastSession();
  old.emit(
    sdk({
      type: 'assistant',
      uuid: 'live-a',
      message: { role: 'assistant', content: [{ type: 'text', text: 'EARLIER WORDS' }] },
    }),
  );
  await settle();
  const interrupt = old.interrupt.bind(old);
  vi.spyOn(old, 'interrupt').mockImplementation(async () => {
    // Written after the first export, before the turn stops.
    old.emit(
      sdk({
        type: 'assistant',
        uuid: 'live-b',
        message: { role: 'assistant', content: [{ type: 'text', text: 'LATE WORDS' }] },
      }),
    );
    await settle();
    await interrupt();
  });
  const target = 'codex-' + randomUUID();
  await ok('chat.continue', { sessionId: source, targetSessionId: target, stopSource: true });
  const exported = await readFile(handoff(target), 'utf8');
  expect(exported.split('LATE WORDS')).toHaveLength(2);
  expect(exported.split('EARLIER WORDS')).toHaveLength(2);
});

it('refuses nothing once the turn is stopped: a task started meanwhile does not undo it', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId: source } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
  });
  const old = adapter.lastSession();
  const interrupt = old.interrupt.bind(old);
  vi.spyOn(old, 'interrupt').mockImplementation(async () => {
    old.emit(taskStarted('late-task'));
    await settle();
    await interrupt();
  });
  const target = 'codex-' + randomUUID();
  expect(
    await ok('chat.continue', { sessionId: source, targetSessionId: target, stopSource: true }),
  ).toEqual({ sessionId: target });
  expect(old.closed).toBe(true);
  expect(adapter.lastSession().options.sessionId).toBe(target);
});

it('says nothing was continued when the turn does not stop in time', async () => {
  const timers = new ManualTimers();
  const adapter = readyAdapter();
  await start(adapter, async () => '[]', { sessionTimers: timers });
  const { sessionId } = await ok<{ sessionId: string }>('chat.create', {
    cwd: dir,
    text: 'Fix login',
  });
  const stopping = vi
    .spyOn(adapter.lastSession(), 'interrupt')
    .mockImplementation(() => new Promise(() => {}));
  const pending = call('chat.continue', {
    sessionId,
    targetSessionId: 'codex-' + randomUUID(),
    stopSource: true,
  });
  await eventually(() => stopping.mock.calls.length > 0);
  await settle();
  timers.advance(10_000);
  const result = await pending;
  expect(result.error?.code).toBe('STOP_FAILED');
  expect(result.error?.message).toContain('Nothing was continued');
  expect(svc!.host!.get(sessionId)?.live).toBe(true);
});

it('a link that failed to record fails before the target starts, and a retry works', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const target = 'codex-' + randomUUID();
  vi.spyOn(Db.prototype, 'recordContinuation').mockImplementationOnce(() => {
    throw new Error('disk full');
  });
  const params = { sessionId: 'source', targetSessionId: target, stopSource: true };
  expect((await call('chat.continue', params)).error).toBeDefined();
  expect(adapter.started).toHaveLength(0);
  expect(await ok('chat.continue', params)).toEqual({ sessionId: target });
  expect(adapter.started).toHaveLength(1);
  const opened = await ok<{ continuationLinks: { to: string[] } }>('chat.open', {
    sessionId: 'source',
    tail: 10,
  });
  expect(opened.continuationLinks.to).toEqual([target]);
});

it('once the target runs, a later failure neither fails the request nor breaks a retry', async () => {
  const adapter = readyAdapter();
  history(adapter, 'source');
  await start(adapter);
  const target = 'codex-' + randomUUID();
  vi.spyOn(Db.prototype, 'markSeen').mockImplementationOnce(() => {
    throw new Error('database is locked');
  });
  const params = { sessionId: 'source', targetSessionId: target, stopSource: true };
  expect(await ok('chat.continue', params)).toEqual({ sessionId: target });
  expect(await ok('chat.continue', params)).toEqual({ sessionId: target });
  expect(adapter.started).toHaveLength(1);
  const opened = await ok<{ continuationLinks: { to: string[] } }>('chat.open', {
    sessionId: 'source',
    tail: 10,
  });
  expect(opened.continuationLinks.to).toEqual([target]);
});

it('shows a team follow-up on both sessions and withdraws it with its images', async () => {
  const adapter = readyAdapter();
  const source = randomUUID();
  const target = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
  const params = { sessionId: target, mode: 'both', rounds: 1 };
  await ok('chat.teamSend', { ...params, text: 'Start' });
  const followUp = { text: 'Review', images: [{ mediaType: 'image/png', data: 'abcd' }] };
  await ok('chat.teamSend', { ...params, ...followUp });
  const status = await ok<{ queued: { id: string }[] }>('chat.teamStatus', { sessionId: source });
  expect(status.queued).toMatchObject([{ text: 'Review', imageCount: 1 }]);
  expect(await ok('chat.teamStatus', { sessionId: target })).toEqual(status);
  expect(await ok('chat.withdraw', { sessionId: target, messageId: status.queued[0]!.id })).toEqual(
    followUp,
  );
  expect(await ok('chat.teamStatus', { sessionId: source })).not.toHaveProperty('queued');
  await ok('chat.teamStop', { sessionId: target });
});

it('runs a team on a paired conversation from a remote client and passes the finished reply to its peer', async () => {
  const adapter = readyAdapter();
  const source = randomUUID();
  const target = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
  const result = await svc!.router.dispatch(
    {
      id: 9,
      method: 'chat.teamSend',
      params: { sessionId: target, mode: 'both', rounds: 1, text: 'Check the redirect' },
    },
    { clientId: 'phone', origin: 'remote', deviceId: 'phone' },
  );
  expect(result).toMatchObject({ result: {} });
  expect(promptOf(adapter.lastSession())).toContain('Check the redirect');
  expect((await call('chat.send', { sessionId: source, text: 'race' })).error?.code).toBe(
    'TEAM_BUSY',
  );
  expect(
    (await call('chat.switchAgent', { sessionId: target, targetSessionId: source })).error?.code,
  ).toBe('TEAM_BUSY');
  const finish = (sessionId: string, text: string) => {
    adapter.lastSession().emit(
      sdk({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: sessionId,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      }),
    );
    adapter.lastSession().emit(
      sdk({
        type: 'result',
        subtype: 'success',
        uuid: randomUUID(),
        session_id: sessionId,
        is_error: false,
        duration_ms: 2,
        total_cost_usd: 0,
      }),
    );
  };
  finish(target, 'Codex checked the redirect.');
  await eventually(async () => adapter.started.length === 2);
  expect(promptOf(adapter.lastSession())).toContain('Codex checked the redirect.');
  expect(promptOf(adapter.lastSession())).not.toContain('Threadgarden team \u00B7 Codex');
  expect(await ok('chat.teamStatus', { sessionId: source })).toMatchObject({
    running: true,
    current: 'claude',
  });
  expect(await ok('sessions.list', { place: { kind: 'all' }, limit: 20 })).toMatchObject({
    items: [{ sessionId: target, status: 'working' }],
  });
  finish(source, 'Confirmed by Claude.');
  await eventually(
    async () => !(await ok<{ running: boolean }>('chat.teamStatus', { sessionId: target })).running,
  );
  expect(await ok('chat.teamStatus', { sessionId: target })).toEqual({ running: false });
});

it.each(['claude', 'codex'] as const)(
  "runs the %s lead's peer turns in the lead's permission mode",
  async (lead) => {
    const adapter = readyAdapter();
    const claude = randomUUID();
    const codex = 'codex-' + randomUUID();
    history(adapter, claude);
    await start(adapter);
    await ok('chat.switchAgent', { sessionId: claude, targetSessionId: codex });
    const codexSession = adapter.lastSession();
    // The peer was started in the new-chat default ("Ask before acting").
    expect(codexSession.permissionMode).toBe('default');
    if (lead === 'claude')
      await ok('chat.switchAgent', { sessionId: codex, targetSessionId: claude });
    const leadId = lead === 'claude' ? claude : codex;
    const peerId = lead === 'claude' ? codex : claude;
    if (lead === 'claude') await ok('chat.wake', { sessionId: claude });
    await ok('chat.setPermissionMode', { sessionId: leadId, value: 'bypassPermissions' });
    await ok('chat.teamSend', {
      sessionId: leadId,
      mode: 'delegate',
      rounds: 1,
      text: `@${lead === 'claude' ? 'Codex' : 'Claude'} run the checks`,
    });
    const peer = adapter.started.find((s) => s.sent.length > 0)!;
    expect(promptOf(peer)).toContain('run the checks');
    expect(peer.permissionMode).toBe('bypassPermissions');
    expect(await ok('chat.open', { sessionId: peerId, tail: 20 })).toMatchObject({
      header: { permissionMode: 'bypassPermissions' },
    });
    await ok('chat.teamStop', { sessionId: leadId });
  },
);

const startPeerTurn = async () => {
  const adapter = readyAdapter();
  const source = randomUUID();
  const target = 'codex-' + randomUUID();
  history(adapter, source);
  await start(adapter);
  await ok('chat.switchAgent', { sessionId: source, targetSessionId: target });
  const codex = adapter.lastSession();
  await ok('chat.teamSend', {
    sessionId: target,
    mode: 'delegate',
    rounds: 1,
    text: '@Claude review this',
  });
  const claude = adapter.lastSession();
  expect(promptOf(claude)).toContain('review this');
  expect(codex.sent).toHaveLength(0);
  return { source, target, codex, claude };
};

it('only lets the coordinator deliver a team turn to the inactive peer', async () => {
  const { source, target, claude } = await startPeerTurn();
  const stale = { sessionId: source, text: 'Old tab', team: true };
  expect((await call('chat.send', stale)).error?.code).toBe('TEAM_BUSY');
  claude.emit(turnResult('done'));
  await eventually(
    async () => !(await ok<{ running: boolean }>('chat.teamStatus', { sessionId: target })).running,
  );
  expect((await call('chat.send', stale)).error?.code).toBe('INACTIVE_AGENT');
  expect(claude.sent).toHaveLength(1);
});

it('holds a scheduled send on the reserved idle partner until the team finishes', async () => {
  const { target, codex, claude } = await startPeerTurn();
  const pending = async () =>
    (await ok<{ items: unknown[] }>('scheduled.list', { sessionId: target })).items;
  // create returns the row immediately after checking due sends. If the busy guard
  // is missing, it already says "sending" before TEAM_BUSY puts it back to pending.
  const created = await ok('scheduled.create', {
    sessionId: target,
    text: 'Follow up',
    sendAt: Date.now(),
  });
  expect(created).toMatchObject({ state: 'pending' });
  await settle();
  expect(await pending()).toMatchObject([{ state: 'pending' }]);
  expect(codex.sent).toHaveLength(0);
  claude.emit(turnResult('done'));
  await eventually(() => codex.sent.length === 1);
  expect(promptOf(codex)).toContain('Follow up');
  codex.emit(turnResult('done'));
  await eventually(async () => (await pending()).length === 0);
});

it.each(['chat.interrupt', 'chat.end'])(
  '%s on the idle partner stops the working agent',
  async (method) => {
    const { target, codex, claude } = await startPeerTurn();
    await ok(method, { sessionId: target });
    expect(claude.interrupted).toBe(1);
    // Allow a reply poll while the interrupted provider is still working.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await ok('chat.teamStatus', { sessionId: target })).toMatchObject({ running: true });
    claude.emit(turnResult('stopped'));
    await eventually(
      async () =>
        !(await ok<{ running: boolean }>('chat.teamStatus', { sessionId: target })).running,
    );
    expect(codex.sent).toHaveLength(0);
    expect(codex.closed).toBe(method === 'chat.end');
  },
);
