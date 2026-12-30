import { describe, expect, it, vi } from 'vitest';
import type { ChatItem, ChatTask, EventMsg, ShellRun } from '@threadgarden/protocol';
import {
  AGENT_WAKE_GRACE_MS,
  LiveSession,
  authLabel,
  type LiveSessionOptions,
} from '../../src/chat/live-session.js';
import { Normalizer } from '../../src/chat/normalize.js';
import { ServiceError } from '../../src/server/router.js';
import type { PermissionUpdate, SDKMessage } from '../../src/sdk/adapter.js';
import { bashEntry } from '../../src/shell/terminal-text.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';
import {
  ManualTimers,
  MemoryRegistry,
  assistantText,
  init,
  lifecycle,
  result,
  level,
  notification,
  progress,
  sdk,
  updated,
  settle,
  started,
  statuses,
  streamEvent,
} from './live-helpers.js';

const setup = (over: Partial<LiveSessionOptions> = {}) => {
  const adapter = new FakeAdapter();
  const registry = new MemoryRegistry();
  const timers = new ManualTimers();
  const events: EventMsg[] = [];
  /** Clock time of each emitted chat.items event. */
  const itemEmitTimes: number[] = [];
  const opts: LiveSessionOptions = {
    adapter,
    registry,
    claudePath: '/bin/claude',
    env: { FOO: 'bar' },
    machineName: () => 'Wobble',
    emit: (e) => {
      events.push(e);
      if (e.event === 'chat.items') itemEmitTimes.push(timers.now());
    },
    now: timers.now,
    timers,
    ...over,
  };
  return { adapter, registry, timers, events, itemEmitTimes, opts };
};

const collapse = (xs: string[]): string[] => xs.filter((x, i) => x !== xs[i - 1]);

const itemsOf = (events: EventMsg[]): ChatItem[] =>
  events
    .filter((e) => e.event === 'chat.items')
    .flatMap((e) => (e.data as { items: ChatItem[] }).items);

/** Latest version of the item with this id among emitted chat.items events. */
const latest = (events: EventMsg[], id: string): ChatItem | undefined =>
  itemsOf(events)
    .filter((i) => i.id === id)
    .at(-1);

const seqOf = (e: EventMsg): number => (e.data as { seq: number }).seq;
const chatEvents = (events: EventMsg[]) =>
  events.filter(
    (e) => e.event === 'chat.items' || e.event === 'chat.status' || e.event === 'chat.tasks',
  );

const suggestion = (toolName: string): PermissionUpdate => ({
  type: 'addRules',
  rules: [{ toolName }],
  behavior: 'allow',
  destination: 'localSettings',
});

