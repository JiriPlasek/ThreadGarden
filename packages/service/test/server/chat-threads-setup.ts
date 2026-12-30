/**
 * What the tests of coordinator threads share: the real service wiring with a fake
 * adapter, real git and timers the test moves on.
 */
import { join } from 'node:path';
import type { ChatItem, ChatThread, ScheduledSend, ThreadPlan } from '@threadgarden/protocol';
import { afterEach, beforeEach, expect } from 'vitest';
import { callThreadTool } from '../../src/chat/thread-tools.js';
import { openDb, type Db } from '../../src/history/db.js';
import { startService, type ServiceHandle, type StartOptions } from '../../src/main.js';
import { FakeAdapter, type FakeSession } from '../../src/testing/fake-adapter.js';
import { assistantText, ManualTimers, result, sdk, settle } from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';
import { makeRepo, tmpProject } from '../vcs/helpers.js';

export const CODEX = 'codex-00000000-0000-4000-8000-000000000001';

export let dir: string;
export let repo: string;
export let svc: ServiceHandle | undefined;
export let adapter: FakeAdapter;
export let timers: ManualTimers;
export let ticks: (() => void)[];
let nextId = 1;
/** A new id for a message a test makes. */
export const newId = (): number => nextId++;
/** What the look for other processes of a chat waits for, before a chat is resumed. */
export let external: Promise<void>;
export let externalAsked: number;

/** `extra`: what this test starts it with besides. */
export const start = async (extra: Partial<StartOptions> = {}) => {
  ticks = [];
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => {
      externalAsked++;
      await external;
      return '[]';
    },
    sessionEnv: { PATH: '/usr/bin' },
    installSignalHandlers: false,
    clock: timers.now,
    sessionTimers: timers,
    setInterval: (fn) => {
      ticks.push(fn);
      return 1 as unknown as NodeJS.Timeout;
    },
    clearInterval: () => {},
    ...extra,
  });
};
export const stop = async () => {
  await svc?.close();
  svc = undefined;
};
/** The minute tick of the service. */
export const tick = () => ticks[0]!();

export const call = (method: string, params: unknown) =>
  svc!.router.dispatch(
    { id: nextId++, method, params },
    { clientId: 't', origin: 'local' },
  ) as Promise<{ result?: unknown; error?: { code: string; message: string } }>;
export const ok = async <T = unknown>(method: string, params: unknown): Promise<T> => {
  const r = await call(method, params);
  if (r.error) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
  return r.result as T;
};

/** The newest process of a chat. */
export const processOf = (id: string): FakeSession => {
  const s = adapter.started.filter((p) => p.options.sessionId === id || p.options.resume === id);
  if (s.length === 0) throw new Error(`no process of ${id}`);
  return s.at(-1)!;
};
export const runs = (id: string): boolean =>
  adapter.started.some((p) => p.options.sessionId === id || p.options.resume === id);
export const textsTo = (id: string): string[] =>
  adapter.started
    .filter((p) => p.options.sessionId === id || p.options.resume === id)
    .flatMap((p) => p.sent)
    .map((m) => {
      const { content } = m.message;
      return typeof content === 'string'
        ? content
        : content.map((c) => (c.type === 'text' ? c.text : '')).join('');
    });
export const reportsTo = (id: string) =>
  textsTo(id).filter((t) => t.startsWith('[Threadgarden threads'));

/** The fake keeps no history itself: a chat a restarted service must find again gets one. */
export const keep = (sessionId: string, cwd = repo) =>
  adapter.sessions.set(sessionId, {
    info: { sessionId, summary: 'kept', lastModified: timers.now(), cwd },
    messages: [],
  });

export const answer = (id: string, text = 'Done.', extra: Record<string, unknown> = {}) => {
  const p = processOf(id);
  p.emit(assistantText(`a-${nextId++}`, text));
  p.emit(result(`r-${nextId++}`, extra));
};

export const tools = (id: string) => processOf(id).options.threadgarden!;
export const threadsOf = (id: string): ChatThread[] => tools(id).threads!.list();
export const stateOf = (coordinator: string, id: string) =>
  threadsOf(coordinator).find((t) => t.sessionId === id)?.state;

export const coordinatorChat = async (sessionId?: string): Promise<string> => {
  const codex = sessionId === undefined ? {} : { sessionId, model: 'codex:default' };
  const r = await ok<{ sessionId: string }>('chat.create', {
    cwd: repo,
    text: 'Split it',
    ...codex,
  });
  return r.sessionId;
};

export const items = (...titles: string[]) =>
  titles.map((title) => ({ title, task: `Do ${title}`, agent: 'claude' as const }));

