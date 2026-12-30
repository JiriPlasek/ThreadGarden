/** Coordinator threads on the real service wiring, with a fake adapter and real git. */
import { existsSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { ChatItem, ChatThread, ScheduledSend, ThreadPlan } from '@threadgarden/protocol';
import { LIMIT_RESET_MARGIN_MS } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callThreadTool, THREADS_OFF } from '../../src/chat/thread-tools.js';
import { ThreadStore } from '../../src/coordinator/store.js';
import { openDb } from '../../src/history/db.js';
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

const start = async () => {
  ticks = [];
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    externalRun: async () => '[]',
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

describe.skipIf(!hasGit)('coordinator threads (service)', () => {
  beforeEach(async () => {
    dir = tmpProject('tg-threads-');
    repo = makeRepo({ 'a.txt': 'a\n' });
    adapter = Object.assign(new FakeAdapter(), { requireCodex: async () => {} });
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
});
