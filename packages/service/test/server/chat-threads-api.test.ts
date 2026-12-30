/** Coordinator threads on the real service wiring, with a fake adapter and real git. */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { ChatItem, ChatThread, ScheduledSend, ThreadPlan } from '@threadgarden/protocol';
import { LIMIT_RESET_MARGIN_MS } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callThreadTool, THREADS_OFF } from '../../src/chat/thread-tools.js';
import { ThreadStore } from '../../src/coordinator/store.js';
import { openDb, type Db } from '../../src/history/db.js';
import { startService, type ServiceHandle } from '../../src/main.js';
import { FakeAdapter, type FakeSession } from '../../src/testing/fake-adapter.js';
import {
  assistantText,
  init,
  lifecycle,
  ManualTimers,
  notification,
  result,
  sdk,
  settle,
  started,
} from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';
import { hasGit, makeRepo, put, sh, tmpProject } from '../vcs/helpers.js';

const CODEX = 'codex-00000000-0000-4000-8000-000000000001';

let dir: string;
let repo: string;
let svc: ServiceHandle | undefined;
let adapter: FakeAdapter;
let timers: ManualTimers;
let ticks: (() => void)[];
let nextId = 1;
/** What the look for other processes of a chat waits for, before a chat is resumed. */
let external: Promise<void>;
let externalAsked: number;

const start = async () => {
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
  });
};
const stop = async () => {
  await svc?.close();
  svc = undefined;
};
/** The minute tick of the service. */
const tick = () => ticks[0]!();

const call = (method: string, params: unknown) =>
  svc!.router.dispatch(
    { id: nextId++, method, params },
    { clientId: 't', origin: 'local' },
  ) as Promise<{ result?: unknown; error?: { code: string; message: string } }>;
const ok = async <T = unknown>(method: string, params: unknown): Promise<T> => {
  const r = await call(method, params);
  if (r.error) throw new Error(`${method}: ${r.error.code} ${r.error.message}`);
  return r.result as T;
};

/** The newest process of a chat. */
const processOf = (id: string): FakeSession => {
  const s = adapter.started.filter((p) => p.options.sessionId === id || p.options.resume === id);
  if (s.length === 0) throw new Error(`no process of ${id}`);
  return s.at(-1)!;
};
const runs = (id: string): boolean =>
  adapter.started.some((p) => p.options.sessionId === id || p.options.resume === id);
const textsTo = (id: string): string[] =>
  adapter.started
    .filter((p) => p.options.sessionId === id || p.options.resume === id)
    .flatMap((p) => p.sent)
    .map((m) => {
      const { content } = m.message;
      return typeof content === 'string'
        ? content
        : content.map((c) => (c.type === 'text' ? c.text : '')).join('');
    });
const reportsTo = (id: string) => textsTo(id).filter((t) => t.startsWith('[Threadgarden threads'));

/** The fake keeps no history itself: a chat a restarted service must find again gets one. */
const keep = (sessionId: string, cwd = repo) =>
  adapter.sessions.set(sessionId, {
    info: { sessionId, summary: 'kept', lastModified: timers.now(), cwd },
    messages: [],
  });

const answer = (id: string, text = 'Done.', extra: Record<string, unknown> = {}) => {
  const p = processOf(id);
  p.emit(assistantText(`a-${nextId++}`, text));
  p.emit(result(`r-${nextId++}`, extra));
};

const tools = (id: string) => processOf(id).options.threadgarden!;
const threadsOf = (id: string): ChatThread[] => tools(id).threads!.list();
const stateOf = (coordinator: string, id: string) =>
  threadsOf(coordinator).find((t) => t.sessionId === id)?.state;

const coordinatorChat = async (sessionId?: string): Promise<string> => {
  const codex = sessionId === undefined ? {} : { sessionId, model: 'codex:default' };
  const r = await ok<{ sessionId: string }>('chat.create', {
    cwd: repo,
    text: 'Split it',
    ...codex,
  });
  return r.sessionId;
};

const items = (...titles: string[]) =>
  titles.map((title) => ({ title, task: `Do ${title}`, agent: 'claude' as const }));