/** Proposes `threads` and approves them, or `plan` instead. */
export const propose = async (id: string, threads: ThreadPlan['threads'], plan?: ThreadPlan) => {
  const done = callThreadTool(tools(id), 'propose_threads', { threads });
  const request = await eventually(async () => {
    const { items: all } = await ok<{ items: ChatItem[] }>('chat.open', {
      sessionId: id,
      tail: 50,
    });
    return all.find((i) => i.kind === 'permissionRequest' && i.state === 'pending');
  });
  if (request?.kind !== 'permissionRequest') throw new Error('no request');
  await ok('chat.respond', {
    sessionId: id,
    requestId: request.requestId,
    decision: 'allow',
    ...(plan ? { updatedInput: plan } : {}),
  });
  const r = await done;
  expect(r.isError, r.content[0]!.text).toBeUndefined();
  return threadsOf(id);
};

/** A coordinator at rest, and its working threads. */
export const running = async (...titles: string[]) => {
  const c = await coordinatorChat();
  const threads = await propose(c, items(...titles));
  await eventually(() => threadsOf(c).every((t) => t.state !== 'working' || runs(t.sessionId)));
  answer(c, 'They are on it.');
  await settle();
  return { c, ids: threads.map((t) => t.sessionId) };
};

/** The usage limit refuses the running turn; gives when it resets. */
export const refuse = async (id: string): Promise<number> => {
  const resetsAt = Math.floor(timers.now() / 1000) + 3600;
  const p = processOf(id);
  p.emit(
    sdk({
      type: 'rate_limit_event',
      uuid: `rl-${nextId++}`,
      session_id: id,
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt },
    }),
  );
  p.emit(
    sdk({
      type: 'assistant',
      uuid: `refused-${nextId++}`,
      session_id: id,
      parent_tool_use_id: null,
      error: 'rate_limit',
      message: {
        id: `msg-${nextId}`,
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: "You've hit your limit" }],
      },
    }),
  );
  p.emit(result(`r-${nextId++}`, { is_error: true }));
  await settle();
  return resetsAt * 1000;
};
export const sends = async () => (await ok<{ items: ScheduledSend[] }>('scheduled.list', {})).items;

/** A second look at the service's own database. */
export const withDb = (run: (db: Db) => void) => {
  const db = openDb(join(dir, 'data', 'threadgarden.db'));
  try {
    run(db);
  } finally {
    db.close();
  }
};

/** A usage limit refuses a Codex turn as the adapter tells it: without a reset time. */
export const refuseCodex = async (id: string) => {
  const p = processOf(id);
  p.emit(
    sdk({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'current' },
    }),
  );
  p.emit(
    sdk({
      type: 'assistant',
      uuid: `error-${nextId++}`,
      message: {
        id: `error-${nextId}`,
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'Codex: usage limit reached' }],
      },
    }),
  );
  const uuid = `r-${nextId++}`;
  p.emit(sdk({ type: 'result', uuid, subtype: 'error_during_execution', is_error: true }));
  await settle();
};
/** What Codex answers when asked for its limits; `resetsAt` once it is reached. */
export const codexLimits = (resetsAt?: number) => async () => ({
  rate_limits_available: true,
  rate_limits: {
    five_hour: resetsAt
      ? { utilization: 100, resets_at: Math.floor(resetsAt / 1000), status: 'rejected' }
      : { utilization: 99, status: 'allowed_warning' },
  },
});
/** A coordinator at rest whose one thread runs on Codex. */
export const codexThread = async () => {
  const c = await coordinatorChat();
  const [t] = await propose(c, [{ title: 'Port', task: 'Port it', agent: 'codex' }]);
  await eventually(() => runs(t!.sessionId));
  answer(c);
  await settle();
  return { c, id: t!.sessionId, p: processOf(t!.sessionId) };
};
export const minutes = async (n: number) => {
  for (let i = 0; i < n; i++) {
    timers.advance(60_000);
    tick();
    await settle();
  }
};

/** What the look for other processes waits for from now on. */
export const holdExternal = (until: Promise<void>): void => {
  external = until;
};

/** A service with a repository of its own, and Threads on, for each test. */
export const useThreadService = (): void => {
  beforeEach(async () => {
    dir = tmpProject('tg-threads-');
    repo = makeRepo({ 'a.txt': 'a\n' });
    adapter = Object.assign(new FakeAdapter(), { requireCodex: async () => {} });
    external = Promise.resolve();
    externalAsked = 0;
    timers = new ManualTimers();
    timers.t = Date.UTC(2026, 11, 30, 10);
    await start();
    await ok('settings.set', { chatThreads: true });
  });
  afterEach(stop);
};
