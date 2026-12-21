import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openDb } from '../../src/history/db.js';
import { startService, type ServiceHandle, type StartOptions } from '../../src/main.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';
import { eventually } from '../e2e/ws-client.js';

/** `chat.create` with empty text: the chat starts without a first message. */
let dir: string;
let svc: ServiceHandle | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tg-create-empty-'));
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
const readyAdapter = () =>
  Object.assign(new FakeAdapter(), { requireCodex: vi.fn(async () => {}) });
const start = async (adapter: FakeAdapter, over: Partial<StartOptions> = {}) => {
  await mkdir(join(dir, 'claude'), { recursive: true });
  await mkdir(join(dir, 'work'), { recursive: true });
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => '[]',
    installSignalHandlers: false,
    ...over,
  });
};
const create = (extra: Record<string, unknown> = {}) =>
  ok<{ sessionId: string }>('chat.create', {
    cwd: join(dir, 'work'),
    text: '',
    model: 'opus',
    effort: 'high',
    permissionMode: 'plan',
    ...extra,
  });
const listed = async () =>
  (
    await ok<{ items: { sessionId: string }[] }>('sessions.list', {
      place: { kind: 'all' },
      limit: 20,
    })
  ).items.map((i) => i.sessionId);
const waiting = (id: string): boolean => {
  const db = openDb(join(dir, 'data', 'threadgarden.db'));
  try {
    return db.chatWaiting(id);
  } finally {
    db.close();
  }
};

it('starts the agent with the chosen model, effort and mode, and sends it nothing', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId } = await create();
  expect(adapter.started).toHaveLength(1);
  const session = adapter.lastSession();
  expect(session.options).toMatchObject({ model: 'opus', effort: 'high', permissionMode: 'plan' });
  expect(session.options.resume).toBeUndefined();
  expect(session.sent).toEqual([]);
  expect(await listed()).toEqual([sessionId]);
  const open = await ok<{ items: unknown[]; header: { permissionMode?: string } }>('chat.open', {
    sessionId,
    tail: 50,
  });
  expect(open.items).toEqual([]);
  expect(open.header.permissionMode).toBe('plan');
});

it('whitespace with no images counts as no message', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  await create({ text: '  \n' });
  expect(adapter.lastSession().sent).toEqual([]);
});

it('the first message goes to the waiting agent, names the chat and ends the wait', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId } = await create();
  expect(waiting(sessionId)).toBe(true);
  await ok('chat.send', { sessionId, text: 'Fix the login redirect' });
  expect(adapter.started).toHaveLength(1);
  expect(adapter.lastSession().sent).toHaveLength(1);
  expect(waiting(sessionId)).toBe(false);
});

it('a chat whose process stopped before its first message starts afresh with its choices', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId } = await create();
  await ok('chat.end', { sessionId });
  await ok('chat.send', { sessionId, text: 'hello' });
  expect(adapter.started).toHaveLength(2);
  const again = adapter.lastSession();
  expect(again.options).toMatchObject({
    sessionId,
    model: 'opus',
    effort: 'high',
    permissionMode: 'plan',
  });
  expect(again.options.resume).toBeUndefined();
  expect(again.sent).toHaveLength(1);
});

it('survives a service restart, then starts afresh on its first message', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId } = await create();
  await svc!.close();
  svc = undefined;
  const next = readyAdapter();
  await start(next);
  expect(await listed()).toEqual([sessionId]);
  await ok('chat.send', { sessionId, text: 'hello' });
  expect(next.lastSession().options).toMatchObject({
    sessionId,
    model: 'opus',
    effort: 'high',
    permissionMode: 'plan',
  });
  expect(next.lastSession().options.resume).toBeUndefined();
});

it('a Codex chat waits the same way', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId } = await create({
    model: 'codex:default',
    effort: 'medium',
    permissionMode: 'default',
  });
  expect(sessionId.startsWith('codex-')).toBe(true);
  expect(adapter.lastSession().sent).toEqual([]);
  await ok('chat.end', { sessionId });
  await ok('chat.send', { sessionId, text: 'hello' });
  expect(adapter.lastSession().options).toMatchObject({ sessionId, model: 'codex:default' });
});

it('refuses a missing folder and writes nothing', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const r = await call('chat.create', { cwd: join(dir, 'gone'), text: '' });
  expect(r.error?.code).toBe('NOT_FOUND');
  expect(adapter.started).toHaveLength(0);
  expect(await listed()).toEqual([]);
});

it('a message with text still starts the usual way', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const { sessionId } = await create({ text: 'Fix it' });
  expect(adapter.lastSession().sent).toHaveLength(1);
  expect(waiting(sessionId)).toBe(false);
});

it('removing an MCP server restarts a waiting chat as a new one with its choices', async () => {
  const adapter = readyAdapter();
  await start(adapter, { mcpConfig: { add: async () => {}, remove: async () => {} } });
  const { sessionId } = await create();
  const first = adapter.lastSession();
  const r = await ok<{ restartPending: boolean }>('mcp.remove', {
    sessionId,
    name: 'files',
    scope: 'local',
  });
  expect(r.restartPending).toBe(false);
  expect(first.closed).toBe(true);
  expect(adapter.started).toHaveLength(2);
  const again = adapter.lastSession();
  expect(again.options).toMatchObject({
    sessionId,
    model: 'opus',
    effort: 'high',
    permissionMode: 'plan',
  });
  expect(again.options.resume).toBeUndefined();
  expect(again.sent).toEqual([]);
  expect(waiting(sessionId)).toBe(true);
});

it('a ! command written to the transcript ends the wait: the chat resumes from then on', async () => {
  const adapter = readyAdapter();
  const pty = fakePtyFactory();
  await start(adapter, {
    shell: { pty: pty.factory, line: (c) => ({ file: 'sh', args: ['-c', c] }) },
  });
  const { sessionId } = await create();
  await ok('shell.start', { sessionId, command: 'ls', cols: 80, rows: 24 });
  expect(waiting(sessionId)).toBe(true);
  pty.last().emit('a.txt\r\n');
  pty.last().exit(0);
  await eventually(() => adapter.lastSession().sent.length === 2);
  expect(waiting(sessionId)).toBe(false);
  // The transcript Claude Code wrote for it.
  adapter.sessions.set(sessionId, {
    info: {
      sessionId,
      summary: '',
      lastModified: Date.now(),
      fileSize: 100,
      cwd: join(dir, 'work'),
    },
    messages: [],
  });
  await ok('chat.end', { sessionId });
  await ok('chat.send', { sessionId, text: 'hello' });
  expect(adapter.lastSession().options.resume).toBe(sessionId);
});