describe('LiveSession', () => {
  const prediction = (text: unknown = 'Run the tests') =>
    sdk({ type: 'prompt_suggestion', uuid: 'prediction-1', suggestion: text });

  it('publishes a post-result prediction in status, snapshot and replay, outside the transcript', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'hello' }, opts);
    const fake = adapter.lastSession();
    fake.emit(result('r1'));
    await settle();
    const seq = s.snapshot(100).seq;
    fake.emit(prediction());
    await settle();
    const expected = { id: 'prediction-1', text: 'Run the tests' };
    expect(s.snapshot(100).promptSuggestion).toEqual(expected);
    expect(s.since(seq)).toEqual([
      expect.objectContaining({
        event: 'chat.status',
        data: expect.objectContaining({ status: 'idle', promptSuggestion: expected }),
      }),
    ]);
    expect(itemsOf(events).some((i) => i.id === 'prediction-1')).toBe(false);
    s.send({ text: 'something else' });
    expect(s.snapshot(100).promptSuggestion).toBeNull();
    fake.emit(prediction('stale'));
    await settle();
    expect(s.snapshot(100).promptSuggestion).toBeNull();
  });

  it.each(['working', 'queued', 'interrupted', 'error'] as const)(
    'ignores predictions for a %s turn',
    async (state) => {
      const { adapter, opts } = setup();
      const s = LiveSession.create('/p', { text: 'hello' }, opts);
      const fake = adapter.lastSession();
      if (state === 'queued') s.send({ text: 'next' });
      if (state === 'interrupted') await s.interrupt();
      if (state !== 'working') fake.emit(result('r1', { is_error: state === 'error' }));
      fake.emit(prediction());
      await settle();
      expect(s.snapshot(100).promptSuggestion).toBeNull();
    },
  );

  it('ignores malformed and empty predictions and clears a valid one when the session ends', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'hello' }, opts);
    const fake = adapter.lastSession();
    fake.emit(result('r1'));
    for (const text of [null, {}, 42, '   ']) fake.emit(prediction(text));
    await settle();
    expect(s.snapshot(100).promptSuggestion).toBeNull();
    fake.emit(prediction());
    await settle();
    expect(s.snapshot(100).promptSuggestion).not.toBeNull();
    s.end();
    expect(s.snapshot(100).promptSuggestion).toBeNull();
  });

  it('create sends first message and emits working then idle', async () => {
    const { adapter, registry, timers, events, opts } = setup();
    const s = LiveSession.create(
      '/work/proj',
      { text: 'hello', images: [{ mediaType: 'image/png', dataBase64: 'AAAA' }] },
      { ...opts, model: 'claude-opus-5-5', effort: 'high', permissionMode: 'acceptEdits' },
    );
    expect(s.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.cwd).toBe('/work/proj');

    const fake = adapter.lastSession();
    expect(fake.options).toMatchObject({
      cwd: '/work/proj',
      sessionId: s.sessionId,
      claudePath: '/bin/claude',
      env: { FOO: 'bar' },
      model: 'claude-opus-5-5',
      effort: 'high',
      permissionMode: 'acceptEdits',
    });
    expect(fake.options.resume).toBeUndefined();
    expect(registry.live.get(s.sessionId)).toBe('/work/proj');

    expect(fake.sent).toHaveLength(1);
    const sent = fake.sent[0]!;
    expect(sent).not.toHaveProperty('client_composed');
    // Starts at once on an idle process; see queued-messages.test.ts for why every message has it.
    expect(sent.priority).toBe('next');
    expect(sent.message).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ],
    });
    // The user's message shows immediately, under the uuid sent to the SDK (so an echo upserts).
    expect(latest(events, sent.uuid!)).toMatchObject({
      kind: 'user',
      text: 'hello',
      images: [{ mediaType: 'image/png', data: 'AAAA' }],
    });
    expect(s.status).toBe('working');
    expect(s.idleSince).toBeNull();

    fake.emit(init(s.sessionId));
    fake.emit(assistantText('a1', 'Hi there'));
    timers.advance(5);
    fake.emit(result('r1'));
    await settle();

    expect(s.status).toBe('idle');
    expect(s.idleSince).toBe(timers.now());
    expect(collapse(statuses(events))).toEqual(['working', 'idle']);
    expect(latest(events, 'a1')).toMatchObject({ kind: 'assistantText', markdown: 'Hi there' });
    // The footer takes the id of its turn's last reply (history gives it the same one).
    expect(latest(events, 'turn-end:a1')).toMatchObject({
      kind: 'result',
      isError: false,
      ts: timers.now(),
    });
  });

  it("starts every process in Threadgarden: its tools see the chat's open tabs", () => {
    const asked: string[] = [];
    const { adapter, opts } = setup({
      openTabs: (id) => {
        asked.push(id);
        return ['src/a.ts'];
      },
    });
    const s = LiveSession.create('/work/proj', { text: 'hi', images: [] }, opts);
    const tg = adapter.lastSession().options.threadgarden;
    expect(tg).toBeDefined();
    expect(tg!.openTabs()).toEqual(['src/a.ts']);
    expect(asked).toEqual([s.sessionId]);
  });

  it("hands its tools the chat's Processes panel and follow-ups, for its id and folder", () => {
    const asked: [string, string][] = [];
    const processes = {
      list: async () => ({ entries: [], notes: [], runs: [] }),
      save: () => ({ kind: 'saved' as const, id: 'c', name: 'n', command: 'x' }),
      remove: () => {},
      order: () => {},
    };
    const followUps = { pending: () => 0, schedule: () => {} };
    const { adapter, opts } = setup({
      tgTools: (id, cwd) => {
        asked.push([id, cwd]);
        return { processes, followUps };
      },
    });
    const s = LiveSession.create('/work/proj', { text: 'hi', images: [] }, opts);
    const tg = adapter.lastSession().options.threadgarden;
    expect(tg!.processes).toBe(processes);
    expect(tg!.followUps).toBe(followUps);
    expect(asked).toEqual([[s.sessionId, '/work/proj']]);
  });

  it('sends text-only input without an empty image list and images-only without an empty text block', () => {
    const { adapter, opts } = setup();
    LiveSession.create('/p', { text: 'just text' }, opts);
    expect(adapter.lastSession().sent[0]!.message.content).toEqual([
      { type: 'text', text: 'just text' },
    ]);
    LiveSession.create(
      '/p',
      { text: '', images: [{ mediaType: 'image/jpeg', dataBase64: 'B' }] },
      opts,
    );
    expect(adapter.lastSession().sent[0]!.message.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'B' } },
    ]);
  });

  it('sends pastes as typed and lists them, so the CLI wraps them as in the terminal', () => {
    const { adapter, events, opts } = setup();
    const text = 'see \n\n<pasted_content id="abcd">\na\nb\n</pasted_content id="abcd">\n\n please';
    const s = LiveSession.create('/p', { text }, opts);
    const sent = adapter.lastSession().sent[0]!;
    expect(sent.message.content).toEqual([{ type: 'text', text: 'see a\nb please' }]);
    expect(sent.inline_pastes).toEqual(['a\nb']);
    // Shown as the CLI echoes it back when it wraps, so the paste shows as a badge at once.
    expect(latest(events, sent.uuid!)).toMatchObject({ kind: 'user', text });
    expect(s.sessionId).toBeTruthy();

    LiveSession.create('/p', { text: 'no paste' }, opts);
    expect(adapter.lastSession().sent[0]).not.toHaveProperty('inline_pastes');
  });

  it("keeps each image's tag number, for the echo and for history", async () => {
    const kept = new Map<string, readonly number[]>();
    const { adapter, events, opts } = setup({
      sentImages: {
        set: (_sessionId, uuid, numbers) => kept.set(uuid, numbers),
        get: (uuid) => kept.get(uuid),
      },
    });
    const text = '[Image #2] [Image #5] by hand';
    const s = LiveSession.create(
      '/p',
      { text, images: [{ mediaType: 'image/png', dataBase64: 'A', number: 2 }] },
      opts,
    );
    const fake = adapter.lastSession();
    const uuid = fake.sent[0]!.uuid!;
    expect(kept.get(uuid)).toEqual([2]);
    const image = { mediaType: 'image/png', data: 'A', number: 2 };
    expect(latest(events, uuid)).toMatchObject({ kind: 'user', images: [image] });

    // The echo has no numbers of its own; the image keeps its tag.
    fake.emit(init(s.sessionId));
    fake.emit({
      type: 'user',
      uuid,
      session_id: s.sessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'text', text },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A' } },
        ],
      },
    } as unknown as SDKMessage);
    await settle();
    expect(latest(events, uuid)).toMatchObject({ kind: 'user', images: [image] });
  });

  it('send while working queues with priority next', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'first' }, opts);
    const fake = adapter.lastSession();

    expect(s.send({ text: 'second' })).toEqual({ queued: true });
    expect(fake.sent[1]).toMatchObject({ type: 'user', priority: 'next' });
    expect(fake.sent[1]!.message.content).toEqual([{ type: 'text', text: 'second' }]);
    expect(s.status).toBe('working');

    fake.emit(result('r1'));
    await settle();
    expect(s.status).toBe('idle');

    expect(s.send({ text: 'third' })).toEqual({ queued: false });
    expect(fake.sent[2]!.priority).toBe('next');
    expect(s.status).toBe('working');
  });

  it('goes back to working when a queued message starts a new turn after idle', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'first' }, opts);
    const fake = adapter.lastSession();
    fake.emit(result('r1'));
    await settle();
    expect(s.status).toBe('idle');
    fake.emit(assistantText('a2', 'answering the queued message'));
    await settle();
    expect(s.status).toBe('working');
  });

  it('permission request sets needsYou, emits needsYou event, resolves allow', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.create('/work/my-proj', { text: 'list the files' }, opts);
    const fake = adapter.lastSession();

    const decision = fake.requestPermission(
      'Bash',
      { command: 'ls' },
      { requestId: 'req-1', title: 'Claude wants to run ls', decisionReason: 'not in allow list' },
    );
    await settle();

    expect(s.status).toBe('needsYou');
    const pending = s.pendingRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      kind: 'permissionRequest',
      requestId: 'req-1',
      toolName: 'Bash',
      input: { command: 'ls' },
      title: 'Claude wants to run ls',
      decisionReason: 'not in allow list',
      suggestions: [],
      state: 'pending',
      variant: 'tool',
    });
    expect(events.find((e) => e.event === 'needsYou')?.data).toEqual({
      sessionId: s.sessionId,
      title: 'list the files',
      projectName: 'my-proj',
      what: 'Claude wants to run ls',
    });
    const needsYouStatus = events.find(
      (e) => e.event === 'chat.status' && (e.data as { status: string }).status === 'needsYou',
    );
    expect(needsYouStatus?.data).toMatchObject({ waitingFor: 'Claude wants to run ls' });

    s.respond('req-1', { decision: 'allow' });
    await expect(decision).resolves.toEqual({ behavior: 'allow' });
    expect(s.status).toBe('working');
    expect(s.pendingRequests()).toEqual([]);
    expect(latest(events, pending[0]!.id)).toMatchObject({ state: 'allowed' });
  });

  it('stays needsYou until every pending request is answered', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const a = fake.requestPermission('Read', { file_path: 'a' }, { requestId: 'a' });
    const b = fake.requestPermission('Read', { file_path: 'b' }, { requestId: 'b' });
    await settle();
    s.respond('a', { decision: 'allow' });
    await a;
    expect(s.status).toBe('needsYou');
    // Stream activity does not hide an open question.
    fake.emit(assistantText('x', 'meanwhile'));
    await settle();
    expect(s.status).toBe('needsYou');
    s.respond('b', { decision: 'allow' });
    await b;
    expect(s.status).toBe('working');
  });

  it('allowAlways returns the chosen suggestion as updatedPermissions', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const suggestions = [suggestion('Bash(ls:*)'), suggestion('Bash(git:*)')];

    const chosen = fake.requestPermission(
      'Bash',
      { command: 'git status' },
      {
        requestId: 'r1',
        suggestions,
      },
    );
    await settle();
    expect(s.pendingRequests()[0]).toMatchObject({ suggestions });
    s.respond('r1', { decision: 'allowAlways', suggestionIndex: 1 });
    await expect(chosen).resolves.toEqual({
      behavior: 'allow',
      updatedPermissions: [suggestions[1]],
    });

    const first = fake.requestPermission(
      'Bash',
      { command: 'ls' },
      { requestId: 'r2', suggestions },
    );
    await settle();
    s.respond('r2', { decision: 'allowAlways' });
    await expect(first).resolves.toEqual({
      behavior: 'allow',
      updatedPermissions: [suggestions[0]],
    });
  });

  it('deny returns message and item state denied', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();

    const plain = fake.requestPermission('Write', { file_path: 'x' }, { requestId: 'd1' });
    await settle();
    const id = s.pendingRequests()[0]!.id;
    s.respond('d1', { decision: 'deny' });
    await expect(plain).resolves.toEqual({
      behavior: 'deny',
      message: 'Denied by user in Threadgarden',
    });
    expect(latest(events, id)).toMatchObject({ state: 'denied' });

    const reasoned = fake.requestPermission('Write', { file_path: 'y' }, { requestId: 'd2' });
    await settle();
    s.respond('d2', { decision: 'deny', reason: 'use the other file' });
    await expect(reasoned).resolves.toEqual({ behavior: 'deny', message: 'use the other file' });
  });

  it('rejects a response to an unknown request id', () => {
    const { opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    expect(() => s.respond('nope', { decision: 'allow' })).toThrow(/no pending request/i);
  });

  it('AskUserQuestion becomes variant question and passes updatedInput', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const input = { questions: [{ question: 'Which DB?', options: [{ label: 'sqlite' }] }] };

    const answer = fake.requestPermission('AskUserQuestion', input, { requestId: 'q1' });
    await settle();
    expect(s.pendingRequests()[0]).toMatchObject({
      variant: 'question',
      toolName: 'AskUserQuestion',
    });
    const needsYou = events.filter((e) => e.event === 'needsYou').at(-1);
    expect((needsYou?.data as { what: string }).what).toBe('Answer a question: Which DB?');

    const updatedInput = { ...input, answers: { 'Which DB?': 'sqlite' } };
    s.respond('q1', { decision: 'allow', updatedInput });
    await expect(answer).resolves.toEqual({ behavior: 'allow', updatedInput });

    const plan = fake.requestPermission('ExitPlanMode', { plan: '1. do it' }, { requestId: 'p1' });
    await settle();
    expect(s.pendingRequests()[0]).toMatchObject({ variant: 'plan' });
    s.respond('p1', { decision: 'deny', reason: 'keep planning' });
    await expect(plan).resolves.toEqual({ behavior: 'deny', message: 'keep planning' });
  });

  it('abort signal cancels pending request', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const ac = new AbortController();

    const decision = fake.requestPermission(
      'Bash',
      { command: 'rm -rf x' },
      {
        requestId: 'c1',
        signal: ac.signal,
      },
    );
    await settle();
    const id = s.pendingRequests()[0]!.id;
    expect(s.status).toBe('needsYou');

    ac.abort();
    await expect(decision).resolves.toMatchObject({ behavior: 'deny' });
    expect(s.pendingRequests()).toEqual([]);
    expect(latest(events, id)).toMatchObject({ state: 'cancelled' });
    expect(s.status).toBe('working');
    expect(() => s.respond('c1', { decision: 'allow' })).toThrow();
  });

  it('cancels immediately when the signal is already aborted', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const ac = new AbortController();
    ac.abort();
    const decision = adapter
      .lastSession()
      .requestPermission('Bash', { command: 'x' }, { requestId: 'c2', signal: ac.signal });
    await expect(decision).resolves.toMatchObject({ behavior: 'deny' });
    expect(s.pendingRequests()).toEqual([]);
    expect(s.status).toBe('working');
  });

  it('interrupt calls session.interrupt', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    await s.interrupt();
    expect(adapter.lastSession().interrupted).toBe(1);
  });

  it('adapter session error marks only that chat failed', async () => {
    const { adapter, registry, events, opts } = setup();
    const a = LiveSession.create('/a', { text: 'one' }, opts);
    const fakeA = adapter.lastSession();
    const b = LiveSession.create('/b', { text: 'two' }, opts);
    const pending = fakeA.requestPermission('Bash', { command: 'x' }, { requestId: 'pa' });
    await settle();

    fakeA.end(new Error('claude process exited with code 1'));
    await settle();
    await a.whenEnded();

    expect(a.status).toBe('failed');
    expect(a.live).toBe(false);
    expect(b.status).toBe('working');
    expect(b.live).toBe(true);
    expect(registry.live.has(a.sessionId)).toBe(false);
    expect(registry.live.has(b.sessionId)).toBe(true);
    await expect(pending).resolves.toMatchObject({ behavior: 'deny' });
    const errorItem = itemsOf(events).find((i) => i.kind === 'system' && i.level === 'error');
    expect(errorItem).toMatchObject({ text: expect.stringContaining('claude process exited') });
    expect(() => a.send({ text: 'again' })).toThrow(/not live/i);
  });

  it('marks the chat failed when the stream ends without being asked to', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    adapter.lastSession().end();
    await s.whenEnded();
    expect(s.status).toBe('failed');
  });

  it('maps a startup failure result to an explained error and failed status', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(
      result('r-start', {
        subtype: 'error_during_execution',
        is_error: true,
        total_cost_usd: 0,
        errors: ['Claude Code 2.0.1 is below the minimum version 2.1.0'],
        startup_failure_reason: 'cli_version_too_old',
      }),
    );
    fake.end(new Error('Claude Code process exited with code 1'));
    await s.whenEnded();

    expect(s.status).toBe('failed');
    expect(s.startupFailure).toMatchObject({ reason: 'cli_version_too_old', setup: true });
    const errors = itemsOf(events).filter((i) => i.kind === 'system' && i.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      text: expect.stringContaining(s.startupFailure!.title),
    });
    expect(errors[0]).toMatchObject({ text: expect.stringContaining('minimum version 2.1.0') });
    // The UI shows its setup screen for this chat (§6.4).
    expect(errors[0]).toMatchObject({ setup: true });
  });

  it('resume of a session held by a background process fails with an explanation', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.resume('held-id', '/p', opts);
    adapter.lastSession().emit(
      result('r-held', {
        subtype: 'error_during_execution',
        is_error: true,
        total_cost_usd: 0,
        errors: ['session is running as a background session'],
        startup_failure_reason: 'session_held_by_background',
      }),
    );
    adapter.lastSession().end(new Error('Claude Code process exited with code 1'));
    await s.whenEnded();

    expect(s.status).toBe('failed');
    expect(s.startupFailure).toMatchObject({
      reason: 'session_held_by_background',
      title: 'Chat is running in the background',
      setup: false,
    });
    const errors = itemsOf(events).filter((i) => i.kind === 'system' && i.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ text: expect.stringContaining('background session') });
  });

  it('shows the raw reason for a startup failure this Threadgarden does not know', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(
      result('r-start', {
        subtype: 'error_during_execution',
        is_error: true,
        errors: [],
        startup_failure_reason: 'future_reason',
      }),
    );
    fake.end();
    await s.whenEnded();
    expect(s.status).toBe('failed');
    expect(s.startupFailure).toMatchObject({ reason: 'future_reason', setup: false });
    const error = itemsOf(events).find((i) => i.kind === 'system' && i.level === 'error');
    expect(error).toMatchObject({ text: expect.stringContaining('future_reason') });
  });

  it('has no startup failure for an ordinary error result', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    adapter.lastSession().emit(result('r1', { subtype: 'error_max_turns', is_error: true }));
    await settle();
    expect(s.startupFailure).toBeUndefined();
    expect(s.status).toBe('idle');
  });

  it('end closes the process, cancels pending requests and returns to history', async () => {
    const { adapter, registry, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const pending = fake.requestPermission('Bash', { command: 'x' }, { requestId: 'e1' });
    await settle();
    const id = s.pendingRequests()[0]!.id;

    s.end();
    await s.whenEnded();
    expect(fake.closed).toBe(true);
    expect(s.status).toBe('history');
    expect(s.live).toBe(false);
    expect(registry.live.has(s.sessionId)).toBe(false);
    await expect(pending).resolves.toMatchObject({ behavior: 'deny' });
    expect(latest(events, id)).toMatchObject({ state: 'cancelled' });
  });

  it('resume starts the SDK with resume and the same session id, idle until a message', () => {
    const { adapter, registry, opts } = setup();
    const s = LiveSession.resume('sess-1', '/p', opts);
    const fake = adapter.lastSession();
    expect(s.sessionId).toBe('sess-1');
    expect(fake.options.resume).toBe('sess-1');
    expect(fake.options.sessionId).toBeUndefined();
    expect(fake.sent).toEqual([]);
    expect(s.status).toBe('idle');
    expect(registry.live.get('sess-1')).toBe('/p');
    expect(s.send({ text: 'continue' })).toEqual({ queued: false });
    expect(s.status).toBe('working');
  });

  it('replays events after seq without gaps or duplicates', async () => {
    const { adapter, timers, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(init(s.sessionId));
    fake.emit(streamEvent('m', { type: 'message_start', message: { id: 'api1' } }));
    fake.emit(
      streamEvent('b', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
    );
    for (let i = 0; i < 30; i++) {
      fake.emit(
        streamEvent(`d${i}`, {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: `${i} ` },
        }),
      );
      await settle();
      timers.advance(10);
    }
    fake.emit(result('r'));
    await settle();

    const emitted = chatEvents(events);
    const seqs = emitted.map(seqOf);
    expect(seqs).toEqual(Array.from({ length: emitted.length }, (_, i) => i + 1));
    expect(s.since(0)).toEqual(emitted);
    for (const k of [1, 5, Math.floor(emitted.length / 2), emitted.length]) {
      expect(s.since(k)).toEqual(emitted.slice(k));
    }
  });

  it('coalesces a burst of streaming deltas into at most one chat.items emit per 33 ms', async () => {
    const { adapter, timers, events, itemEmitTimes: emitTimes, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    emitTimes.length = 0;
    timers.advance(100);

    fake.emit(streamEvent('m', { type: 'message_start', message: { id: 'api1' } }));
    fake.emit(
      streamEvent('b', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
    );
    // 100 deltas in one tick: one leading emit at most, the rest wait for the window.
    for (let i = 0; i < 100; i++) {
      fake.emit(
        streamEvent(`d${i}`, {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'x' },
        }),
      );
    }
    await settle();
    expect(emitTimes.length).toBeLessThanOrEqual(1);
    timers.advance(33);
    expect(latest(events, 'b')).toMatchObject({ markdown: 'x'.repeat(100), streaming: true });

    // Steady trickle: one delta every 5 ms for 300 ms.
    for (let i = 0; i < 60; i++) {
      fake.emit(
        streamEvent(`t${i}`, {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'y' },
        }),
      );
      await settle();
      timers.advance(5);
    }
    timers.advance(33);
    for (let i = 1; i < emitTimes.length; i++) {
      expect(emitTimes[i]! - emitTimes[i - 1]!).toBeGreaterThanOrEqual(33);
    }
    expect(emitTimes.length).toBeLessThanOrEqual(1 + Math.ceil((300 + 33 + 33) / 33));
    expect(latest(events, 'b')).toMatchObject({
      markdown: 'x'.repeat(100) + 'y'.repeat(60),
    });
    expect(s.status).toBe('working');
  });

  it('v1.2 C1: firstReplyText reads the first reply, buffered parts included, publishing nothing', async () => {
    const { adapter, timers, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    expect(s.firstReplyText()).toBe('');
    timers.advance(100);
    fake.emit(streamEvent('m', { type: 'message_start', message: { id: 'api1' } }));
    fake.emit(
      streamEvent('b', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
    );
    await settle();
    for (const text of ['Let me ', 'look.']) {
      fake.emit(
        streamEvent(`d-${text}`, {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        }),
      );
    }
    await settle();
    const emitted = events.length;
    // The deltas wait in the coalescing buffer; reading them publishes nothing.
    expect(s.firstReplyText()).toBe('Let me look.');
    expect(events.length).toBe(emitted);
    fake.emit(assistantText('a2', 'A second reply'));
    await settle();
    timers.advance(100);
    expect(s.firstReplyText()).toBe('Let me look.');
  });

  it('flushes coalesced items before a status change so order is preserved', async () => {
    const { adapter, events, opts } = setup();
    LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(assistantText('a1', 'first'));
    fake.emit(assistantText('a2', 'second'));
    fake.emit(result('r1'));
    await settle();
    const idleAt = events.findIndex(
      (e) => e.event === 'chat.status' && (e.data as { status: string }).status === 'idle',
    );
    const itemsAt = events.findIndex(
      (e) =>
        e.event === 'chat.items' &&
        (e.data as { items: ChatItem[] }).items.some((i) => i.id === 'turn-end:a2'),
    );
    expect(itemsAt).toBeGreaterThanOrEqual(0);
    expect(itemsAt).toBeLessThan(idleAt);
  });

  it('maintains header info from init, status and result and emits it via chat.status', async () => {
    const { adapter, events, opts, timers } = setup();
    const onContextWindow = vi.fn();
    const s = LiveSession.create(
      '/p',
      { text: 'go' },
      { ...opts, effort: 'medium', onContextWindow },
    );
    const fake = adapter.lastSession();
    const headers = () =>
      events
        .filter((e) => e.event === 'chat.status')
        .map((e) => (e.data as { header?: unknown }).header);

    fake.emit(init(s.sessionId, { permissionMode: 'acceptEdits' }));
    await settle();
    expect(headers().at(-1)).toEqual({
      model: 'claude-opus-5-5',
      permissionMode: 'acceptEdits',
      claudeVersion: '2.9.0',
      effort: 'medium',
      todoTool: 'none', // the init helper lists no tools
      auth: { kind: 'other', label: 'Unknown' }, // FakeSession's empty account info
    });

    const before = headers().length;
    fake.emit(init(s.sessionId, { permissionMode: 'acceptEdits' }));
    await settle();
    expect(headers().length).toBe(before); // unchanged header → no event

    fake.emit(
      sdk({
        type: 'system',
        subtype: 'status',
        status: null,
        permissionMode: 'plan',
        uuid: 'st',
        session_id: 's',
      }),
    );
    await settle();
    expect(s.header.permissionMode).toBe('plan');
    expect(headers().at(-1)).toMatchObject({ permissionMode: 'plan' });

    fake.emit(
      assistantText('a1', 'hi', {
        input_tokens: 10,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 20000,
        output_tokens: 90,
      }),
    );
    fake.emit(
      result('r1', {
        total_cost_usd: 0.42,
        modelUsage: { 'claude-opus-5-5': { contextWindow: 200000, inputTokens: 10 } },
      }),
    );
    await settle();
    expect(s.header).toMatchObject({
      costUsd: 0.42,
      contextUsage: { used: 21100, max: 200000 },
      // The cache was written without a lifetime breakdown: the 5-minute default.
      lastReply: { at: timers.now(), cacheTtlMs: 5 * 60_000 },
    });
    expect(headers().at(-1)).toMatchObject({ costUsd: 0.42, lastReply: { at: timers.now() } });
    // The window size is remembered for when no process reports it.
    expect(onContextWindow).toHaveBeenCalledWith(s.sessionId, undefined, 200000);

    // Claude Code compacts the idle chat: the header says so (no cache warning then).
    fake.emit(
      sdk({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb1',
        session_id: 's',
        compact_metadata: { trigger: 'auto', pre_tokens: 21100 },
      }),
    );
    await settle();
    expect(headers().at(-1)).toMatchObject({ lastReply: { compacted: true } });

    s.setAuth({ kind: 'subscription', label: 'Claude Max' });
    expect(headers().at(-1)).toMatchObject({ auth: { kind: 'subscription', label: 'Claude Max' } });
  });

  it('creates and resumes a chat in bypassPermissions', () => {
    const { adapter, opts } = setup();
    const bypass = { ...opts, permissionMode: 'bypassPermissions' as const };
    LiveSession.create('/p', { text: 'go' }, bypass);
    LiveSession.resume('sess-1', '/p', bypass);
    expect(adapter.started.map((o) => o.permissionMode)).toEqual([
      'bypassPermissions',
      'bypassPermissions',
    ]);
  });

  it('switches a running chat to bypassPermissions', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, { ...opts, permissionMode: 'default' });
    const fake = adapter.lastSession();
    await s.setPermissionMode('bypassPermissions');
    expect(fake.permissionMode).toBe('bypassPermissions');
    expect(s.choices.permissionMode).toBe('bypassPermissions');
    expect(s.header.permissionMode).toBe('bypassPermissions');
  });

  it('setModel, setPermissionMode and setEffort apply live and update the header', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();

    await s.setModel('claude-sonnet-5');
    expect(fake.model).toBe('claude-sonnet-5');
    expect(s.header.model).toBe('claude-sonnet-5');

    await s.setPermissionMode('plan');
    expect(fake.permissionMode).toBe('plan');
    expect(s.header.permissionMode).toBe('plan');

    await s.setEffort('high');
    const last = fake.sent.at(-1)!;
    expect(last.message.content).toEqual([{ type: 'text', text: '/effort high' }]);
    expect(last).not.toHaveProperty('client_composed');
    expect(s.header.effort).toBe('high');
  });

  it('snapshot returns the tail of items with the current seq, status and header', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(assistantText('a1', 'one'));
    fake.emit(assistantText('a2', 'two'));
    fake.emit(assistantText('a3', 'three'));
    await settle();

    const snap = s.snapshot(2);
    expect(snap.items.map((i) => i.id)).toEqual(['a2', 'a3']);
    expect(snap.hasMore).toBe(true);
    expect(snap.status).toBe('working');
    expect(snap.seq).toBe(s.seq);
    // Nothing is held back: everything up to snap.seq is in the log.
    expect(s.since(snap.seq)).toEqual([]);
    expect(s.snapshot(10).hasMore).toBe(false);
  });

  it('sets the header auth from accountInfo once per process, after init', async () => {
    const { adapter, opts, events } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.account = { subscriptionType: 'max', apiProvider: 'firstParty' };
    const spy = vi.spyOn(fake, 'accountInfo');
    expect(spy).not.toHaveBeenCalled();
    fake.emit(init(s.sessionId));
    fake.emit(init(s.sessionId));
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(s.header.auth).toEqual({ kind: 'subscription', label: 'Max subscription' });
    const last = events.filter((e) => e.event === 'chat.status').at(-1);
    expect(last?.data).toMatchObject({ header: { auth: { kind: 'subscription' } } });
  });

  it('onAccount is called with the accountInfo answer', async () => {
    const seen: unknown[] = [];
    const { adapter, opts } = setup({ onAccount: (info) => seen.push(info) });
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.account = { email: 'me@example.com', subscriptionType: 'max', apiProvider: 'firstParty' };
    fake.emit(init(s.sessionId));
    await settle();
    expect(seen).toEqual([fake.account]);
  });

  it('reports a throwing onAccount instead of throwing', async () => {
    const errors: string[] = [];
    const { adapter, opts } = setup({
      onAccount: () => {
        throw new Error('boom');
      },
      onError: (_e, ctx) => errors.push(ctx),
    });
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    adapter.lastSession().emit(init(s.sessionId));
    await settle();
    expect(errors).toEqual([`onAccount (session ${s.sessionId})`]);
  });

  it('reports a failing accountInfo without an auth label', async () => {
    const errors: string[] = [];
    const { adapter, opts } = setup({ onError: (_e, ctx) => errors.push(ctx) });
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.accountInfo = () => Promise.reject(new Error('no account'));
    fake.emit(init(s.sessionId));
    await settle();
    expect(s.header.auth).toBeUndefined();
    expect(errors).toEqual([`accountInfo (session ${s.sessionId})`]);
  });

  it('authLabel: API key wins, then a claude.ai login, then the provider', () => {
    expect(authLabel({ apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'claude.ai' })).toEqual({
      kind: 'apiKey',
      label: 'API key',
    });
    expect(authLabel({ apiKeySource: 'apiKeyHelper' })).toEqual({
      kind: 'apiKey',
      label: 'API key (apiKeyHelper)',
    });
    expect(authLabel({ subscriptionType: 'pro' })).toEqual({
      kind: 'subscription',
      label: 'Pro subscription',
    });
    expect(authLabel({ tokenSource: 'claude.ai' })).toEqual({
      kind: 'subscription',
      label: 'Subscription',
    });
    expect(authLabel({ apiKeySource: 'none', apiProvider: 'bedrock' })).toEqual({
      kind: 'other',
      label: 'Amazon Bedrock',
    });
    expect(authLabel({})).toEqual({ kind: 'other', label: 'Unknown' });
  });

  it('never offers or applies a setMode → bypassPermissions suggestion as an Always allow rule', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const bypass: PermissionUpdate = {
      type: 'setMode',
      mode: 'bypassPermissions',
      destination: 'session',
    };
    const rule = suggestion('Bash(ls:*)');
    const chosen = fake.requestPermission(
      'Bash',
      { command: 'ls' },
      { requestId: 'r1', suggestions: [bypass, rule] },
    );
    await settle();
    expect(s.pendingRequests()[0]).toMatchObject({ suggestions: [rule] });
    s.respond('r1', { decision: 'allowAlways', suggestionIndex: 0 });
    await expect(chosen).resolves.toEqual({ behavior: 'allow', updatedPermissions: [rule] });
  });

  it('rejects allowAlways with a suggestion index that does not exist', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    void fake.requestPermission(
      'Bash',
      { command: 'ls' },
      { requestId: 'r1', suggestions: [suggestion('Bash(ls:*)')] },
    );
    await settle();
    expect(() => s.respond('r1', { decision: 'allowAlways', suggestionIndex: 3 })).toThrow(
      ServiceError,
    );
    expect(s.pendingRequests()).toHaveLength(1);
  });

  it('maps a streamed item id to its SDK message uuid and back', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(streamEvent('st', { type: 'message_start', message: { id: 'api1' } }));
    fake.emit(
      streamEvent('sb', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
    );
    fake.emit(
      sdk({
        type: 'assistant',
        uuid: 'final',
        session_id: 's',
        parent_tool_use_id: null,
        message: { id: 'api1', role: 'assistant', content: [{ type: 'text', text: 'hey' }] },
      }),
    );
    await settle();
    expect(s.messageUuidOf('sb')).toBe('final');
    expect(s.resolveItemId('final')).toBe('sb');
  });
});

