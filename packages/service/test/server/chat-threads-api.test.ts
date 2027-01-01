/** Coordinator threads on the real service wiring, with a fake adapter and real git. */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { ChatItem, ScheduledSend } from '@threadgarden/protocol';
import { LIMIT_RESET_MARGIN_MS } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { callThreadTool, THREADS_OFF } from '../../src/chat/thread-tools.js';
import { ThreadStore } from '../../src/coordinator/store.js';
import { openDb } from '../../src/history/db.js';
import {
  assistantText,
  init,
  lifecycle,
  notification,
  result,
  sdk,
  settle,
  started,
} from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';
import { commitFiles, hasGit, put, sh } from '../vcs/helpers.js';

import {
  CODEX,
  dir,
  repo,
  adapter,
  timers,
  externalAsked,
  start,
  stop,
  tick,
  call,
  ok,
  processOf,
  runs,
  textsTo,
  reportsTo,
  keep,
  answer,
  tools,
  threadsOf,
  stateOf,
  coordinatorChat,
  items,
  propose,
  running,
  refuse,
  sends,
  withDb,
  refuseCodex,
  codexLimits,
  codexThread,
  minutes,
  holdExternal,
  useThreadService,
} from './chat-threads-setup.js';

describe.skipIf(!hasGit)('coordinator threads (service)', () => {
  useThreadService();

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
    expect(thread.options.effort).toBeUndefined();
    expect(threads[0]).not.toHaveProperty('effort');
    expect(thread.options.threadgarden!.threads).toBeUndefined();
    expect(thread.options.threadgarden!.isThread).toBe(true);
    expect(tools(c).isThread).toBeUndefined();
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

  it('starts each agent at its approved effort, even after waiting in the queue', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const c = await coordinatorChat();
    processOf(c).models = [
      { value: 'default', displayName: 'Claude', description: '', supportedEffortLevels: ['high'] },
    ];
    Object.assign(adapter, {
      models: async () => [
        {
          value: 'codex:test',
          displayName: 'Codex',
          description: '',
          isDefault: true,
          supportedEffortLevels: ['minimal'],
        },
      ],
    });
    const tasks = items('Parser', 'Docs');
    const [claude, codex] = await propose(c, tasks, {
      threads: [
        { ...tasks[0]!, effort: 'high' },
        { ...tasks[1]!, agent: 'codex', effort: 'minimal' },
      ],
      permissionMode: 'auto',
    });
    const first = claude!.sessionId;
    const second = codex!.sessionId;
    await eventually(() => runs(first));
    expect(processOf(first).options.effort).toBe('high');
    expect(runs(second)).toBe(false);
    const approved = [
      { sessionId: first, agent: 'claude', state: 'working', effort: 'high' },
      { sessionId: second, agent: 'codex', state: 'queued', effort: 'minimal' },
    ];
    expect(await ok('chatThreads.list', { sessionId: c })).toMatchObject({ items: approved });
    expect(await ok('sessions.summaries', { sessionIds: [c] })).toMatchObject({
      items: [{ threads: approved }],
    });
    answer(first);
    await eventually(() => runs(second));
    expect(processOf(second).options).toMatchObject({ model: 'codex:default', effort: 'minimal' });
  });

  it('uses the commit at approval but copies only files shown on that plan and still included', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    commitFiles(repo, { '.gitignore': '*.env\n', '.worktreeinclude': '*.env\n' });
    put(repo, 'keep.env', 'keep');
    put(repo, 'omit.env', 'omit');
    const c = await coordinatorChat();
    const threads = items('Parser', 'Docs');
    const done = callThreadTool(tools(c), 'propose_threads', { threads });
    const request = await eventually(async () => {
      const { items } = await ok<{ items: ChatItem[] }>('chat.open', { sessionId: c, tail: 50 });
      return items.find((i) => i.kind === 'permissionRequest' && i.state === 'pending');
    });
    if (request?.kind !== 'permissionRequest') throw new Error('no request');
    expect(request.input).toMatchObject({ copies: ['keep.env', 'omit.env'] });

    // Both the repository and the set of ignored files changed while the card was open.
    const base = commitFiles(repo, { '.worktreeinclude': 'keep.env\nnew.env\n' });
    put(repo, 'new.env', 'new');
    await ok('chat.respond', {
      sessionId: c,
      requestId: request.requestId,
      decision: 'allow',
      updatedInput: { threads, permissionMode: 'auto', copies: ['new.env'] },
    });
    expect((await done).isError).toBeUndefined();
    withDb((db) => {
      const rows = new ThreadStore(db.raw).of(c);
      expect(rows.map((row) => row.state)).toEqual(['working', 'queued']);
      for (const row of rows) {
        expect(row.base).toBe(base);
        expect(readFileSync(join(row.dir, 'keep.env'), 'utf8')).toBe('keep');
        expect(existsSync(join(row.dir, 'omit.env'))).toBe(false);
        expect(existsSync(join(row.dir, 'new.env'))).toBe(false);
      }
    });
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

  // Claude Code 2.1.354 with a model without Auto: `init` still names it, a status corrects it.
  const modeStatus = (id: string, permissionMode: string) =>
    sdk({ type: 'system', subtype: 'status', status: null, permissionMode, session_id: id });

  it('gives a thread whose Auto is taken back after its start the mode that accepts edits', async () => {
    const { ids } = await running('Parser');
    const p = processOf(ids[0]!);
    p.emit(init(ids[0]!, { permissionMode: 'auto' }));
    p.emit(modeStatus(ids[0]!, 'default'));
    await eventually(() => p.permissionMode === 'acceptEdits');
  });

  it.each([
    [
      'with a mode for the session',
      'Edit',
      { decision: 'allowAlways' },
      [{ type: 'setMode', mode: 'default', destination: 'session' }],
    ],
    ['by approving a plan', 'ExitPlanMode', { decision: 'allow' }, []],
  ])('leaves a mode the owner chose %s', async (_how, tool, decision, suggestions) => {
    const { ids } = await running('Parser');
    const p = processOf(ids[0]!);
    const answered = p.requestPermission(tool, {}, {
      requestId: 'r1',
      suggestions,
    } as Parameters<typeof p.requestPermission>[2]);
    await ok('chat.respond', { sessionId: ids[0], requestId: 'r1', ...decision });
    await answered;
    p.emit(modeStatus(ids[0]!, 'default'));
    await settle();
    expect(p.permissionMode).not.toBe('acceptEdits');
  });

  it.each([
    ['allowed once', { decision: 'allow' }],
    ['given a rule', { decision: 'allowAlways' }],
    ['refused', { decision: 'deny' }],
  ])('still corrects a missing Auto after a request was %s', async (_how, decision) => {
    const { ids } = await running('Parser');
    const p = processOf(ids[0]!);
    const answered = p.requestPermission(
      'Bash',
      {},
      {
        requestId: 'r1',
        suggestions: [{ type: 'addRules', rules: [], behavior: 'allow', destination: 'session' }],
      },
    );
    await ok('chat.respond', { sessionId: ids[0], requestId: 'r1', ...decision });
    await answered;
    p.emit(modeStatus(ids[0]!, 'default'));
    await eventually(() => p.permissionMode === 'acceptEdits');
  });

  it('leaves the mode of a thread that worked in Auto', async () => {
    const { ids } = await running('Parser');
    const p = processOf(ids[0]!);
    p.emit(init(ids[0]!, { permissionMode: 'auto' }));
    answer(ids[0]!);
    await settle();
    p.emit(modeStatus(ids[0]!, 'default'));
    await settle();
    expect(p.permissionMode).not.toBe('acceptEdits');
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
    holdExternal(new Promise((resolve) => (go = resolve)));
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