/** Proposes `threads` and approves them, or `plan` instead. */
const propose = async (id: string, threads: ThreadPlan['threads'], plan?: ThreadPlan) => {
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
const running = async (...titles: string[]) => {
  const c = await coordinatorChat();
  const threads = await propose(c, items(...titles));
  await eventually(() => threadsOf(c).every((t) => t.state !== 'working' || runs(t.sessionId)));
  answer(c, 'They are on it.');
  await settle();
  return { c, ids: threads.map((t) => t.sessionId) };
};

/** The usage limit refuses the running turn; gives when it resets. */
const refuse = async (id: string): Promise<number> => {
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
const sends = async () => (await ok<{ items: ScheduledSend[] }>('scheduled.list', {})).items;

/** A second look at the service's own database. */
const withDb = (run: (db: Db) => void) => {
  const db = openDb(join(dir, 'data', 'threadgarden.db'));
  try {
    run(db);
  } finally {
    db.close();
  }
};

/** A usage limit refuses a Codex turn as the adapter tells it: without a reset time. */
const refuseCodex = async (id: string) => {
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
const codexLimits = (resetsAt?: number) => async () => ({
  rate_limits_available: true,
  rate_limits: {
    five_hour: resetsAt
      ? { utilization: 100, resets_at: Math.floor(resetsAt / 1000), status: 'rejected' }
      : { utilization: 99, status: 'allowed_warning' },
  },
});
/** A coordinator at rest whose one thread runs on Codex. */
const codexThread = async () => {
  const c = await coordinatorChat();
  const [t] = await propose(c, [{ title: 'Port', task: 'Port it', agent: 'codex' }]);
  await eventually(() => runs(t!.sessionId));
  answer(c);
  await settle();
  return { c, id: t!.sessionId, p: processOf(t!.sessionId) };
};
const minutes = async (n: number) => {
  for (let i = 0; i < n; i++) {
    timers.advance(60_000);
    tick();
    await settle();
  }
};

describe.skipIf(!hasGit)('coordinator threads (service)', () => {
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

  it('runs an approved plan and brings its report to the coordinator as one message', async () => {
    const c = await coordinatorChat();
    const [one, two] = items('Parser', 'Docs');
    const threads = await propose(c, [one!, two!], { threads: [two!], permissionMode: 'auto' });
    expect(threads).toMatchObject([{ title: 'Docs', state: 'working', coordinatorId: c }]);
    const id = threads[0]!.sessionId;
    await eventually(() => runs(id));
    const thread = processOf(id);
    const worktrees = realpathSync.native(join(dir, 'data', 'worktrees'));
    expect(realpathSync.native(thread.options.cwd).startsWith(worktrees + sep)).toBe(true);
    expect(thread.options.permissionMode).toBe('auto');
    expect(thread.options.threadgarden!.threads).toBeUndefined();
    expect(textsTo(id)[0]).toMatch(/^Do Docs\n/);
    expect(adapter.started).toHaveLength(2);

    answer(c, 'They are on it.');
    await settle();
    put(thread.options.cwd, 'docs.md', 'new\n');
    sh(thread.options.cwd, 'add', '-A');
    sh(thread.options.cwd, 'commit', '-q', '-m', 'Docs');
    answer(id, 'Wrote the docs.');
    await eventually(() => reportsTo(c).length > 0);
    await settle();
    expect(reportsTo(c)).toHaveLength(1);
    expect(reportsTo(c)[0]).toContain('> Outcome: finished');
    expect(reportsTo(c)[0]).toContain('1 file, 1 line added');
    expect(reportsTo(c)[0]).toContain('> Wrote the docs.');
    expect(stateOf(c, id)).toBe('ready');
    expect(existsSync(join(repo, 'docs.md'))).toBe(false);
    // The plan's title, which no name made from the task replaces.
    const list = await ok<{ session: { title: string } }>('chat.open', {
      sessionId: id,
      tail: 1,
    }).then((r) => JSON.stringify(r));
    expect(list).toContain('Docs');
  });

  it('holds a report while the owner has stopped the coordinator', async () => {
    const { c, ids } = await running('Parser');
    await ok('chat.send', { sessionId: c, text: 'And explain it' });
    await ok('chat.interrupt', { sessionId: c });
    processOf(c).emit(result('stopped', { is_error: true }));
    answer(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'done');
    await settle();
    expect(reportsTo(c)).toEqual([]);

    await ok('chat.send', { sessionId: c, text: 'Go on' });
    await settle();
    expect(reportsTo(c)).toEqual([]);
    answer(c);
    await eventually(() => reportsTo(c).length === 1);
  });

  it('ending the coordinator holds reports too, and its threads go on', async () => {
    const { c, ids } = await running('Parser');
    const list = tools(c).threads!;
    keep(c);
    await ok('chat.end', { sessionId: c });
    expect(processOf(ids[0]!).closed).toBe(false);
    answer(ids[0]!);
    await eventually(() => list.list()[0]!.state === 'done');
    await settle();
    expect(reportsTo(c)).toEqual([]);
  });

  it('gives the place of an interrupted thread to the next one', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    expect(threadsOf(c).map((t) => t.state)).toEqual(['working', 'queued']);
    await ok('chat.interrupt', { sessionId: ids[0] });
    processOf(ids[0]!).emit(result('stopped', { is_error: true }));
    await eventually(() => runs(ids[1]!));
    expect(threadsOf(c).map((t) => t.state)).toEqual(['stopped', 'working']);
    await settle();
    expect(reportsTo(c)).toEqual([]);
  });

  it('frees the place when the message the owner wrote after a stop is stopped with it', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    const p = processOf(ids[0]!);
    // Out of the way: the place matters here, not who takes it.
    await callThreadTool(tools(c), 'stop_thread', { id: ids[1] });
    await ok('chat.interrupt', { sessionId: ids[0] });
    // Still in the stopped turn, so it is queued, and Claude Code cancels it with that turn.
    await ok('chat.send', { sessionId: ids[0], text: 'Wait' });
    await settle();
    expect(stateOf(c, ids[0]!)).toBe('working');
    p.emit(lifecycle(p.sent.at(-1)!.uuid!, 'cancelled'));
    p.emit(result('stopped', { is_error: true }));
    await eventually(() => stateOf(c, ids[0]!) === 'failed');
  });

  it('starts queued threads when the limit is raised', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { ids } = await running('Parser', 'Docs');
    expect(runs(ids[1]!)).toBe(false);
    await ok('settings.set', { chatThreadsAtOnce: 2 });
    await eventually(() => runs(ids[1]!));
  });

  it('resumes a coordinator that was reclaimed while it waited', async () => {
    const { c, ids } = await running('Parser');
    keep(c);
    const before = processOf(c);
    timers.advance(3 * 60 * 60_000);
    await eventually(() => before.closed);
    expect(processOf(ids[0]!).closed).toBe(false);
    answer(ids[0]!, 'Late but done.');
    await eventually(() => reportsTo(c).length === 1);
    expect(processOf(c)).not.toBe(before);
    expect(processOf(c).options.resume).toBe(c);
    expect(processOf(c).options.threadgarden!.threads).toBeDefined();
  });

  it.each(['a crash of the service', 'service.shutdown'])(
    'keeps threads interrupted and queued over a restart (%s)',
    async (how) => {
      await ok('settings.set', { chatThreadsAtOnce: 1 });
      const { c, ids } = await running('Parser', 'Docs');
      keep(c);
      keep(ids[0]!, processOf(ids[0]!).options.cwd);
      if (how === 'service.shutdown') await ok('service.shutdown', { stopAll: true });
      await stop();
      if (how !== 'service.shutdown') {
        // As the database is when nothing could be written at the end.
        const db = openDb(join(dir, 'data', 'threadgarden.db'));
        const store = new ThreadStore(db.raw);
        store.update(ids[0]!, { state: 'working', turnBy: 'coordinator' });
        store.takeReports(store.reports(c).map((x) => x.id));
        store.setHeld(c, false);
        db.close();
      }
      const old = adapter.started.length;
      await start();
      await settle();
      expect(adapter.started).toHaveLength(old);

      await ok('chat.send', { sessionId: c, text: 'Where were we?' });
      expect(threadsOf(c).map((t) => t.state)).toEqual(['interrupted', 'working']);
      await eventually(() => runs(ids[1]!));
      answer(c);
      await eventually(() => reportsTo(c).length === 1);
      expect(reportsTo(c)[0]).toContain('> Outcome: interrupted');

      // A thread resumed in the new run has no thread tools either.
      await ok('chat.send', { sessionId: ids[0], text: 'Go on' });
      expect(processOf(ids[0]!).options.resume).toBe(ids[0]);
      expect(tools(ids[0]!).threads).toBeUndefined();
    },
  );

  it('reports a thread a usage limit cut off only after auto-resume continued it', async () => {
    const { c, ids } = await running('Parser');
    const reset = await refuse(ids[0]!);
    await eventually(async () => (await sends()).length === 1);
    await settle();
    expect(stateOf(c, ids[0]!)).toBe('working');
    expect(reportsTo(c)).toEqual([]);
    timers.advance(reset + LIMIT_RESET_MARGIN_MS - timers.now());
    tick();
    await eventually(() => textsTo(ids[0]!).length === 2);
    await settle();
    answer(ids[0]!, 'Finished after the reset.');
    await eventually(() => reportsTo(c).length === 1);
    expect(reportsTo(c)[0]).toContain('> Outcome: finished');
  });

  it('fails a thread at a usage limit when auto-resume is off', async () => {
    await ok('settings.set', { autoResume: false });
    const { c, ids } = await running('Parser');
    await refuse(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'failed');
    await eventually(() => reportsTo(c).length === 1);
  });

  it('fails a cut-off thread when the owner cancels its auto-resume', async () => {
    const { c, ids } = await running('Parser');
    await refuse(ids[0]!);
    await eventually(async () => (await sends()).length === 1);
    await ok('scheduled.cancel', { id: (await sends())[0]!.id });
    await eventually(() => stateOf(c, ids[0]!) === 'failed');
    await eventually(() => reportsTo(c).length === 1);
  });

  it('lets the owner go on in a cut-off thread without a report of the refused turn', async () => {
    const { c, ids } = await running('Parser');
    await refuse(ids[0]!);
    await eventually(async () => (await sends()).length === 1);
    await ok('chat.send', { sessionId: ids[0], text: 'Try again' });
    await settle();
    expect(stateOf(c, ids[0]!)).toBe('working');
    answer(ids[0]!, 'It worked.');
    await eventually(() => reportsTo(c).length === 1 || stateOf(c, ids[0]!) === 'done');
    await settle();
    expect(reportsTo(c).join()).not.toContain('> Outcome: failed');
  });

  it('brings no report to a coordinator the usage limit cut off before it is continued', async () => {
    const { c, ids } = await running('Parser');
    await ok('chat.send', { sessionId: c, text: 'Meanwhile, explain' });
    answer(ids[0]!, 'Ready.');
    await eventually(() => stateOf(c, ids[0]!) === 'done');
    await refuse(c);
    await settle();
    expect(reportsTo(c)).toEqual([]);
  });

  it('fails a thread whose process crashes, and starts the next', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    processOf(ids[0]!).end(new Error('boom'));
    await eventually(() => runs(ids[1]!));
    expect(stateOf(c, ids[0]!)).toBe('failed');
    await eventually(() => reportsTo(c).length === 1);
    expect(reportsTo(c)[0]).toContain('> Outcome: failed');
    expect(reportsTo(c)[0]).toContain('boom');
  });

  it('waits for the agents a thread left at work', async () => {
    const { c, ids } = await running('Parser');
    const p = processOf(ids[0]!);
    p.emit(started('t1', { task_type: 'local_agent', is_backgrounded: true }));
    answer(ids[0]!, 'An agent is on it.');
    await settle();
    expect(stateOf(c, ids[0]!)).toBe('working');
    // Its end wakes the thread, whose turn then says what came of it.
    p.emit(notification('t1', 'completed'));
    p.emit(init(ids[0]!, { permissionMode: 'auto' }));
    answer(ids[0]!, 'The agent found it.');
    await eventually(() => reportsTo(c).length === 1);
    expect(reportsTo(c)[0]).toContain('> The agent found it.');
  });

  it('hands a task that begins with a slash over as text', async () => {
    const c = await coordinatorChat();
    const [t] = await propose(c, [{ title: 'Slash', task: '/compact now', agent: 'claude' }]);
    await eventually(() => runs(t!.sessionId));
    expect(textsTo(t!.sessionId)[0]).toMatch(/^Task:\n\/compact now\n/);
  });

  it("tells the coordinator that the owner wrote, and keeps the owner's turn out of its places", async () => {
    const { c, ids } = await running('Parser');
    answer(ids[0]!, 'First.');
    await eventually(() => reportsTo(c).length === 1);
    answer(c);
    await settle();
    await ok('chat.send', { sessionId: ids[0], text: 'One more thing' });
    await settle();
    expect(stateOf(c, ids[0]!)).toBe('working');
    answer(ids[0]!, 'Second.');
    await eventually(() => stateOf(c, ids[0]!) === 'done');
    // Told with the next report, not at once: the owner is there themselves.
    await callThreadTool(tools(c), 'message_thread', { id: ids[0], text: 'And this' });
    await eventually(() => textsTo(ids[0]!).at(-1) === 'And this');
    answer(ids[0]!, 'Third.');
    await eventually(() => reportsTo(c).length === 2);
    expect(reportsTo(c)[1]).toContain('The owner wrote the message this thread answered.');
    expect(reportsTo(c)[1]).toContain('> Third.');
  });

  it('keeps the hold when the message of the owner was refused', async () => {
    const { c, ids } = await running('Parser');
    await ok('chat.interrupt', { sessionId: c });
    answer(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'done');
    processOf(c).send = () => {
      throw new Error('broken pipe');
    };
    expect((await call('chat.send', { sessionId: c, text: 'Go on' })).error).toBeDefined();
    const refused = await callThreadTool(tools(c), 'message_thread', { id: ids[0], text: 'x' });
    expect(refused.content[0]!.text).toContain('The owner stopped you');
  });

  it('never puts a message of the coordinator in the draft of the owner', async () => {
    const { c, ids } = await running('Parser');
    await callThreadTool(tools(c), 'message_thread', { id: ids[0], text: 'Also the tests' });
    await ok('chat.send', { sessionId: ids[0], text: 'Mine' });
    await ok('chat.end', { sessionId: ids[0] });
    const draft = await ok<{ text: string }>('drafts.get', { key: ids[0] });
    expect(draft.text).toBe('Mine');
  });

  it('keeps a report the coordinator was stopped before reading, and not in the draft', async () => {
    const c = await coordinatorChat(CODEX);
    const [t] = await propose(c, items('Parser'));
    await eventually(() => runs(t!.sessionId));
    answer(c);
    await settle();
    answer(t!.sessionId, 'Parsed.');
    await eventually(() => reportsTo(c).length === 1);
    await settle();
    const p = processOf(c);
    await ok('chat.interrupt', { sessionId: c });
    p.emit(lifecycle(p.sent.at(-1)!.uuid!, 'cancelled'));
    p.emit(result('stopped', { is_error: true }));
    await settle();
    expect(await ok('drafts.get', { key: c })).toMatchObject({ text: '' });
    expect(reportsTo(c)).toHaveLength(1);
    await ok('chat.send', { sessionId: c, text: 'Go on' });
    answer(c);
    await eventually(() => reportsTo(c).length === 2);
    expect(reportsTo(c)[1]).toBe(reportsTo(c)[0]);
  });

  it('runs a Claude thread for a Codex coordinator', async () => {
    const c = await coordinatorChat(CODEX);
    const [t] = await propose(c, items('Parser'));
    await eventually(() => runs(t!.sessionId));
    answer(c);
    await settle();
    answer(t!.sessionId, 'Parsed.');
    await eventually(() => reportsTo(c).length === 1);
    expect(reportsTo(c)[0]).toContain('> Agent: Claude');
  });

  it('starts a Codex thread under an id of its own kind', async () => {
    const c = await coordinatorChat();
    const [t] = await propose(c, [{ title: 'Port', task: 'Port it', agent: 'codex' }]);
    await eventually(() => runs(t!.sessionId));
    expect(t!.sessionId).toMatch(/^codex-/);
    expect(processOf(t!.sessionId).options.model).toBe('codex:default');
  });

  it('says why an agent can not be used, and starts nothing on it', async () => {
    Object.assign(adapter, {
      requireCodex: async () => {
        throw new Error('Codex is not installed');
      },
    });
    const c = await coordinatorChat();
    const { unavailable } = await tools(c).threads!.propose(items('Parser'));
    expect(unavailable).toEqual({ codex: 'Codex is not installed.' });
  });

  it('gives a thread without Auto the mode that accepts edits', async () => {
    const { ids } = await running('Parser');
    const p = processOf(ids[0]!);
    p.emit(init(ids[0]!, { permissionMode: 'default' }));
    await eventually(() => p.permissionMode === 'acceptEdits');
  });

  it('refuses the tools while the setting is off, and lets running threads report', async () => {
    const { c, ids } = await running('Parser');
    await ok('settings.set', { chatThreads: false });
    const r = await callThreadTool(tools(c), 'propose_threads', { threads: items('Docs') });
    expect(r).toMatchObject({ isError: true, content: [{ text: THREADS_OFF }] });
    answer(ids[0]!);
    await eventually(() => reportsTo(c).length === 1);
  });

  it('stops every thread with Stop all work', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    const list = tools(c).threads!;
    await ok('work.stopAll', {});
    await settle();
    expect(list.list().map((t) => t.state)).toEqual(['stopped', 'queued']);
    expect(runs(ids[1]!)).toBe(false);
  });

  describe('a usage limit whose reset is not known', () => {
    it('keeps a Codex thread working until a reading tells it, and continues it', async () => {
      const { c, id, p } = await codexThread();
      p.usage = codexLimits();
      await refuseCodex(id);
      await minutes(1);
      expect(stateOf(c, id)).toBe('working');
      const reset = timers.now() + 3600_000;
      p.usage = codexLimits(reset);
      await minutes(5);
      expect(await sends()).toMatchObject([{ sessionId: id, auto: true }]);
      expect(stateOf(c, id)).toBe('working');
      expect(reportsTo(c)).toEqual([]);
      timers.advance(reset + LIMIT_RESET_MARGIN_MS - timers.now());
      tick();
      await eventually(() => textsTo(id).length === 2);
      await settle();
      answer(id, 'Ported.');
      await eventually(() => reportsTo(c).length === 1);
      expect(reportsTo(c)[0]).toContain('> Outcome: finished');
      expect(reportsTo(c)[0]).not.toContain('The owner wrote');
    });

    it('gives the place away when no reset ever comes, and still reports a late continuation', async () => {
      const { c, id, p } = await codexThread();
      await refuseCodex(id);
      await minutes(1);
      expect(stateOf(c, id)).toBe('working');
      await minutes(10);
      await eventually(() => stateOf(c, id) === 'failed');
      await eventually(() => reportsTo(c).length === 1);
      answer(c);
      await settle();

      const reset = timers.now() + 3600_000;
      p.usage = codexLimits(reset);
      await minutes(6);
      timers.advance(reset + LIMIT_RESET_MARGIN_MS - timers.now());
      tick();
      await eventually(() => textsTo(id).length === 2);
      await settle();
      answer(id, 'Ported after all.');
      await eventually(() => reportsTo(c).length === 2);
      expect(reportsTo(c)[1]).toContain('> Ported after all.');
      expect(reportsTo(c)[1]).not.toContain('The owner wrote');
    });
  });

  it('reports a turn auto-resume began in an interrupted thread after a restart', async () => {
    const { c, ids } = await running('Parser');
    const id = ids[0]!;
    keep(c);
    keep(id, processOf(id).options.cwd);
    const reset = await refuse(id);
    await eventually(async () => (await sends()).length === 1);
    await stop();
    await start();
    timers.advance(reset + LIMIT_RESET_MARGIN_MS - timers.now());
    tick();
    await eventually(() => textsTo(id).length === 2);
    await settle();
    answer(id, 'Finished after both.');
    // The restart holds the coordinator, so both reports wait for the owner.
    await ok('chat.send', { sessionId: c, text: 'Where were we?' });
    await eventually(() => stateOf(c, id) === 'done');
    expect(reportsTo(c)).toEqual([]);
    answer(c);
    await eventually(() => reportsTo(c).length === 1);
    expect(reportsTo(c)[0]).toContain('> Finished after both.');
    expect(reportsTo(c)[0]).not.toContain('The owner wrote');
  });

  it('keeps a report the coordinator crashed before reading, until the owner writes', async () => {
    const { c, ids } = await running('Parser');
    keep(c);
    answer(ids[0]!, 'Parsed.');
    await eventually(() => reportsTo(c).length === 1);
    const processes = adapter.started.length;
    processOf(c).end(new Error('boom'));
    await settle();
    await settle();
    // Not at once: a process that always crashes would go round for ever.
    expect(adapter.started).toHaveLength(processes);
    await ok('chat.send', { sessionId: c, text: 'Go on' });
    answer(c);
    await eventually(() => reportsTo(c).length === 2);
    expect(reportsTo(c)[1]).toBe(reportsTo(c)[0]);
  });

  it('sends a report once when the coordinator crashed after reading it', async () => {
    const { c, ids } = await running('Parser');
    keep(c);
    answer(ids[0]!, 'Parsed.');
    await eventually(() => reportsTo(c).length === 1);
    await settle();
    processOf(c).emit(assistantText('reading', 'I see'));
    await settle();
    processOf(c).end(new Error('boom'));
    await settle();
    await ok('chat.send', { sessionId: c, text: 'Go on' });
    answer(c);
    await settle();
    expect(reportsTo(c)).toHaveLength(1);
  });

  it('leaves the mode the owner picked before the thread told its own', async () => {
    const { ids } = await running('Parser');
    const p = processOf(ids[0]!);
    await ok('chat.setPermissionMode', { sessionId: ids[0], value: 'default' });
    p.emit(init(ids[0]!, { permissionMode: 'default' }));
    await settle();
    expect(p.permissionMode).toBe('default');
  });

  it('sets no mode in a later process of a thread', async () => {
    const { ids } = await running('Parser');
    keep(ids[0]!, processOf(ids[0]!).options.cwd);
    processOf(ids[0]!).end(new Error('boom'));
    await settle();
    await ok('chat.send', { sessionId: ids[0], text: 'Again' });
    const p = processOf(ids[0]!);
    const { permissionMode } = p;
    p.emit(init(ids[0]!, { permissionMode: 'default' }));
    await settle();
    expect(p.permissionMode).toBe(permissionMode);
  });

  it('withdraws a report when Stop comes while the coordinator is resumed for it', async () => {
    const { c, ids } = await running('Parser');
    keep(c);
    const before = processOf(c);
    timers.advance(3 * 60 * 60_000);
    await eventually(() => before.closed);
    let go!: () => void;
    external = new Promise((resolve) => (go = resolve));
    const asked = externalAsked;
    answer(ids[0]!, 'Late.');
    await eventually(() => externalAsked > asked);
    await ok('chat.interrupt', { sessionId: c });
    go();
    await settle();
    await settle();
    expect(reportsTo(c)).toEqual([]);
    await ok('chat.send', { sessionId: c, text: 'Go on' });
    answer(c);
    await eventually(() => reportsTo(c).length === 1);
  });

  it('takes a message of an ordinary chat when the threads can not be read', async () => {
    const id = await coordinatorChat();
    const p = processOf(id);
    answer(id);
    await settle();
    withDb((db) => db.raw.exec('ALTER TABLE chat_threads RENAME TO gone'));
    const message = {
      sessionId: id,
      text: 'Hello?',
      messageId: '00000000-0000-4000-8000-000000000009',
    };
    await ok('chat.send', message);
    expect(textsTo(id).at(-1)).toBe('Hello?');
    await ok('chat.interrupt', { sessionId: id });
    expect(p.interrupted).toBe(1);
    // Also one no process runs.
    keep(id);
    await ok('chat.end', { sessionId: id });
    await ok('chat.send', { sessionId: id, text: 'Still there?' });
    expect(textsTo(id).at(-1)).toBe('Still there?');
  });

  it('starts queued threads of a held coordinator only once it took the message', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    await ok('chat.interrupt', { sessionId: c });
    answer(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'done');
    const p = processOf(c);
    const send = p.send.bind(p);
    p.send = () => {
      throw new Error('broken pipe');
    };
    expect((await call('chat.send', { sessionId: c, text: 'Go on' })).error).toBeDefined();
    await settle();
    expect(stateOf(c, ids[1]!)).toBe('queued');
    expect(runs(ids[1]!)).toBe(false);
    p.send = send;
    await ok('chat.send', { sessionId: c, text: 'Go on' });
    await eventually(() => runs(ids[1]!));
  });

  it('forgets a deleted thread', async () => {
    const { c, ids } = await running('Parser', 'Docs');
    keep(ids[0]!, processOf(ids[0]!).options.cwd);
    await ok('chat.end', { sessionId: ids[0] });
    adapter.sessions.delete(ids[0]!);
    // Asks for a sync of the history, as a new Codex home does.
    await ok('settings.set', { codexHome: join(dir, 'codex') });
    await eventually(() => threadsOf(c).length === 1);
    expect(threadsOf(c)[0]!.sessionId).toBe(ids[1]);
  });

  it('counts Send now as the owner, and a scheduled message not', async () => {
    const { c, ids } = await running('Parser');
    await ok('chat.interrupt', { sessionId: c });
    answer(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'done');
    const at = (text: string, ms: number) =>
      ok<ScheduledSend>('scheduled.create', { sessionId: c, text, sendAt: timers.now() + ms });
    await at('By itself', 60_000);
    await minutes(2);
    await eventually(() => textsTo(c).at(-1) === 'By itself');
    answer(c);
    await settle();
    expect(reportsTo(c)).toEqual([]);
    const { id } = await at('By hand', 3600_000);
    await ok('scheduled.sendNow', { id });
    answer(c);
    await eventually(() => reportsTo(c).length === 1);
  });

  it('brings no report to a chat that moved away', async () => {
    const { c, ids } = await running('Parser');
    withDb((db) =>
      db.setMovedChat({
        sessionId: c,
        state: 'away',
        peerMachineId: 'other',
        peerName: 'Other',
        at: timers.now(),
      }),
    );
    answer(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'done');
    await settle();
    expect(reportsTo(c)).toEqual([]);
    // Nor was it tried: a refused one would leave an error in the log.
    await stop();
    const log = join(dir, 'data', 'logs', 'service.log');
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toContain('bringing reports');
  });

  it('refuses the tools in a chat that Claude and Codex share', async () => {
    const claude = '00000000-0000-4000-8000-000000000002';
    await ok('chat.createTeam', {
      cwd: repo,
      lead: 'claude',
      claude: { sessionId: claude },
      codex: { sessionId: CODEX },
      text: 'Hello',
      mode: 'both',
      rounds: 1,
    });
    await eventually(() => runs(claude));
    const r = await callThreadTool(tools(claude), 'propose_threads', { threads: items('Docs') });
    expect(r).toMatchObject({
      isError: true,
      content: [{ text: 'Threads are not available in a chat that Claude and Codex share.' }],
    });
  });

  describe('a Codex goal', () => {
    /** A Codex coordinator at rest whose goal call waits for the test; its thread is done. */
    const withGoal = async () => {
      const c = await coordinatorChat(CODEX);
      const [t] = await propose(c, items('Parser'));
      await eventually(() => runs(t!.sessionId));
      answer(c);
      await settle();
      let accept!: () => void;
      let refuseGoal!: (err: Error) => void;
      const goal = { objective: 'All', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 };
      const asked = new Promise<void>((resolve, reject) => {
        accept = resolve;
        refuseGoal = reject;
      });
      Object.assign(processOf(c), { codexGoal: () => asked.then(() => ({ goal })) });
      const set = () => call('codex.goal', { sessionId: c, action: 'set', objective: 'All' });
      const finish = async () => {
        answer(t!.sessionId);
        await eventually(() => stateOf(c, t!.sessionId) === 'done');
        await settle();
      };
      return { c, set, accept, refuseGoal, finish };
    };

    it('counts as the owner once it is accepted, and brings no report meanwhile', async () => {
      const { c, set, accept, finish } = await withGoal();
      await ok('chat.interrupt', { sessionId: c });
      const setting = set();
      await finish();
      expect(reportsTo(c)).toEqual([]);
      accept();
      expect((await setting).error).toBeUndefined();
      answer(c);
      await eventually(() => reportsTo(c).length === 1);
    });

    it.each(['accepted', 'refused'])('leaves a Stop that came before it was %s', async (how) => {
      const { c, set, accept, refuseGoal, finish } = await withGoal();
      const setting = set();
      await settle();
      await ok('chat.interrupt', { sessionId: c });
      if (how === 'accepted') accept();
      else refuseGoal(new Error('no'));
      await setting;
      await finish();
      expect(reportsTo(c)).toEqual([]);
    });
  });
});