describe('a message the service wrote', () => {
  const crash = async (frames: (uuid: string) => SDKMessage[]) => {
    const back: string[] = [];
    const { adapter, events, opts } = setup({ onAutomaticReturned: (id) => back.push(id) });
    const s = LiveSession.create('/p', { text: 'Report', automatic: true }, opts);
    const fake = adapter.lastSession();
    for (const m of frames(fake.sent[0]!.uuid!)) fake.emit(m);
    await settle();
    fake.end(new Error('boom'));
    await settle();
    expect(s.status).toBe('failed');
    expect(events.some((e) => e.event === 'messagesReturned')).toBe(false);
    return back.length;
  };
  const agentOutput = sdk({
    type: 'assistant',
    uuid: 'sub',
    session_id: 's',
    parent_tool_use_id: 'toolu_1',
    message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: 'x' }] },
  });

  it.each<[string, number, (uuid: string) => SDKMessage[]]>([
    ['nothing was heard', 1, () => []],
    ['it only arrived', 1, (id) => [lifecycle(id, 'queued')]],
    ['an agent of the turn before spoke', 1, () => [agentOutput]],
    ['another turn spoke', 1, (id) => [lifecycle(id, 'queued'), assistantText('a', 'Hm')]],
    ['it was taken up', 0, (id) => [lifecycle(id, 'queued'), lifecycle(id, 'started')]],
    ['its turn spoke, without lifecycle frames', 0, () => [assistantText('a', 'I see')]],
    ['its turn ended', 0, () => [result('r')]],
    ['it was cancelled before', 1, (id) => [lifecycle(id, 'cancelled')]],
  ])('comes back from a process that dies when %s: %i times', async (_when, times, frames) => {
    expect(await crash(frames)).toBe(times);
  });

  it('comes back when the chat is ended before it was read', () => {
    const back: string[] = [];
    const { opts } = setup({ onAutomaticReturned: (id) => back.push(id) });
    const s = LiveSession.create('/p', { text: 'Report', automatic: true }, opts);
    s.end();
    expect(back).toEqual([s.sessionId]);
  });

  it('comes back once when the service stops, and the process and the user keep theirs', () => {
    const back: string[] = [];
    const { adapter, events, opts } = setup({ onAutomaticReturned: (id) => back.push(id) });
    const s = LiveSession.create('/p', { text: 'Report', automatic: true }, opts);
    s.send({ text: 'Mine' });
    s.returnAutomatic();
    s.returnAutomatic();
    expect(back).toEqual([s.sessionId]);
    expect(adapter.lastSession().closed).toBe(false);
    expect(events.some((e) => e.event === 'messagesReturned')).toBe(false);
  });
});

const taskEvents = (events: EventMsg[]) =>
  events
    .filter((e) => e.event === 'chat.tasks')
    .map((e) => e.data as { sessionId: string; seq: number; tasks: ChatTask[] });
const lastTasks = (events: EventMsg[]): ChatTask[] | undefined => taskEvents(events).at(-1)?.tasks;

