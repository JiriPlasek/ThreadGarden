import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Db } from '../../src/history/db.js';
import { startService, type ServiceHandle } from '../../src/main.js';
import { FakeAdapter, type FakeSession } from '../../src/testing/fake-adapter.js';
import { eventually } from '../e2e/ws-client.js';

let dir: string;
let svc: ServiceHandle | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tg-create-team-'));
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
const start = async (adapter: FakeAdapter) => {
  await mkdir(join(dir, 'claude'), { recursive: true });
  await mkdir(join(dir, 'work'), { recursive: true });
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => '[]',
    installSignalHandlers: false,
  });
};
const promptOf = (session: FakeSession): string => {
  const content = session.sent[0]!.message.content;
  return typeof content === 'string'
    ? content
    : content.map((b) => ('text' in b ? b.text : '')).join('');
};
const ids = () => ({ claudeId: randomUUID(), codexId: 'codex-' + randomUUID() });
const request = (
  { claudeId, codexId }: { claudeId: string; codexId: string },
  extra: Record<string, unknown> = {},
) => ({
  cwd: join(dir, 'work'),
  claude: { sessionId: claudeId, model: 'opus', effort: 'high', permissionMode: 'plan' },
  codex: { sessionId: codexId, model: 'codex:default', permissionMode: 'acceptEdits' },
  lead: 'claude',
  text: 'Check the redirect',
  mode: 'both',
  rounds: 1,
  ...extra,
});
const listed = async () =>
  (
    await ok<{ items: { sessionId: string }[] }>('sessions.list', {
      place: { kind: 'all' },
      limit: 20,
    })
  ).items;

it('creates a pending pair and starts only the lead for the first team turn', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const pair = ids();
  expect(await ok('chat.createTeam', request(pair))).toEqual({ sessionId: pair.claudeId });
  expect(adapter.started).toHaveLength(1);
  expect(await ok('chat.teamStatus', { sessionId: pair.codexId })).toMatchObject({
    running: true,
    current: 'claude',
  });
  const items = await listed();
  expect(items.map((i) => i.sessionId)).toEqual([pair.claudeId]);
});

it('the first team turn starts the pending lead with its saved choices', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const pair = ids();
  await ok('chat.createTeam', request(pair));
  const lead = adapter.lastSession();
  expect(lead.options).toMatchObject({
    sessionId: pair.claudeId,
    model: 'opus',
    effort: 'high',
    permissionMode: 'plan',
  });
  expect(promptOf(lead)).toContain('Check the redirect');
  expect(promptOf(lead)).toContain('[Threadgarden team · Claude · round 1]');
});

it('Codex leads when asked', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const pair = ids();
  expect(await ok('chat.createTeam', request(pair, { lead: 'codex' }))).toEqual({
    sessionId: pair.codexId,
  });
  expect(adapter.lastSession().options).toMatchObject({
    sessionId: pair.codexId,
    permissionMode: 'acceptEdits',
  });
  expect(await ok('chat.teamStatus', { sessionId: pair.claudeId })).toMatchObject({
    running: true,
    current: 'codex',
  });
});

it('a retry with the same ids returns the lead without a second run', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const pair = ids();
  await ok('chat.createTeam', request(pair));
  expect(await ok('chat.createTeam', request(pair))).toEqual({ sessionId: pair.claudeId });
  expect(adapter.started).toHaveLength(1);
});

it('refuses ids that already exist', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const pair = ids();
  await ok('chat.create', { sessionId: pair.claudeId, cwd: join(dir, 'work'), text: 'hi' });
  expect((await call('chat.createTeam', request(pair))).error?.code).toBe('INVALID_PARAMS');
});

it('refuses a Codex id on the Claude side without writing anything', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const pair = ids();
  const swapped = { claudeId: pair.codexId, codexId: 'codex-' + randomUUID() };
  expect((await call('chat.createTeam', request(swapped))).error?.code).toBe('INVALID_PARAMS');
  expect(await listed()).toEqual([]);
});

it('refuses when Codex is not runnable, before writing anything', async () => {
  const adapter = Object.assign(new FakeAdapter(), {
    requireCodex: vi.fn(async () => {
      throw new Error('no codex');
    }),
  });
  await start(adapter);
  const r = await call('chat.createTeam', request(ids()));
  expect(r.error).toBeDefined();
  expect(await listed()).toEqual([]);
  expect(adapter.started).toHaveLength(0);
});

it('removes the pair when the team does not start, and the same request then succeeds', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const pair = ids();
  const real = adapter.start.bind(adapter);
  let fail = true;
  adapter.start = (o) => {
    if (fail) {
      fail = false;
      throw new Error('spawn failed');
    }
    return real(o);
  };
  expect((await call('chat.createTeam', request(pair))).error).toBeDefined();
  await eventually(async () => (await listed()).length === 0);
  expect(await ok('chat.teamStatus', { sessionId: pair.claudeId })).toMatchObject({
    running: false,
  });
  expect(await ok('chat.createTeam', request(pair))).toEqual({ sessionId: pair.claudeId });
  expect(adapter.started).toHaveLength(1);
});

it('recreates a pair a crash left waiting with no team turn, instead of reporting it started', async () => {
  const adapter = readyAdapter();
  await start(adapter);
  const pair = ids();
  // A crash after the rows were written: the run never started and nothing cleaned up.
  const keep = vi.spyOn(Db.prototype, 'deleteSession').mockImplementation(() => {});
  const real = adapter.start.bind(adapter);
  let fail = true;
  adapter.start = (o) => {
    if (fail) {
      fail = false;
      throw new Error('spawn failed');
    }
    return real(o);
  };
  expect((await call('chat.createTeam', request(pair))).error).toBeDefined();
  keep.mockRestore();
  expect(await ok('chat.createTeam', request(pair))).toEqual({ sessionId: pair.claudeId });
  expect(adapter.started).toHaveLength(1);
  expect(await ok('chat.teamStatus', { sessionId: pair.claudeId })).toMatchObject({
    running: true,
  });
});