describe('LiveSession tasks', () => {
  it('folds SDK task messages into chat.tasks events, without chat items for them', async () => {
    const { adapter, timers, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    await settle();
    const itemsBefore = itemsOf(events).length;
    fake.emit(
      started('a1', {
        task_type: 'local_agent',
        subagent_type: 'Explore',
        description: 'Look around',
        tool_use_id: 'toolu_1',
      }),
    );
    fake.emit(progress('a1', { usage: { total_tokens: 7, tool_uses: 1, duration_ms: 5 } }));
    fake.emit(level([]));
    await settle();
    timers.advance(33);
    expect(itemsOf(events)).toHaveLength(itemsBefore);
    expect(lastTasks(events)).toEqual([
      expect.objectContaining({
        taskId: 'a1',
        kind: 'agent',
        subagentType: 'Explore',
        status: 'running',
        tokens: 7,
        toolUses: 1,
        toolUseId: 'toolu_1',
        startedAt: expect.any(Number),
      }),
    ]);
    expect(taskEvents(events).every((e) => e.sessionId === s.sessionId)).toBe(true);
    expect(s.tasks()).toEqual(lastTasks(events));
  });

  it("publishes an agent's model from the messages its subagent streams", async () => {
    const { adapter, timers, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    await settle();
    fake.emit(started('a1', { task_type: 'local_agent', tool_use_id: 'toolu_1', prompt: 'Look' }));
    fake.emit(
      sdk({
        type: 'assistant',
        uuid: 'sub1',
        session_id: 's',
        parent_tool_use_id: 'toolu_1',
        message: {
          id: 'api-sub',
          role: 'assistant',
          model: 'claude-haiku-5',
          content: [{ type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: 'a' } }],
        },
      }),
    );
    await settle();
    timers.advance(33);
    expect(lastTasks(events)).toEqual([
      expect.objectContaining({ taskId: 'a1', model: 'claude-haiku-5', prompt: 'Look' }),
    ]);
    expect(s.tasks()).toEqual(lastTasks(events));
  });

  it('tracks tasks even when rendering a task message throws', async () => {
    const { adapter, timers, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    await settle();
    const push = vi.spyOn(Normalizer.prototype, 'push').mockImplementation(() => {
      throw new Error('render failed');
    });
    try {
      fake.emit(started('b1', { task_type: 'local_bash', description: 'npm run dev' }));
      await settle();
      timers.advance(33);
    } finally {
      push.mockRestore();
    }
    expect(s.tasks()).toEqual([
      expect.objectContaining({ taskId: 'b1', kind: 'shell', status: 'running' }),
    ]);
    expect(lastTasks(events)).toEqual(s.tasks());
    // The odd message is still reported in the chat.
    expect(itemsOf(events).some((i) => i.kind === 'system' && /render failed/.test(i.text))).toBe(
      true,
    );
  });

  it('coalesces task changes into at most one chat.tasks emit per 33 ms', async () => {
    const { adapter, timers, events, opts } = setup();
    const times: number[] = [];
    LiveSession.create(
      '/p',
      { text: 'go' },
      {
        ...opts,
        emit: (e) => {
          events.push(e);
          if (e.event === 'chat.tasks') times.push(timers.now());
        },
      },
    );
    const fake = adapter.lastSession();
    await settle();
    timers.advance(100);
    fake.emit(started('a1', { task_type: 'local_agent' }));
    for (let i = 1; i <= 50; i++) {
      fake.emit(progress('a1', { usage: { total_tokens: i, tool_uses: i, duration_ms: i } }));
    }
    await settle();
    // A burst in one tick: one leading emit at most, the rest wait for the window.
    expect(times.length).toBeLessThanOrEqual(1);
    timers.advance(33);
    expect(lastTasks(events)?.[0]).toMatchObject({ tokens: 50 });
    // Steady trickle: one change every 5 ms for 300 ms.
    for (let i = 51; i <= 110; i++) {
      fake.emit(progress('a1', { usage: { total_tokens: i, tool_uses: i, duration_ms: i } }));
      await settle();
      timers.advance(5);
    }
    timers.advance(33);
    for (let i = 1; i < times.length; i++) {
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(33);
    }
    expect(times.length).toBeLessThanOrEqual(2 + Math.ceil((300 + 33) / 33));
    expect(lastTasks(events)?.[0]).toMatchObject({ tokens: 110 });
  });

  it('chat.tasks events share the session seq: since() replays them and snapshot() lists the tasks', async () => {
    const { adapter, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(init(s.sessionId));
    fake.emit(started('b1', { task_type: 'local_bash', description: 'npm run dev' }));
    fake.emit(assistantText('a1', 'started the server'));
    fake.emit(result('r1'));
    await settle();
    // Buffered (coalesced) task changes are flushed by snapshot and since.
    fake.emit(progress('b1', { description: 'npm run dev (port 5173)' }));
    await settle();
    const snap = s.snapshot(10);
    expect(snap.tasks).toEqual([
      expect.objectContaining({
        taskId: 'b1',
        kind: 'shell',
        description: 'npm run dev (port 5173)',
      }),
    ]);
    const emitted = chatEvents(events);
    expect(emitted.map(seqOf)).toEqual(Array.from({ length: emitted.length }, (_, i) => i + 1));
    expect(snap.seq).toBe(emitted.length);
    const replay = s.since(0);
    expect(replay).toEqual(emitted);
    expect(replay !== 'gap' && replay.some((e) => e.event === 'chat.tasks')).toBe(true);
    expect(lastTasks(events)).toEqual(snap.tasks);
  });

  it('skips a chat.tasks emit when nothing visible changed', async () => {
    const { adapter, timers, events, opts } = setup();
    LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(started('b1', { task_type: 'local_bash' }));
    await settle();
    timers.advance(100);
    const n = taskEvents(events).length;
    fake.emit(level([{ task_id: 'b1', task_type: 'local_bash', description: 'task b1' }]));
    await settle();
    timers.advance(100);
    expect(taskEvents(events).length).toBe(n + 1); // now backgrounded
    fake.emit(level([{ task_id: 'b1', task_type: 'local_bash', description: 'task b1' }]));
    await settle();
    timers.advance(100);
    expect(taskEvents(events).length).toBe(n + 1);
  });

  it('stopTask asks the SDK to stop the task; the stopped notification updates it', async () => {
    const { adapter, timers, events, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    await s.stopTask('b1');
    expect(fake.stoppedTasks).toEqual(['b1']);
    fake.emit(notification('b1', 'stopped'));
    await settle();
    timers.advance(33);
    expect(lastTasks(events)?.[0]).toMatchObject({
      status: 'stopped',
      endedAt: expect.any(Number),
    });
    // Stopping a task that already ended is a no-op.
    await s.stopTask('b1');
    expect(fake.stoppedTasks).toEqual(['b1']);
  });

  it('counts the running tasks and reports each change of the count (R29)', async () => {
    const changes: [string, number][] = [];
    const { adapter, timers, opts } = setup({ onRunningTasks: (id, n) => changes.push([id, n]) });
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    await settle();
    expect(s.runningTasks).toBe(0);
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    timers.advance(33);
    expect(s.runningTasks).toBe(1);
    expect(changes).toEqual([[s.sessionId, 1]]);
    // Progress of a running task does not change the count.
    fake.emit(progress('b1', { usage: { total_tokens: 3, tool_uses: 1, duration_ms: 1 } }));
    fake.emit(started('a1', { task_type: 'local_agent' }));
    await settle();
    timers.advance(33);
    expect(changes).toEqual([
      [s.sessionId, 1],
      [s.sessionId, 2],
    ]);
    // Paused and ended tasks do not count; the turn's own status is irrelevant.
    fake.emit(updated('a1', { status: 'paused' }));
    fake.emit(result('r1'));
    await settle();
    timers.advance(33);
    expect(s.status).toBe('idle');
    expect(s.runningTasks).toBe(1);
    fake.emit(notification('b1', 'stopped'));
    await settle();
    timers.advance(33);
    expect(s.runningTasks).toBe(0);
    expect(changes.at(-1)).toEqual([s.sessionId, 0]);
    // The process ending empties the list: nothing left to report.
    const before = changes.length;
    s.end();
    expect(s.runningTasks).toBe(0);
    expect(changes).toHaveLength(before);
  });

  it('a process that ends with tasks running reports the count back to 0', async () => {
    const changes: number[] = [];
    const { adapter, timers, opts } = setup({ onRunningTasks: (_id, n) => changes.push(n) });
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    adapter.lastSession().emit(started('b1', { task_type: 'local_bash' }));
    await settle();
    timers.advance(33);
    s.end();
    expect(changes).toEqual([1, 0]);
    expect(s.runningTasks).toBe(0);
  });

  it('stopTask errors: UNKNOWN_TASK, STOP_FAILED, NOT_LIVE', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(started('b1', { task_type: 'local_bash' }));
    await settle();
    const codeOf = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => (e instanceof ServiceError ? e.code : String(e)),
      );
    expect(await codeOf(s.stopTask('nope'))).toBe('UNKNOWN_TASK');
    fake.stopTaskError = new Error('Task b1 is not running');
    expect(await codeOf(s.stopTask('b1'))).toBe('STOP_FAILED');
    s.end();
    expect(await codeOf(s.stopTask('b1'))).toBe('NOT_LIVE');
  });

  it("ends a foreground task with no end edge at its turn's result; background tasks keep running", async () => {
    const changes: number[] = [];
    const { adapter, timers, events, opts } = setup({
      onRunningTasks: (_id, n) => changes.push(n),
    });
    const s = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(started('a1', { task_type: 'local_agent', is_backgrounded: false }));
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    timers.advance(33);
    expect(s.runningTasks).toBe(2);
    fake.emit(result('r1'));
    await settle();
    timers.advance(33);
    expect(s.status).toBe('idle');
    expect(lastTasks(events)).toEqual([
      expect.objectContaining({ taskId: 'a1', status: 'unknown', endedAt: expect.any(Number) }),
      expect.objectContaining({ taskId: 'b1', status: 'running' }),
    ]);
    expect(s.runningTasks).toBe(1);
    expect(changes).toEqual([1, 2, 1]);
  });

  it('forgets the tasks when the process ends (ended, paused or crashed)', async () => {
    for (const how of ['end', 'pause', 'crash'] as const) {
      const { adapter, events, opts } = setup();
      const s = LiveSession.create('/p', { text: 'go' }, opts);
      const fake = adapter.lastSession();
      fake.emit(started('b1', { task_type: 'local_bash' }));
      await settle();
      expect(s.tasks()).toHaveLength(1);
      if (how === 'end') s.end();
      else if (how === 'pause') s.pause();
      else fake.end(new Error('boom'));
      await s.whenEnded();
      await settle();
      expect(s.tasks(), how).toEqual([]);
      expect(lastTasks(events), how).toEqual([]);
      expect(s.snapshot(0).tasks, how).toEqual([]);
    }
  });
});

// ── v1.1 T2: "Your turn" and live activity ───────────────────────────────────

describe('LiveSession turn ends and activity (v1.1)', () => {
  const finished = (events: EventMsg[]) => events.filter((e) => e.event === 'chatFinished');

  it('reports each turn end once (onTurnEnded, then chatFinished) after the status is idle', async () => {
    const turns: [string, number, string][] = [];
    const ctx = setup();
    const s = LiveSession.create(
      '/work/proj',
      { text: 'Fix the build\nplease' },
      {
        ...ctx.opts,
        onTurnEnded: (id, at) => turns.push([id, at, s.status]),
      },
    );
    const fake = ctx.adapter.lastSession();
    fake.emit(init(s.sessionId));
    fake.emit(assistantText('a1', 'done'));
    await settle();
    expect(turns).toEqual([]);
    expect(finished(ctx.events)).toEqual([]);

    ctx.timers.advance(500);
    fake.emit(result('r1'));
    await settle();
    expect(turns).toEqual([[s.sessionId, ctx.timers.now(), 'idle']]);
    expect(finished(ctx.events)).toEqual([
      {
        event: 'chatFinished',
        data: { sessionId: s.sessionId, title: 'Fix the build', projectName: 'proj' },
      },
    ]);
    // chatFinished follows the idle status (a client acting on it sees the new state).
    const order = ctx.events.map((e) =>
      e.event === 'chat.status' ? (e.data as { status: string }).status : e.event,
    );
    expect(order.lastIndexOf('idle')).toBeLessThan(order.indexOf('chatFinished'));

    s.send({ text: 'again' });
    fake.emit(assistantText('a2', 'ok'));
    fake.emit(result('r2'));
    await settle();
    expect(turns).toHaveLength(2);
    expect(finished(ctx.events)).toHaveLength(2);
  });

  it('a turn the user stopped from Threadgarden is not a finished turn; the next one is', async () => {
    const turns: string[] = [];
    const ctx = setup({ onTurnEnded: (id) => turns.push(id) });
    const s = LiveSession.create('/p', { text: 'long job' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(assistantText('a1', 'working on it'));
    await settle();
    await s.interrupt(); // Stop / Esc
    expect(fake.interrupted).toBe(1);
    fake.emit(result('r1', { subtype: 'error_during_execution', is_error: true }));
    await settle();
    expect(s.status).toBe('idle');
    expect(turns).toEqual([]);
    expect(finished(ctx.events)).toEqual([]);

    // The next turn is announced as usual.
    s.send({ text: 'go on' });
    fake.emit(result('r2'));
    await settle();
    expect(turns).toEqual([s.sessionId]);
    expect(finished(ctx.events)).toHaveLength(1);

    // Stop pressed while idle (nothing to stop) does not swallow the next turn end.
    await s.interrupt();
    s.send({ text: 'one more' });
    fake.emit(result('r3'));
    await settle();
    expect(turns).toHaveLength(2);
    expect(finished(ctx.events)).toHaveLength(2);
  });

  it('a failed interrupt leaves the turn end announced', async () => {
    const turns: string[] = [];
    const ctx = setup({ onTurnEnded: (id) => turns.push(id) });
    const s = LiveSession.create('/p', { text: 'job' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    vi.spyOn(fake, 'interrupt').mockRejectedValueOnce(new Error('no'));
    await expect(s.interrupt()).rejects.toThrow('no');
    fake.emit(result('r1'));
    await settle();
    expect(turns).toEqual([s.sessionId]);
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('a result with a queued follow-up is not a finished turn (R28); the last result is', async () => {
    const turns: string[] = [];
    const ctx = setup({ onTurnEnded: (id) => turns.push(id) });
    const s = LiveSession.create('/p', { text: 'first' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    expect(s.send({ text: 'second' })).toEqual({ queued: true });
    fake.emit(result('r1')); // Claude goes straight on to "second"
    await settle();
    expect(turns).toEqual([]);
    expect(finished(ctx.events)).toEqual([]);

    fake.emit(assistantText('a2', 'answering second'));
    fake.emit(result('r2'));
    await settle();
    expect(turns).toEqual([s.sessionId]);
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('follow-ups queued during one turn are picked up together by the next (R28)', async () => {
    const ctx = setup();
    const s = LiveSession.create('/p', { text: 'first' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    s.send({ text: 'second' });
    s.send({ text: 'third' });
    fake.emit(result('r1'));
    await settle();
    expect(finished(ctx.events)).toEqual([]);
    fake.emit(result('r2')); // the turn that answered both
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
    // The next turn starts with an empty queue: its end is reported.
    s.send({ text: 'fourth' });
    fake.emit(result('r3'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(2);
  });

  // ── "Your turn" waits for the chat's agents ──────────────────────────────

  const bgAgent = (id: string) =>
    started(id, {
      task_type: 'local_agent',
      subagent_type: 'general-purpose',
      is_backgrounded: true,
    });

  /** The chats that became the user's: a turn end that says so, or one announced after its agents. */
  const yourTurns = () => {
    const ids: string[] = [];
    const opts: Partial<LiveSessionOptions> = {
      onTurnEnded: (id, _at, _ok, yourTurn) => {
        if (yourTurn) ids.push(id);
      },
      onYourTurn: (id) => ids.push(id),
    };
    return { ids, opts };
  };

  it('a turn that ends while a background agent runs is not a finished turn; the turn its end wakes is', async () => {
    const { ids: turns, opts } = yourTurns();
    const ctx = setup(opts);
    const s = LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(assistantText('a1', 'An agent is on it; I will wait.'));
    fake.emit(result('r1'));
    await settle();
    expect(s.status).toBe('idle');
    expect(turns).toEqual([]);
    expect(finished(ctx.events)).toEqual([]);

    // The agent ends and its notification wakes the main thread.
    fake.emit(notification('ag1', 'completed'));
    fake.emit(assistantText('a2', 'The agent reports: done.'));
    await settle();
    expect(s.status).toBe('working');
    fake.emit(result('r2'));
    await settle();
    expect(turns).toEqual([s.sessionId]);
    expect(finished(ctx.events)).toHaveLength(1);
    // The grace for a turn that never comes does not announce it again.
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('the turn end waits for the last of several agents', async () => {
    const ctx = setup();
    LiveSession.create('/p', { text: 'fan out' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(bgAgent('ag2'));
    fake.emit(result('r1'));
    fake.emit(notification('ag1', 'completed'));
    fake.emit(assistantText('a2', 'One back, one to go.'));
    fake.emit(result('r2'));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toEqual([]);

    fake.emit(notification('ag2', 'failed'));
    fake.emit(assistantText('a3', 'Both are back.'));
    fake.emit(result('r3'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('background shells and paused agents do not hold the turn end', async () => {
    const ctx = setup();
    LiveSession.create('/p', { text: 'start the dev server' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    fake.emit(bgAgent('ag1'));
    fake.emit(updated('ag1', { status: 'paused' }));
    fake.emit(result('r1'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('when the last agent ends and no turn follows, the turn end comes after a grace', async () => {
    const { ids: turns, opts } = yourTurns();
    const ctx = setup(opts);
    const s = LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1'));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2); // agents still running: no grace yet
    expect(finished(ctx.events)).toEqual([]);

    // Stopped from the Activity panel; Claude Code starts no turn for it.
    fake.emit(notification('ag1', 'stopped'));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS - 1);
    expect(finished(ctx.events)).toEqual([]);
    ctx.timers.advance(1);
    expect(turns).toEqual([s.sessionId]);
    expect(finished(ctx.events)).toHaveLength(1);
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('an agent leaving the level without an end edge also ends the wait', async () => {
    const ctx = setup();
    LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(level([{ task_id: 'ag1', task_type: 'local_agent', description: 'task ag1' }]));
    fake.emit(result('r1'));
    fake.emit(level([]));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS);
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('a turn the user stopped while agents ran stays unannounced after they end', async () => {
    const ctx = setup();
    const s = LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    await settle();
    await s.interrupt();
    fake.emit(result('r1', { subtype: 'error_during_execution', is_error: true }));
    fake.emit(notification('ag1', 'completed'));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toEqual([]);
  });

  it('a chat that ends while waiting for its agents is not announced', async () => {
    const ctx = setup();
    const s = LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1'));
    await settle();
    s.end();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toEqual([]);
  });

  it('a Codex chat does not wait for its agents: nothing is known to wake it', async () => {
    const ctx = setup({ model: 'codex:gpt-5' });
    const s = LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    expect(s.sessionId).toMatch(/^codex-/);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('only agents and workflows hold the turn end, not a teammate or another task', async () => {
    const ctx = setup();
    const s = LiveSession.create('/p', { text: 'start the team' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(started('tm1', { task_type: 'in_process_teammate', is_backgrounded: true }));
    fake.emit(started('wa1', { task_type: 'workflow_agent', is_backgrounded: true }));
    fake.emit(started('mcp1', { task_type: 'mcp_task', is_backgrounded: true }));
    fake.emit(result('r1'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
    // They still count as running work (they keep the machine awake).
    expect(s.runningAgents).toBe(3);

    fake.emit(started('wf1', { task_type: 'local_workflow', is_backgrounded: true }));
    fake.emit(assistantText('a2', 'A workflow runs.'));
    fake.emit(result('r2'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('an error result is announced at once, agents or not', async () => {
    const ctx = setup();
    LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1', { subtype: 'error_during_execution', is_error: true }));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
    fake.emit(notification('ag1', 'completed'));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it("the user's own turn is announced at once when its agents were already running, unless it starts one", async () => {
    const ctx = setup();
    const s = LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1'));
    await settle();
    expect(finished(ctx.events)).toEqual([]);

    s.send({ text: 'meanwhile, what is 2 + 2?' });
    fake.emit(assistantText('a2', '4.'));
    fake.emit(result('r2'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
    fake.emit(notification('ag1', 'completed'));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toHaveLength(1);

    // A turn of the user's that starts an agent itself waits for it.
    s.send({ text: 'research that too' });
    fake.emit(bgAgent('ag2'));
    fake.emit(result('r3'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('a chat restarted while its turn end waits is announced; one that crashes fails as usual', async () => {
    const restarted = setup();
    const s = LiveSession.create('/p', { text: 'research this' }, restarted.opts);
    restarted.adapter.lastSession().emit(bgAgent('ag1'));
    restarted.adapter.lastSession().emit(result('r1'));
    await settle();
    s.pause();
    expect(finished(restarted.events)).toHaveLength(1);
    expect(s.status).toBe('paused');

    const crashed = setup();
    const c = LiveSession.create('/p', { text: 'research this' }, crashed.opts);
    const fake = crashed.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1'));
    await settle();
    fake.end(new Error('boom'));
    await settle();
    expect(c.status).toBe('failed');
    expect(c.runningTasks).toBe(0);
    crashed.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(crashed.events)).toEqual([]);
  });

  it('Stop pressed while the turn end waits drops it', async () => {
    const ctx = setup();
    const s = LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1'));
    await settle();
    await s.interrupt();
    fake.emit(notification('ag1', 'stopped'));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toEqual([]);
  });

  it('the woken turn starting (main-thread system/init) ends the grace: one announcement', async () => {
    const ctx = setup();
    LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1'));
    fake.emit(notification('ag1', 'completed'));
    await settle();
    // A subagent's own init is not the main thread's turn.
    fake.emit(init('s', { parent_tool_use_id: 'toolu_1' }));
    fake.emit(init('s'));
    await settle();
    // The woken turn thinks for longer than the grace before it says anything.
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toEqual([]);
    fake.emit(assistantText('a2', 'The agent reports: done.'));
    fake.emit(result('r2'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it("a workflow of 250 agents holds the turn end until the workflow ends, not its agents' (#156 with #158)", async () => {
    const ctx = setup();
    const s = LiveSession.create('/p', { text: 'run the workflow' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    const phase = { type: 'workflow_phase', index: 1, title: 'Build' };
    const agents = (state: (i: number) => Record<string, unknown>) =>
      Array.from({ length: 250 }, (_, k) => ({
        type: 'workflow_agent',
        index: k + 1,
        label: `a${k + 1}`,
        phaseIndex: 1,
        phaseTitle: 'Build',
        queuedAt: 500,
        ...state(k + 1),
      }));
    const snapshot = (state: (i: number) => Record<string, unknown>) =>
      progress('w1', { run_id: 'r1', workflow_progress: [phase, ...agents(state)] });
    fake.emit(started('w1', { task_type: 'local_workflow', is_backgrounded: true, run_id: 'r1' }));
    fake.emit(
      snapshot((i) =>
        i <= 100 ? { state: 'progress', agentId: `ag${i}`, startedAt: 600 } : { state: 'start' },
      ),
    );
    fake.emit(result('r1'));
    await settle();
    expect(s.runningAgents).toBeGreaterThan(1);
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toEqual([]);

    // Every agent is done, but the workflow is not: its agents' ends wake nobody.
    fake.emit(snapshot((i) => ({ state: 'done', agentId: `ag${i}`, startedAt: 600 })));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toEqual([]);

    // The workflow ends; Claude Code wakes the main thread, which answers once.
    fake.emit(notification('w1', 'completed', { run_id: 'r1' }));
    fake.emit(init('s'));
    fake.emit(assistantText('a2', 'The workflow is done.'));
    fake.emit(result('r2'));
    await settle();
    expect(finished(ctx.events)).toHaveLength(1);
    ctx.timers.advance(AGENT_WAKE_GRACE_MS * 2);
    expect(finished(ctx.events)).toHaveLength(1);
    expect(s.runningAgents).toBe(0);
  });

  it('a turn end that waits still counts as a turn end; only "Your turn" waits', async () => {
    const ends: { at: number; ok: boolean; yourTurn: boolean }[] = [];
    const later: number[] = [];
    const ctx = setup({
      onTurnEnded: (_id, at, ok, yourTurn) => ends.push({ at, ok, yourTurn }),
      onYourTurn: (_id, at) => later.push(at),
    });
    LiveSession.create('/p', { text: 'research this' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(bgAgent('ag1'));
    fake.emit(result('r1'));
    await settle();
    const at = ctx.timers.now();
    expect(ends).toEqual([{ at, ok: true, yourTurn: false }]);
    expect(later).toEqual([]);

    fake.emit(notification('ag1', 'stopped'));
    await settle();
    ctx.timers.advance(AGENT_WAKE_GRACE_MS);
    expect(later).toEqual([at]);
    expect(ends).toHaveLength(1);
    expect(finished(ctx.events)).toHaveLength(1);
  });

  it('names the chat with describe when it can', async () => {
    const ctx = setup({
      describe: () => ({ title: 'Indexed title', projectName: 'Threadgarden' }),
    });
    const s = LiveSession.create('/work/proj', { text: 'hi' }, ctx.opts);
    ctx.adapter.lastSession().emit(result('r1'));
    await settle();
    expect(finished(ctx.events)[0]?.data).toEqual({
      sessionId: s.sessionId,
      title: 'Indexed title',
      projectName: 'Threadgarden',
    });
  });

  it('a startup failure is not a finished turn; a failing onTurnEnded is contained', async () => {
    const onError = vi.fn();
    const ctx = setup({
      onError,
      onTurnEnded: () => {
        throw new Error('db is locked');
      },
    });
    LiveSession.create('/p', { text: 'go' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(
      result('r-start', {
        subtype: 'error_during_execution',
        is_error: true,
        startup_failure_reason: 'cli_version_too_old',
      }),
    );
    await settle();
    expect(finished(ctx.events)).toEqual([]);
    expect(onError).not.toHaveBeenCalled();

    const ok = LiveSession.create('/p', { text: 'go' }, ctx.opts);
    ctx.adapter.lastSession().emit(result('r1'));
    await settle();
    expect(ok.status).toBe('idle');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(finished(ctx.events)).toHaveLength(1); // still announced
  });

  it('records sidebar user sends and first attention transitions, without streaming bumps', async () => {
    const user = vi.fn();
    const attention = vi.fn();
    const ctx = setup({ onUserMessage: user, onNeedsYou: attention });
    const session = LiveSession.create('/p', { text: 'go' }, ctx.opts);
    expect(user).toHaveBeenCalledTimes(1);
    const sentAt = ctx.timers.now();
    expect(user).toHaveBeenLastCalledWith(session.sessionId, sentAt);
    ctx.timers.advance(100);
    const fake = ctx.adapter.lastSession();
    const decision = fake.requestPermission('Read', { file_path: 'a' }, { requestId: 'a' });
    await settle();
    expect(attention).toHaveBeenCalledTimes(1);
    expect(attention).toHaveBeenLastCalledWith(session.sessionId, sentAt + 100);
    ctx.timers.advance(100);
    fake.emit(assistantText('stream', 'still waiting'));
    await settle();
    expect(user).toHaveBeenCalledTimes(1);
    expect(attention).toHaveBeenCalledTimes(1);
    session.respond('a', { decision: 'allow' });
    await decision;
    session.send({ text: 'follow up' });
    expect(user).toHaveBeenCalledTimes(2);
  });

  it('puts a raised sortAt on the one chat.status that follows the rise', async () => {
    const ctx = setup({});
    const statuses = () =>
      ctx.events
        .filter((e) => e.event === 'chat.status')
        .map((e) => (e.data as { sortAt?: number }).sortAt);
    const raised = () => statuses().filter((at) => at !== undefined);
    const session = LiveSession.create('/p', { text: 'go' }, ctx.opts);
    const sentAt = ctx.timers.now();
    expect(raised()).toEqual([sentAt]);
    ctx.timers.advance(100);
    const fake = ctx.adapter.lastSession();
    const decision = fake.requestPermission('Read', { file_path: 'a' }, { requestId: 'a' });
    await settle();
    expect(raised()).toEqual([sentAt, sentAt + 100]);
    // Answering hands the turn back to Claude: no rise. Nor does streamed output,
    // whose header updates carry no sortAt.
    ctx.timers.advance(100);
    session.respond('a', { decision: 'allow' });
    await decision;
    fake.emit(assistantText('r1', 'streaming'));
    await settle();
    const before = statuses().length;
    fake.emit(assistantText('r2', 'more'));
    await settle();
    expect(statuses().length).toBeGreaterThanOrEqual(before);
    expect(raised()).toEqual([sentAt, sentAt + 100]);
    // A message queued while Claude works rises (its status alone would not change).
    ctx.timers.advance(100);
    expect(session.send({ text: 'queued' })).toEqual({ queued: true });
    expect(raised()).toEqual([sentAt, sentAt + 100, sentAt + 300]);
  });

  it('tracks the time of the last real activity (sends and SDK messages) and reports it', async () => {
    const activity = vi.fn();
    const ctx = setup({ onActivity: activity });
    const restored = LiveSession.restore('old', '/p', 'failed', ctx.opts, {
      level: 'error',
      text: 'Interrupted',
    });
    expect(restored.lastActivity).toBeNull(); // a recovery note is not activity
    expect(activity).not.toHaveBeenCalled();

    const s = LiveSession.create('/p', { text: 'go' }, ctx.opts);
    const sentAt = ctx.timers.now();
    expect(s.lastActivity).toBe(sentAt);
    expect(activity).toHaveBeenLastCalledWith(s.sessionId);
    ctx.timers.advance(2_000);
    ctx.adapter.lastSession().emit(assistantText('a1', 'hello'));
    await settle();
    expect(s.lastActivity).toBe(sentAt + 2_000);
    const calls = activity.mock.calls.length;
    s.end(); // closing is not activity
    expect(s.lastActivity).toBe(sentAt + 2_000);
    expect(activity.mock.calls.length).toBe(calls);
  });
});

// ── v1.3 B: usage limits ─────────────────────────────────────────────────────

describe('LiveSession usage limits', () => {
  it('reports rate-limit events, refused turns and every result', async () => {
    const calls: string[] = [];
    const { adapter, opts } = setup({
      onRateLimit: (id, info) => calls.push(`event ${id} ${(info as { status: string }).status}`),
      onLimitError: (id) => calls.push(`refused ${id}`),
      onTurnResult: (id) => calls.push(`result ${id}`),
    });
    const s = LiveSession.create('/proj', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.emit(init('s'));
    fake.emit(
      sdk({
        type: 'rate_limit_event',
        uuid: 'rl',
        session_id: 's',
        rate_limit_info: { status: 'rejected', resetsAt: 1_800_000_000 },
      }),
    );
    fake.emit(
      sdk({
        type: 'assistant',
        uuid: 'a1',
        session_id: 's',
        parent_tool_use_id: null,
        error: 'rate_limit',
        message: {
          id: 'msg_a1',
          role: 'assistant',
          content: [{ type: 'text', text: "You've hit your limit · resets 3pm" }],
        },
      }),
    );
    fake.emit(result('r1', { is_error: true }));
    await settle();
    expect(calls).toEqual(['event s rejected', 'refused s', 'result s']);
    // The CLI's own reply about the limit still shows in the chat.
    expect(s.snapshot(10).items.some((i) => i.kind === 'assistantText')).toBe(true);
  });

  it('offers the usage reading of its process only when the SDK has one', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/proj', { text: 'hi' }, opts);
    expect(s.readUsage()).toBeUndefined();
    const fake = adapter.lastSession();
    fake.usage = async () => ({ rate_limits_available: false });
    await expect(s.readUsage()!()).resolves.toEqual({ rate_limits_available: false });
    s.end();
    expect(s.readUsage()).toBeUndefined();
  });

  it('note adds a line of its own to the chat', () => {
    const { opts } = setup();
    const s = LiveSession.create('/proj', { text: 'hi' }, opts);
    s.note('info', 'Sent late');
    expect(s.snapshot(10).items.at(-1)).toMatchObject({
      kind: 'system',
      level: 'info',
      text: 'Sent late',
    });
  });
});

describe('effective effort synchronization', () => {
  it('reads applied effort at init, after model changes and after turns', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const read = vi.fn<() => Promise<string | null | undefined>>().mockResolvedValue('high');
    fake.getEffort = read;
    fake.emit(init(session.sessionId));
    await settle();
    expect(session.header.effort).toBe('high');
    read.mockResolvedValue('medium');
    await session.setModel('other-model');
    await settle();
    expect(session.header.effort).toBe('medium');
    read.mockResolvedValue('low');
    fake.emit(result('finished'));
    await settle();
    expect(session.header.effort).toBe('low');
  });
  it('takes fresh init/status values, clears explicit null, and ignores subagent effort', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.emit(init(session.sessionId, { effort: 'high' }));
    await settle();
    expect(session.header.effort).toBe('high');
    fake.emit(sdk({ type: 'system', subtype: 'status', effort: 'low' }));
    await settle();
    expect(session.header.effort).toBe('low');
    fake.emit(
      sdk({ type: 'system', subtype: 'status', effort: 'max', parent_tool_use_id: 'agent' }),
    );
    await settle();
    expect(session.header.effort).toBe('low');
    fake.emit(sdk({ type: 'system', subtype: 'init', effort: null }));
    await settle();
    expect(session.header).toMatchObject({ effort: '', effortState: 'off' });
    fake.emit(sdk({ type: 'system', subtype: 'status', effort: null, effort_is_default: true }));
    await settle();
    expect(session.header).toMatchObject({ effort: '', effortState: 'default' });
    fake.emit(sdk({ type: 'system', subtype: 'status', effort: 'medium' }));
    await settle();
    expect(session.header).toMatchObject({ effort: 'medium', effortState: '' });
  });
  it('reports the to-do tool its start lists: tasks, todos or none', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    expect(session.header.todoTool).toBeUndefined();
    fake.emit(init(session.sessionId, { tools: ['Bash', 'Read'] }));
    await settle();
    expect(session.header.todoTool).toBe('none');
    fake.emit(init(session.sessionId, { tools: ['Bash', 'TodoWrite'] }));
    await settle();
    expect(session.header.todoTool).toBe('todos');
    fake.emit(init(session.sessionId, { tools: ['Bash', 'TaskCreate', 'TaskUpdate'] }));
    await settle();
    expect(session.header.todoTool).toBe('tasks');
  });
  it('tells no effort and a numeric budget apart from an unreported level', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const read = vi.fn<() => Promise<string | number | null | undefined>>();
    fake.getEffort = read;
    read.mockResolvedValue('high');
    fake.emit(init(session.sessionId));
    await settle();
    expect(session.header).toMatchObject({ effort: 'high', effortState: '' });
    read.mockResolvedValue(null);
    fake.emit(result('r1'));
    await settle();
    expect(session.header).toMatchObject({ effort: '', effortState: 'off' });
    read.mockResolvedValue(31999);
    fake.emit(result('r2'));
    await settle();
    expect(session.header).toMatchObject({ effort: '', effortState: 'custom' });
    read.mockResolvedValue('low');
    fake.emit(result('r3'));
    await settle();
    expect(session.header).toMatchObject({ effort: 'low', effortState: '' });
  });
  it('reads once at start and once per turn, not on per-turn inits or status frames', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const read = vi.fn<() => Promise<string | null | undefined>>().mockResolvedValue('high');
    fake.getEffort = read;
    fake.emit(init(session.sessionId));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    fake.emit(sdk({ type: 'system', subtype: 'status', permissionMode: 'default' }));
    fake.emit(init(session.sessionId));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    fake.emit(result('r1'));
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('ends a pick with its own turn on a CLI that reports neither lifecycle nor uuids', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const read = vi.fn<() => Promise<string | null | undefined>>().mockResolvedValue('low');
    fake.getEffort = read;
    fake.emit(init(session.sessionId));
    fake.emit(assistantText('a1', 'working'));
    await settle();
    await session.setEffort('max');
    expect(fake.sent.at(-1)!.message.content).toEqual([{ type: 'text', text: '/effort max' }]);
    // The running turn's result: the command has not run yet.
    fake.emit(result('r1'));
    await settle();
    expect(session.header.effort).toBe('max');
    // The command's own result: what took effect (capped to `high`) wins.
    read.mockResolvedValue('high');
    fake.emit(result('r2', { num_turns: 0 }));
    await settle();
    expect(session.header.effort).toBe('high');
    // And later readings count again.
    read.mockResolvedValue('medium');
    fake.emit(result('r3'));
    await settle();
    expect(session.header.effort).toBe('medium');
  });
  it('lets a model change end a waiting pick', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.getEffort = async () => 'low';
    fake.emit(init(session.sessionId));
    fake.emit(assistantText('a1', 'working'));
    await settle();
    await session.setEffort('high');
    await session.setModel('other-model');
    await settle();
    expect(session.header.effort).toBe('low');
  });
  it('skips a failed read and stops asking only once the CLI clearly cannot answer', async () => {
    const errors: string[] = [];
    const { adapter, opts } = setup({ onError: (_e, ctx) => errors.push(ctx) });
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const read = vi
      .fn<() => Promise<string | null | undefined>>()
      .mockRejectedValueOnce(new Error('Unknown error'))
      .mockResolvedValueOnce('high')
      .mockRejectedValue(new Error('Query closed before response received'));
    fake.getEffort = read;
    fake.emit(init(session.sessionId));
    await settle();
    expect(session.header.effort).toBeUndefined();
    fake.emit(result('r1'));
    await settle();
    expect(session.header.effort).toBe('high');
    for (const id of ['r2', 'r3', 'r4']) {
      fake.emit(result(id));
      await settle();
    }
    // Three failures in a row: reported once, then not asked again.
    expect(errors.filter((e) => e.startsWith('read effort'))).toHaveLength(1);
    fake.emit(result('r5'));
    await settle();
    expect(read).toHaveBeenCalledTimes(5);
    expect(session.header.effort).toBe('high');
  });
  it('keeps a mid-turn /effort pick until the command has run', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const read = vi.fn<() => Promise<string | null | undefined>>().mockResolvedValue('low');
    fake.getEffort = read;
    fake.emit(init(session.sessionId));
    fake.emit(assistantText('a1', 'working'));
    await settle();
    await session.setEffort('high');
    const command = fake.sent.at(-1)!.uuid!;
    // The running turn's result comes before Claude Code runs the queued command.
    fake.emit(result('r1'));
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(session.header.effort).toBe('high');
    fake.emit(lifecycle(command, 'started'));
    fake.emit(lifecycle(command, 'completed'));
    // Capped by the organization: what took effect wins once the command ran.
    read.mockResolvedValue('medium');
    fake.emit(result('r2', { num_turns: 0, user_message_uuids: [command] }));
    await settle();
    expect(session.header.effort).toBe('medium');
  });
  it('keeps an idle /effort pick through the per-turn init before the command runs', async () => {
    const { adapter, events, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const read = vi.fn<() => Promise<string | null | undefined>>().mockResolvedValue('low');
    fake.getEffort = read;
    fake.emit(init(session.sessionId));
    fake.emit(result('r1'));
    await settle();
    expect(session.status).toBe('idle');
    await session.setEffort('high');
    const command = fake.sent.at(-1)!.uuid!;
    const from = events.length;
    fake.emit(init(session.sessionId));
    await settle();
    const shown = events
      .slice(from)
      .filter((e) => e.event === 'chat.status')
      .map((e) => (e.data as { header: { effort?: string } }).header.effort);
    expect(shown.every((e) => e === 'high')).toBe(true);
    expect(session.header.effort).toBe('high');
    read.mockResolvedValue('high');
    fake.emit(result('r2', { num_turns: 0, user_message_uuids: [command] }));
    await settle();
    expect(session.header.effort).toBe('high');
    // Confirmed: later reads count again.
    read.mockResolvedValue('low');
    fake.emit(result('r3'));
    await settle();
    expect(session.header.effort).toBe('low');
  });
  describe('two picks in a row', () => {
    /** Picks `medium` then `high`; Claude Code answers the level last applied. */
    const twoPicks = async (busy: boolean) => {
      const { adapter, opts } = setup();
      const session = LiveSession.create('/p', { text: 'go' }, opts);
      const fake = adapter.lastSession();
      let applied = 'low';
      fake.getEffort = async () => applied;
      fake.emit(init(session.sessionId));
      if (!busy) fake.emit(result('r0'));
      else fake.emit(assistantText('a1', 'working'));
      await settle();
      await session.setEffort('medium');
      const first = fake.sent.at(-1)!.uuid!;
      await session.setEffort('high');
      const second = fake.sent.at(-1)!.uuid!;
      const ran = async (level: string, ...frames: SDKMessage[]) => {
        applied = level;
        for (const f of frames) fake.emit(f);
        await settle();
      };
      return { session, first, second, ran };
    };
    for (const busy of [false, true]) {
      const when = busy ? 'mid-turn' : 'idle';
      it(`keeps the second pick through the first one's turn, with lifecycle frames (${when})`, async () => {
        const { session, first, second, ran } = await twoPicks(busy);
        if (busy) await ran('low', result('r1'));
        expect(session.header.effort).toBe('high');
        await ran(
          'medium',
          lifecycle(first, 'started'),
          lifecycle(first, 'completed'),
          result('e1', { num_turns: 0, user_message_uuids: [first] }),
        );
        expect(session.header.effort).toBe('high');
        await ran(
          'high',
          lifecycle(second, 'started'),
          lifecycle(second, 'completed'),
          result('e2', { num_turns: 0, user_message_uuids: [second] }),
        );
        expect(session.header.effort).toBe('high');
        // The wait is over: a later level shows.
        await ran('low', result('r9'));
        expect(session.header.effort).toBe('low');
      });
      it(`keeps the second pick through the first one's turn, counting results (${when})`, async () => {
        const { session, ran } = await twoPicks(busy);
        if (busy) await ran('low', result('r1'));
        expect(session.header.effort).toBe('high');
        await ran('medium', result('e1', { num_turns: 0 }));
        expect(session.header.effort).toBe('high');
        // Capped for the model: what took effect shows once both have run.
        await ran('xhigh', result('e2', { num_turns: 0 }));
        expect(session.header.effort).toBe('xhigh');
        await ran('low', result('r9'));
        expect(session.header.effort).toBe('low');
      });
    }
  });
  it('counts the messages queued ahead of a pick on a CLI without lifecycle frames', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    let applied = 'low';
    fake.getEffort = async () => applied;
    fake.emit(init(session.sessionId));
    fake.emit(assistantText('a1', 'working'));
    await settle();
    expect(session.send({ text: 'and this' })).toEqual({ queued: true });
    await session.setEffort('max');
    for (const id of ['r1', 'r2']) {
      fake.emit(result(id));
      await settle();
      expect(session.header.effort).toBe('max');
    }
    applied = 'high';
    fake.emit(result('e1', { num_turns: 0 }));
    await settle();
    expect(session.header.effort).toBe('high');
  });
  it('ends an over-counted wait by the turns of messages sent after the pick', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    let applied = 'low';
    fake.getEffort = async () => applied;
    fake.emit(init(session.sessionId));
    fake.emit(assistantText('a1', 'working'));
    await settle();
    // Three follow-ups that Claude reads during the turn: no result of their own.
    for (const text of ['one', 'two', 'three']) session.send({ text });
    await session.setEffort('max');
    fake.emit(result('r1'));
    applied = 'high';
    fake.emit(result('e1', { num_turns: 0 }));
    await settle();
    expect(session.header.effort).toBe('max');
    // Each later message runs after the command: the wait cannot outlast them.
    for (const [text, id] of [
      ['next', 'r2'],
      ['after', 'r3'],
    ]) {
      session.send({ text: text! });
      fake.emit(result(id!));
      await settle();
    }
    expect(session.header.effort).toBe('high');
  });
  it('takes a cancelled pick back from the header and from what a restart would use', async () => {
    const { adapter, opts } = setup({ effort: 'medium' });
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    fake.getEffort = async () => 'medium';
    fake.emit(init(session.sessionId));
    fake.emit(assistantText('a1', 'working'));
    await settle();
    await session.setEffort('high');
    const command = fake.sent.at(-1)!.uuid!;
    fake.emit(lifecycle(command, 'queued'));
    expect(session.choices.effort).toBe('high');
    // Stop: Claude Code cancels the queued command, which never runs.
    fake.emit(lifecycle(command, 'cancelled'));
    fake.emit(result('r1'));
    await settle();
    expect(session.header.effort).toBe('medium');
    expect(session.choices.effort).toBe('medium');
  });
  it('does not let a stale read replace a newer runtime report or explicit choice', async () => {
    const { adapter, opts } = setup();
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    let finish!: (value: string) => void;
    fake.getEffort = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    fake.emit(init(session.sessionId));
    await settle();
    await session.setEffort('high');
    finish('low');
    await settle();
    expect(session.header.effort).toBe('high');
  });
  it('keeps the session usable when the runtime cannot report effort, and asks only once', async () => {
    const errors: string[] = [];
    const { adapter, opts } = setup({ onError: (_e, ctx) => errors.push(ctx) });
    const session = LiveSession.create('/p', { text: 'go' }, opts);
    const fake = adapter.lastSession();
    const read = vi.fn(async () => {
      throw new Error('Unsupported control request subtype: get_settings');
    });
    fake.getEffort = read;
    fake.emit(init(session.sessionId));
    await settle();
    expect(session.header.effort).toBeUndefined();
    expect(session.status).not.toBe('failed');
    fake.emit(result('r1'));
    fake.emit(result('r2'));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(errors.filter((e) => e.startsWith('read effort'))).toHaveLength(1);
  });
});

describe('LiveSession MCP', () => {
  it('onMcpChange is called for each system/init, a throw is reported', async () => {
    const changed: string[] = [];
    const errors: string[] = [];
    let boom = false;
    const { adapter, opts } = setup({
      onMcpChange: (id) => {
        changed.push(id);
        if (boom) throw new Error('nope');
      },
      onError: (_e, context) => errors.push(context),
    });
    LiveSession.create('/proj', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.emit(init('s'));
    fake.emit(result('r1'));
    fake.emit(init('s'));
    await settle();
    expect(changed).toEqual(['s', 's']);
    boom = true;
    fake.emit(init('s'));
    await settle();
    expect(changed).toHaveLength(3);
    expect(errors).toEqual(['onMcpChange (session s)']);
  });

  it('mcpControls refuses without a process and for a session without mcp', () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/proj', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    expect(s.mcpControls()).toBe(fake.mcp);
    delete (fake as { mcp?: unknown }).mcp;
    expect(() => s.mcpControls()).toThrowError(
      expect.objectContaining({ code: 'MCP_UNSUPPORTED' }) as Error,
    );
    s.end();
    expect(() => s.mcpControls()).toThrowError(
      expect.objectContaining({ code: 'NOT_LIVE' }) as Error,
    );
  });
});

describe('LiveSession: ! commands', () => {
  const SIZE = { cols: 80, rows: 24 };
  const shellSetup = (over: Partial<LiveSessionOptions> = {}) => {
    const pty = fakePtyFactory();
    const ctx = setup({
      shell: { pty: pty.factory, line: (c) => ({ file: 'sh', args: ['-c', c] }) },
      ...over,
    });
    return { ...ctx, pty };
  };
  /** A chat whose first turn has ended. */
  const idleChat = async (ctx: ReturnType<typeof shellSetup>) => {
    const s = LiveSession.create('/p', { text: 'hi' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    fake.emit(init(s.sessionId));
    fake.emit(result('r1'));
    await settle();
    expect(s.status).toBe('idle');
    return { s, fake };
  };
  const appended = (fake: ReturnType<FakeAdapter['lastSession']>) =>
    fake.sent.filter((m) => m.shouldQuery === false);
  /** What Claude Code sends back for each `shouldQuery: false` message (spike: ECHOES). */
  const echo = (sessionId: string, uuid: string): SDKMessage[] => [
    lifecycle(uuid, 'queued'),
    lifecycle(uuid, 'started'),
    init(sessionId, { uuid: `init-${uuid}`, user_message_uuids: [uuid] }),
    result(`echo-${uuid}`, {
      num_turns: 0,
      duration_api_ms: 0,
      stop_reason: null,
      total_cost_usd: 9,
      user_message_uuids: [uuid],
    }),
    lifecycle(uuid, 'completed'),
  ];
  const runEvents = (events: EventMsg[]) =>
    events.filter((e) => e.event === 'shell.run').map((e) => e.data as ShellRun);

  it("a command's end appends its entries as shouldQuery false messages, and no turn", async () => {
    const turnEnds: string[] = [];
    const turnResults: string[] = [];
    const ctx = shellSetup({
      onTurnEnded: (id) => turnEnds.push(id),
      onTurnResult: (id) => turnResults.push(id),
    });
    const { s, fake } = await idleChat(ctx);
    const cost = s.header.costUsd;
    const before = ctx.events.length;
    const sentBefore = fake.sent.length;
    s.startCommand('ls', SIZE);
    ctx.pty.last().emit('a.txt\r\n');
    ctx.pty.last().exit(0);

    const entries = fake.sent.slice(sentBefore);
    expect(entries.map((m) => m.message.content)).toEqual(
      bashEntry('ls', 'a.txt').map((text) => [{ type: 'text', text }]),
    );
    for (const m of entries) {
      expect(m).toMatchObject({ type: 'user', parent_tool_use_id: null, shouldQuery: false });
      expect(m).not.toHaveProperty('priority');
    }
    for (const m of entries) for (const frame of echo(s.sessionId, m.uuid!)) fake.emit(frame);
    await settle();
    ctx.timers.advance(100);

    const after = ctx.events.slice(before);
    expect(s.status).toBe('idle');
    expect(statuses(after)).not.toContain('working');
    expect(after.some((e) => e.event === 'chatFinished')).toBe(false);
    expect(turnEnds).toEqual([s.sessionId]); // the first turn only
    expect(turnResults).toEqual([s.sessionId]);
    expect(itemsOf(after).some((i) => i.kind === 'result')).toBe(false);
    expect(s.header.costUsd).toBe(cost);
    expect(s.queued()).toEqual([]);
  });

  it('the appended entry renders as ! command and an output line', async () => {
    const ctx = shellSetup();
    const { s, fake } = await idleChat(ctx);
    const run = s.startCommand('ls', SIZE);
    ctx.pty.last().emit('a.txt\r\nb.txt\r\n');
    ctx.pty.last().exit(0);
    ctx.timers.advance(100);
    const [input, output] = appended(fake);
    expect(latest(ctx.events, input!.uuid!)).toMatchObject({ kind: 'user', text: '! ls' });
    expect(latest(ctx.events, output!.uuid!)).toEqual({
      kind: 'system',
      id: output!.uuid,
      level: 'info',
      text: 'a.txt\nb.txt',
    });
    expect(s.command()?.run).toMatchObject({
      runId: run.runId,
      state: 'ended',
      exitCode: 0,
      endReason: 'exit',
      entryId: input!.uuid,
      outputId: output!.uuid,
    });
    expect(runEvents(ctx.events).at(-1)).toMatchObject({
      entryId: input!.uuid,
      outputId: output!.uuid,
    });
    // History reads the same messages back the same way.
    const history = new Normalizer();
    const again = [input!, output!].flatMap((m) => history.push(m).items);
    expect(again.map((i) => [i.id, i.kind])).toEqual([
      [input!.uuid, 'user'],
      [output!.uuid, 'system'],
    ]);
  });

  it("runs in the chat's folder with the chat's environment, and shows its view", async () => {
    const ctx = shellSetup();
    const { s } = await idleChat(ctx);
    const run = s.startCommand('make', { cols: 90, rows: 30 });
    const { spawned } = ctx.pty.last();
    expect(spawned).toMatchObject({ file: 'sh', args: ['-c', 'make'] });
    expect(spawned.o).toMatchObject({ cwd: '/p', cols: 90, rows: 30 });
    expect(spawned.o.env.FOO).toBe('bar');
    expect(run).toMatchObject({ sessionId: s.sessionId, command: 'make', state: 'running' });
    ctx.pty.last().emit('building');
    ctx.timers.advance(100);
    expect(s.command()).toEqual({
      run: s.commandRun(run.runId)!.info,
      output: 'building',
      offset: 0,
    });
    expect(s.commandRun('other')).toBeUndefined();
  });

  it('a command during a turn leaves the turn alone', async () => {
    const turnEnds: string[] = [];
    const ctx = shellSetup({ onTurnEnded: (id) => turnEnds.push(id) });
    const s = LiveSession.create('/p', { text: 'hi' }, ctx.opts);
    const fake = ctx.adapter.lastSession();
    const prompt = fake.sent[0]!.uuid!;
    expect(s.status).toBe('working');
    s.startCommand('ls', SIZE);
    ctx.pty.last().exit(0);
    const entries = appended(fake).map((m) => m.uuid!);
    expect(entries).toHaveLength(2);
    expect(s.status).toBe('working');
    expect(s.queued()).toEqual([]);
    for (const id of entries) fake.emit(lifecycle(id, 'queued'));
    await settle();
    expect(s.status).toBe('working');
    expect(s.queued()).toEqual([]);
    // Claude Code folds them into the running turn, whose one result lists them.
    for (const id of entries) fake.emit(lifecycle(id, 'started'));
    fake.emit(result('r1', { num_turns: 2, user_message_uuids: [prompt, ...entries] }));
    await settle();
    expect(s.status).toBe('idle');
    expect(turnEnds).toEqual([s.sessionId]);
    expect(ctx.events.filter((e) => e.event === 'chatFinished')).toHaveLength(1);
  });

  it('a running command counts as a running task and agent', async () => {
    const counts: number[] = [];
    const ctx = shellSetup({ onRunningTasks: (_id, n) => counts.push(n) });
    const { s } = await idleChat(ctx);
    expect(s.runningCommand).toBe(false);
    s.startCommand('sleep 9', SIZE);
    expect(s.runningCommand).toBe(true);
    expect(s.runningTasks).toBe(1);
    expect(s.runningAgents).toBe(1);
    expect(counts).toEqual([1]);
    ctx.pty.last().exit(0);
    expect(s.runningCommand).toBe(false);
    expect(s.runningTasks).toBe(0);
    expect(s.runningAgents).toBe(0);
    expect(counts).toEqual([1, 0]);
  });

  it('a running command adds to the background task count', async () => {
    const counts: number[] = [];
    const ctx = shellSetup({ onRunningTasks: (_id, n) => counts.push(n) });
    const { s, fake } = await idleChat(ctx);
    s.startCommand('sleep 9', SIZE);
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    ctx.timers.advance(33);
    expect(s.runningTasks).toBe(2);
    expect(s.runningAgents).toBe(1); // a background shell does not count
    ctx.pty.last().exit(0);
    expect(counts).toEqual([1, 2, 1]);
  });

  it('background agents leave out background shells and a running command', async () => {
    const ctx = shellSetup();
    const { s, fake } = await idleChat(ctx);
    s.startCommand('npm run dev', SIZE);
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    ctx.timers.advance(33);
    expect(s.runningTasks).toBe(2);
    expect(s.backgroundAgents).toBe(0);
    fake.emit(started('a1', { task_type: 'local_agent' }));
    await settle();
    ctx.timers.advance(33);
    expect(s.runningTasks).toBe(3);
    expect(s.backgroundAgents).toBe(1);
    ctx.pty.last().exit(0);
  });

  it('one command at a time', async () => {
    const ctx = shellSetup();
    const { s } = await idleChat(ctx);
    s.startCommand('sleep 9', SIZE);
    expect(() => s.startCommand('ls', SIZE)).toThrowError(
      expect.objectContaining({
        code: 'SHELL_BUSY',
        message: 'A command is already running in this chat',
      }) as Error,
    );
    ctx.pty.last().exit(0);
    expect(s.startCommand('ls', SIZE).command).toBe('ls');
  });

  it('Codex chats and services without a PTY refuse', () => {
    const refused = expect.objectContaining({
      code: 'SHELL_UNSUPPORTED',
      message: '! commands are for Claude chats',
    }) as Error;
    const id = '11111111-2222-3333-4444-555555555555';
    const plain = setup();
    const s = LiveSession.resume(id, '/p', plain.opts);
    expect(() => s.startCommand('ls', SIZE)).toThrowError(refused);
    const ctx = shellSetup();
    const codex = LiveSession.resume(`codex-${id}`, '/p', ctx.opts);
    expect(() => codex.startCommand('ls', SIZE)).toThrowError(refused);
    const gone = LiveSession.restore(id, '/p', 'paused', ctx.opts);
    expect(() => gone.startCommand('ls', SIZE)).toThrowError(
      expect.objectContaining({ code: 'NOT_LIVE' }) as Error,
    );
  });

  it('end stops the command and appends nothing', async () => {
    const ctx = shellSetup();
    const { s, fake } = await idleChat(ctx);
    s.startCommand('sleep 9', SIZE);
    s.end();
    expect(ctx.pty.last().kills).toHaveLength(1);
    expect(runEvents(ctx.events).at(-1)).toMatchObject({ state: 'ended', endReason: 'session' });
    expect(appended(fake)).toEqual([]);
    expect(s.runningCommand).toBe(false);
  });

  it('a crashed session stops its command', async () => {
    const ctx = shellSetup();
    const { s, fake } = await idleChat(ctx);
    s.startCommand('sleep 9', SIZE);
    fake.end(new Error('boom'));
    await settle();
    expect(s.status).toBe('failed');
    expect(ctx.pty.last().kills).toHaveLength(1);
    expect(runEvents(ctx.events).at(-1)).toMatchObject({ state: 'ended', endReason: 'session' });
    expect(appended(fake)).toEqual([]);
  });
});

// ── signing in to Claude ─────────────────────────────────────────────────────

describe('LiveSession login failure', () => {
  const notSignedIn = (uuid: string, text = 'Not logged in · Please run /login') =>
    sdk({
      type: 'assistant',
      uuid,
      session_id: 's',
      parent_tool_use_id: null,
      error: 'authentication_failed',
      message: { id: `msg_${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
    });
  const failedResult = (uuid: string, text = 'Not logged in · Please run /login') =>
    result(uuid, { subtype: 'success', is_error: true, result: text });
  const systemErrors = (events: EventMsg[]) =>
    itemsOf(events).filter((i) => i.kind === 'system' && i.level === 'error');

  it('a login failure shows the sign-in line, not the raw error', async () => {
    const { adapter, events, opts, timers } = setup();
    const s = LiveSession.create('/p', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.emit(init('s'));
    await settle();
    fake.emit(notSignedIn('a1'));
    await settle();
    fake.emit(failedResult('r1'));
    await settle();

    timers.advance(100);
    const errors = systemErrors(events);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      text: "Claude Code isn't signed in on Wobble, or its sign-in expired.",
      signIn: true,
    });
    expect(JSON.stringify(itemsOf(events))).not.toContain('Please run /login');
    expect(s.failedOnLogin).toBe(true);
  });

  it('a bad API key shows Claude Code’s own error, not the sign-in line', async () => {
    const calls: string[] = [];
    const { adapter, events, opts, timers } = setup({
      onLogin: (id, ok) => calls.push(`${id} ${ok}`),
    });
    const s = LiveSession.create('/p', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.account = { apiKeySource: 'ANTHROPIC_API_KEY' };
    fake.emit(init('s'));
    await settle();
    expect(s.header.auth?.kind).toBe('apiKey');
    fake.emit(notSignedIn('a1', 'Invalid API key · Fix external API key'));
    await settle();
    fake.emit(failedResult('r1', 'Invalid API key · Fix external API key'));
    await settle();
    timers.advance(100);
    expect(JSON.stringify(itemsOf(events))).toContain('Invalid API key');
    expect(itemsOf(events).some((i) => i.kind === 'system' && i.signIn)).toBe(false);
    expect(s.failedOnLogin).toBe(false);
    expect(calls).toEqual([]);
  });

  it('a cloud provider’s authentication failure shows its own error too', async () => {
    const { adapter, events, opts, timers } = setup();
    const s = LiveSession.create('/p', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.account = { apiProvider: 'bedrock' };
    fake.emit(init('s'));
    await settle();
    fake.emit(notSignedIn('a1', 'Bedrock credentials expired'));
    await settle();
    fake.emit(failedResult('r1', 'Bedrock credentials expired'));
    await settle();
    timers.advance(100);
    expect(JSON.stringify(itemsOf(events))).toContain('Bedrock credentials expired');
    expect(itemsOf(events).some((i) => i.kind === 'system' && i.signIn)).toBe(false);
    expect(s.failedOnLogin).toBe(false);
  });

  it('a dead login is recognised the same way', async () => {
    const { adapter, events, opts, timers } = setup();
    const s = LiveSession.create('/p', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.emit(init('s'));
    await settle();
    fake.emit(
      notSignedIn('a1', 'Failed to authenticate: OAuth session expired and could not be refreshed'),
    );
    await settle();
    fake.emit(failedResult('r1', 'Failed to authenticate: OAuth session expired'));
    await settle();
    timers.advance(100);
    expect(systemErrors(events)).toHaveLength(1);
    expect(JSON.stringify(itemsOf(events))).not.toContain('Failed to authenticate');
    expect(s.failedOnLogin).toBe(true);
  });

  it('failedOnLogin clears on the next working turn', async () => {
    const { adapter, opts } = setup();
    const s = LiveSession.create('/p', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.emit(init('s'));
    await settle();
    expect(s.failedOnLogin).toBe(false);
    fake.emit(notSignedIn('a1'));
    await settle();
    fake.emit(failedResult('r1'));
    await settle();
    expect(s.failedOnLogin).toBe(true);
    fake.emit(assistantText('a2', 'hello'));
    await settle();
    fake.emit(result('r2'));
    await settle();
    expect(s.failedOnLogin).toBe(false);
  });

  it('onLogin reports false then true, once each', async () => {
    const calls: string[] = [];
    const { adapter, opts } = setup({ onLogin: (id, ok) => calls.push(`${id} ${ok}`) });
    LiveSession.create('/p', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.emit(init('s'));
    await settle();
    fake.emit(assistantText('a0', 'fine'));
    await settle();
    fake.emit(result('r0'));
    await settle();
    expect(calls).toEqual([]);
    fake.emit(notSignedIn('a1'));
    await settle();
    fake.emit(failedResult('r1'));
    await settle();
    expect(calls).toEqual(['s false']);
    fake.emit(assistantText('a2', 'hello'));
    await settle();
    fake.emit(result('r2'));
    await settle();
    fake.emit(assistantText('a3', 'again'));
    await settle();
    fake.emit(result('r3'));
    await settle();
    expect(calls).toEqual(['s false', 's true']);
  });

  it('other errors are unchanged', async () => {
    const calls: string[] = [];
    const { adapter, events, opts, timers } = setup({
      onLogin: (id, ok) => calls.push(`${id} ${ok}`),
    });
    const s = LiveSession.create('/p', { text: 'hi' }, { ...opts, sessionId: 's' });
    const fake = adapter.lastSession();
    fake.emit(init('s'));
    await settle();
    fake.emit(
      sdk({
        type: 'assistant',
        uuid: 'a1',
        session_id: 's',
        parent_tool_use_id: null,
        error: 'rate_limit',
        message: {
          id: 'msg_a1',
          role: 'assistant',
          content: [{ type: 'text', text: "You've hit your limit" }],
        },
      }),
    );
    await settle();
    fake.emit(result('r1', { subtype: 'success', is_error: true }));
    await settle();
    expect(s.failedOnLogin).toBe(false);
    expect(calls).toEqual([]);
    timers.advance(100);
    expect(JSON.stringify(itemsOf(events))).toContain("You've hit your limit");
    expect(itemsOf(events).some((i) => i.kind === 'system' && i.signIn)).toBe(false);
  });
});

describe("a timer's run that may not run", () => {
  const boot = (mayRun: boolean) => {
    const asked: string[] = [];
    const ended: string[] = [];
    const t = setup({
      loops: {
        changed: () => {},
        started: () => {},
        crashed: () => {},
        pending: () => false,
        has: () => false,
        guards: () => true,
        mayRun: (_id, prompt) => {
          asked.push(prompt);
          return mayRun;
        },
      },
      onTurnResult: () => ended.push('result'),
      onTurnEnded: () => ended.push('turn'),
    });
    const s = LiveSession.resume('s1', '/w', t.opts);
    return { ...t, s, fake: t.adapter.lastSession(), asked, ended };
  };
  const wakes = (uuid: string) =>
    sdk({
      type: 'command_lifecycle',
      uuid: `l-${uuid}`,
      session_id: 's1',
      command_uuid: uuid,
      state: 'started',
      wakeup_source: 'schedule_wakeup',
    });
  const blocked = sdk({
    type: 'system',
    subtype: 'informational',
    uuid: 'i1',
    session_id: 's1',
    level: 'warning',
    content: 'Operation blocked by hook',
    prompt_submit_outcome: { kind: 'blocked_by_hook' },
  });

  it('leaves no trace in the chat', async () => {
    const { s, fake, events, asked, ended, timers } = boot(false);
    await settle();
    const before = events.length;
    const active = s.lastActivity;
    timers.advance(60_000);
    fake.emit(wakes('w1'));
    expect(await fake.options.mayRun!('check')).toBe(false);
    expect(asked).toEqual(['check']);
    fake.emit(init('s1'));
    fake.emit(blocked);
    fake.emit(result('r1', { num_turns: 0 }));
    fake.emit(lifecycle('w1', 'completed'));
    await settle();
    timers.advance(1000);
    expect(events.slice(before)).toEqual([]);
    expect(ended).toEqual([]);
    expect(s.status).toBe('idle');
    expect(s.lastActivity).toBe(active);
    // The next turn is a turn again.
    s.send({ text: 'hello' });
    fake.emit(init('s1'));
    fake.emit(assistantText('a1', 'hi'));
    fake.emit(result('r2', { num_turns: 1 }));
    await settle();
    expect(ended).toEqual(['result', 'turn']);
  });

  it("goes on with a message of the user's that waited for it", async () => {
    const { s, fake, ended } = boot(false);
    fake.emit(wakes('w1'));
    const may = fake.options.mayRun!('check');
    s.send({ text: 'hello' });
    expect(await may).toBe(false);
    fake.emit(init('s1'));
    fake.emit(blocked);
    fake.emit(result('r1', { num_turns: 0 }));
    await settle();
    expect(s.status).toBe('working');
    expect(ended).toEqual([]);
  });

  it("is asked only about the process's timers", async () => {
    const { fake, asked } = boot(false);
    fake.emit(lifecycle('m1', 'started'));
    expect(await fake.options.mayRun!('check')).toBe(true);
    expect(await fake.options.mayRun!('check', 'sdk')).toBe(true);
    expect(asked).toEqual([]);
    // Claude Code can name the source itself.
    expect(await fake.options.mayRun!('check', 'schedule_wakeup')).toBe(false);
    // A timer's run, then a message: the message isn't taken for the timer's.
    fake.emit(wakes('w1'));
    await settle();
    fake.emit(lifecycle('m2', 'started'));
    expect(await fake.options.mayRun!('check')).toBe(true);
  });

  it('runs as ever when it may', async () => {
    const { s, fake, ended } = boot(true);
    fake.emit(wakes('w1'));
    expect(await fake.options.mayRun!('check')).toBe(true);
    fake.emit(init('s1'));
    fake.emit(assistantText('a1', 'checked'));
    await settle();
    expect(s.status).toBe('working');
    fake.emit(result('r1', { num_turns: 1 }));
    await settle();
    expect(ended).toEqual(['result', 'turn']);
  });

  it('asks nothing in a chat that never had one', () => {
    const t = setup({
      loops: {
        changed: () => {},
        started: () => {},
        crashed: () => {},
        pending: () => false,
        has: () => false,
        guards: () => false,
        mayRun: () => false,
      },
    });
    LiveSession.resume('s1', '/w', t.opts);
    expect(t.adapter.lastSession().options.mayRun).toBeUndefined();
  });
});
