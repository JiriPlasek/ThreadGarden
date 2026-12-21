import { WAKE_GRACE_MS } from '../../src/chat/schedule.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  settingsDefaults,
  type ChatItem,
  type EventMsg,
  type Settings,
} from '@threadgarden/protocol';
import { MAX_SEQ_EPOCH, nextSeqEpoch, seqBaseForEpoch } from '../../src/chat/event-log.js';
import {
  RESTART_QUIET_MS,
  RESUME_VERIFIED_MS,
  ROOT_BYPASS_NOTE,
  SessionHost,
  type SessionHostDeps,
} from '../../src/chat/session-host.js';
import type { SessionStore } from '../../src/sdk/adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { fakePtyFactory } from '../../src/testing/fake-pty.js';
import {
  init,
  ManualTimers,
  MemoryRegistry,
  notification,
  result,
  settle,
  started,
  statuses,
  sys,
} from './live-helpers.js';

/** `OTHERS_PICK_UP` as a test sets it (the real one is a constant `false`). */
const login = vi.hoisted(() => ({ othersPickUp: false }));
vi.mock('../../src/claude-login/login.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get OTHERS_PICK_UP() {
    return login.othersPickUp;
  },
}));

class ThrowingRegistry extends MemoryRegistry {
  override markEnded(sessionId: string): void {
    super.markEnded(sessionId);
    throw new Error('db is locked');
  }
}

/** Collects unhandled promise rejections while `fn` runs (plus a few turns after). */
const watchUnhandled = async (fn: () => Promise<void>): Promise<unknown[]> => {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown) => seen.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    await fn();
    await settle();
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  return seen;
};

const MIN = 60_000;

const setup = (over: Partial<SessionHostDeps> = {}) => {
  const adapter = new FakeAdapter();
  const registry = new MemoryRegistry();
  const timers = new ManualTimers();
  const events: EventMsg[] = [];
  const pinned = new Set<string>();
  const settings: Settings = { ...settingsDefaults };
  const host = new SessionHost({
    adapter,
    registry,
    claudePath: () => '/bin/claude',
    env: () => ({ PATH: '/usr/bin' }),
    emit: (e) => events.push(e),
    now: timers.now,
    timers,
    isPinned: (id) => pinned.has(id),
    getSettings: () => settings,
    ...over,
  });
  return { adapter, registry, timers, events, pinned, settings, host };
};

/** Creates a chat and lets its first turn finish, so it is idle from `timers.now()`. */
const idleChat = async (ctx: ReturnType<typeof setup>, cwd = '/proj') => {
  const s = ctx.host.create(cwd, { text: 'hi' });
  const fake = ctx.adapter.lastSession();
  fake.emit(result(`r-${s.sessionId}`));
  await settle();
  expect(s.status).toBe('idle');
  return { s, fake };
};

describe('SessionHost', () => {
  it('creates live chats and tracks them by session id', () => {
    const { host, adapter, registry } = setup();
    const s = host.create('/proj', { text: 'hello' }, { model: 'claude-opus-5-5' });
    expect(host.get(s.sessionId)).toBe(s);
    expect(host.liveCount()).toBe(1);
    expect(registry.live.get(s.sessionId)).toBe('/proj');
    expect(adapter.lastSession().options).toMatchObject({
      claudePath: '/bin/claude',
      env: { PATH: '/usr/bin' },
      model: 'claude-opus-5-5',
      sessionId: s.sessionId,
    });
    expect(host.get('unknown')).toBeUndefined();
  });

  it('reclaimIdle closes idle unpinned sessions after 15 min and sets paused', async () => {
    const ctx = setup();
    const { host, registry, timers, events } = ctx;
    const { s, fake } = await idleChat(ctx);
    const idleAt = timers.now();

    expect(host.reclaimIdle(idleAt + 15 * MIN - 1)).toBe(0);
    expect(s.live).toBe(true);

    expect(host.reclaimIdle(idleAt + 15 * MIN)).toBe(1);
    expect(fake.closed).toBe(true);
    expect(host.get(s.sessionId)?.status).toBe('paused');
    expect(host.liveCount()).toBe(0);
    expect(registry.live.has(s.sessionId)).toBe(false);
    expect(statuses(events, s.sessionId).at(-1)).toBe('paused');
  });

  it('keeps idle Codex chats live until the shared runtime is reachable', async () => {
    const available = vi.fn(() => false);
    const ctx = setup({ codexRuntimeAvailable: available });
    const { fake: claude } = await idleChat(ctx);
    const id = 'codex-cccccccc-cccc-cccc-cccc-cccccccccccc';
    ctx.host.create('/proj', { text: 'hi' }, { model: 'codex:default' }, id);
    const codex = ctx.adapter.lastSession();
    codex.emit(result('r1'));
    await settle();
    const now = ctx.timers.now() + 15 * MIN;
    expect(ctx.host.reclaimIdle(now)).toBe(1);
    expect(claude.closed).toBe(true);
    expect(codex.closed).toBe(false);
    available.mockReturnValue(true);
    expect(ctx.host.reclaimIdle(now + MIN)).toBe(1);
    expect(codex.closed).toBe(true);
  });

  it('remembers an idle reclaim only while a fresh history read is unchanged', async () => {
    const ctx = setup();
    const { s, fake } = await idleChat(ctx);
    // The runtime's own view at reclaim and the fresh read are separate objects, as in
    // production: the comparison must be by value, not one shared reference.
    fake.historyInfo = () => ({ lastModified: 1000, fileSize: 100, lastTurnId: 'turn-1' });
    const info = { sessionId: s.sessionId, summary: 'Owned', lastModified: 1000, fileSize: 100 };
    ctx.adapter.sessions.set(s.sessionId, { info, messages: [] });
    ctx.adapter.newestTurns.set(s.sessionId, 'turn-1');
    /** Past the reuse window, so every check reads afresh. */
    const check = () => {
      ctx.timers.advance(RESUME_VERIFIED_MS);
      return ctx.host.canResumeAutomatically(s.sessionId);
    };
    expect(await check()).toBe(false);
    ctx.host.reclaimIdle(ctx.timers.now() + 15 * MIN);
    expect(fake.closed).toBe(true);
    expect(await check()).toBe(true);
    info.fileSize++;
    expect(await check()).toBe(false);
    info.fileSize--;
    info.lastModified++;
    expect(await check()).toBe(false);
    info.lastModified--;
    // A turn made elsewhere while the clock stepped back: same time and size, newer turn.
    ctx.adapter.newestTurns.set(s.sessionId, 'turn-2');
    expect(await check()).toBe(false);
    ctx.adapter.newestTurns.set(s.sessionId, 'turn-1');
    expect(await check()).toBe(true);
    ctx.host.end(s.sessionId);
    expect(await check()).toBe(false);
  });

  it('reuses a matched read for the send right after the resume check, not longer', async () => {
    const ctx = setup();
    const { s, fake } = await idleChat(ctx);
    fake.historyInfo = () => ({ lastModified: 1000, fileSize: 100 });
    const info = { sessionId: s.sessionId, summary: 'Owned', lastModified: 1000, fileSize: 100 };
    ctx.adapter.sessions.set(s.sessionId, { info, messages: [] });
    ctx.host.reclaimIdle(ctx.timers.now() + 15 * MIN);
    const read = vi.spyOn(ctx.adapter, 'historyRevision');
    expect(await ctx.host.canResumeAutomatically(s.sessionId)).toBe(true);
    ctx.timers.advance(RESUME_VERIFIED_MS - 1);
    expect(await ctx.host.canResumeAutomatically(s.sessionId)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    info.fileSize++;
    ctx.timers.advance(1);
    expect(await ctx.host.canResumeAutomatically(s.sessionId)).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
    // A mismatch is never reused.
    info.fileSize--;
    expect(await ctx.host.canResumeAutomatically(s.sessionId)).toBe(true);
    // Nor is a match once the chat ran again: its next reclaim is a new checkpoint.
    ctx.host.ensureLive(s.sessionId, '/proj');
    expect(await ctx.host.canResumeAutomatically(s.sessionId)).toBe(false);
  });

  it('rejects a failed history read for the caller to report, and asks without an adapter read', async () => {
    const errors: string[] = [];
    const ctx = setup({ onError: (_err, context) => errors.push(context) });
    const { s, fake } = await idleChat(ctx);
    fake.historyInfo = () => ({ lastModified: 1000, fileSize: 100 });
    ctx.adapter.sessions.set(s.sessionId, {
      info: { sessionId: s.sessionId, summary: 'Owned', lastModified: 1000, fileSize: 100 },
      messages: [],
    });
    ctx.host.reclaimIdle(ctx.timers.now() + 15 * MIN);
    const read = vi
      .spyOn(ctx.adapter, 'historyRevision')
      .mockRejectedValueOnce(new Error('Codex history is unavailable'));
    await expect(ctx.host.canResumeAutomatically(s.sessionId)).rejects.toThrow(
      'Codex history is unavailable',
    );
    // Reporting is the resume check's: only when the answer mattered.
    expect(errors).toEqual([]);
    read.mockRestore();
    Object.assign(ctx.adapter, { historyRevision: undefined });
    expect(await ctx.host.canResumeAutomatically(s.sessionId)).toBe(false);
  });

  it('keeps no idle checkpoint after a pause that is not an idle reclaim (a restart)', async () => {
    const ctx = setup();
    const { s, fake } = await idleChat(ctx);
    fake.historyInfo = () => ({ lastModified: 1000, fileSize: 100 });
    ctx.adapter.sessions.set(s.sessionId, {
      info: { sessionId: s.sessionId, summary: 'Owned', lastModified: 1000, fileSize: 100 },
      messages: [],
    });
    s.pause();
    expect(s.status).toBe('paused');
    expect(s.idleResumeInfo).toBeUndefined();
    expect(await ctx.host.canResumeAutomatically(s.sessionId)).toBe(false);
  });

  it('runs reclaim every 60 s once started, using the minutes from settings', async () => {
    const ctx = setup();
    const { host, timers, settings } = ctx;
    settings.idleReclaimMinutes = 2;
    host.start();
    const { s } = await idleChat(ctx);

    timers.advance(1 * MIN - 1);
    expect(s.live).toBe(true);
    timers.advance(1); // first tick: idle 1 min
    expect(s.live).toBe(true);
    timers.advance(1 * MIN); // second tick: idle 2 min
    expect(s.status).toBe('paused');

    host.dispose();
    expect(timers.pending).toBe(0);
  });

  it('never reclaims when idleReclaimMinutes is 0', async () => {
    const ctx = setup();
    ctx.settings.idleReclaimMinutes = 0;
    const { s } = await idleChat(ctx);
    expect(ctx.host.reclaimIdle(ctx.timers.now() + 24 * 60 * MIN)).toBe(0);
    expect(s.live).toBe(true);
  });

  it('list() reports every chat with status, liveness and what it waits for', async () => {
    const ctx = setup();
    const { host, adapter } = ctx;
    const { s: idle } = await idleChat(ctx, '/a');
    const waiting = host.create('/b', { text: 'do it' });
    void adapter.lastSession().requestPermission('Bash', { command: 'x' }, { requestId: 'w1' });
    await settle();
    const byId = new Map(host.list().map((c) => [c.sessionId, c]));
    expect(byId.get(idle.sessionId)).toEqual({
      sessionId: idle.sessionId,
      cwd: '/a',
      status: 'idle',
      live: true,
      lastActivity: ctx.timers.now(),
    });
    expect(byId.get(waiting.sessionId)).toMatchObject({
      cwd: '/b',
      status: 'needsYou',
      live: true,
    });
    expect(byId.get(waiting.sessionId)?.waitingFor).toBeTruthy();
    expect(host.list()).toHaveLength(2);
  });

  it('reclaimIdle never closes a chat whose background tasks are running (R29)', async () => {
    const ctx = setup();
    const { host, timers } = ctx;
    const { s, fake } = await idleChat(ctx);
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    timers.advance(33);
    expect(s.runningTasks).toBe(1);
    expect(s.status).toBe('idle');

    expect(host.reclaimIdle(timers.now() + 60 * MIN)).toBe(0);
    expect(s.live).toBe(true);
    expect(fake.closed).toBe(false);

    // Once the last task has ended, the idle chat is reclaimed as usual.
    fake.emit(notification('b1', 'completed'));
    await settle();
    timers.advance(33);
    expect(s.runningTasks).toBe(0);
    expect(host.reclaimIdle(timers.now() + 60 * MIN)).toBe(1);
    expect(fake.closed).toBe(true);
    expect(host.get(s.sessionId)?.status).toBe('paused');
  });

  it('reclaimIdle and restartWhenIdle spare a chat holding a /loop wake-up', async () => {
    const ctx = setup();
    const { host, timers } = ctx;
    const { s, fake } = await idleChat(ctx);
    const wake = (id: string, input: unknown, out: unknown) => {
      fake.emit({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id, name: 'ScheduleWakeup', input }],
        },
        parent_tool_use_id: null,
      } as never);
      fake.emit({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
        },
        parent_tool_use_id: null,
        tool_use_result: out,
      } as never);
    };
    wake(
      'w1',
      { delaySeconds: 3600, prompt: '/loop check' },
      { scheduledFor: timers.now() + 60 * MIN },
    );
    fake.emit(result('r-wake'));
    await settle();
    expect(s.status).toBe('idle');
    expect(s.scheduled).toBe(true);
    expect(host.list().find((c) => c.sessionId === s.sessionId)?.scheduled).toBe(true);

    expect(host.reclaimIdle(timers.now() + 30 * MIN)).toBe(0);
    expect(host.restartWhenIdle(s.sessionId)).toBe(false);
    expect(fake.closed).toBe(false);

    // The loop stops: the waiting restart runs when that turn ends.
    wake('w2', { stop: true }, { stopped: true, cancelledWakeups: 1 });
    await settle();
    expect(s.scheduled).toBe(false);
    expect(fake.closed).toBe(false);
    fake.emit(result('r-stop'));
    await settle();
    expect(fake.closed).toBe(true);
    expect(s.scheduled).toBe(false);
  });

  it('reclaimIdle closes a chat once its /loop wake-up is long past', async () => {
    const ctx = setup();
    const { host, timers } = ctx;
    const { s, fake } = await idleChat(ctx);
    fake.emit({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'w1', name: 'ScheduleWakeup', input: { delaySeconds: 60 } },
        ],
      },
      parent_tool_use_id: null,
    } as never);
    fake.emit(result('r-wake'));
    await settle();
    expect(s.scheduled).toBe(true);
    timers.advance(60_000 + WAKE_GRACE_MS);
    expect(s.scheduled).toBe(false);
    expect(host.reclaimIdle(timers.now() + 60 * MIN)).toBe(1);
    expect(fake.closed).toBe(true);
  });

  it('reclaimIdle never closes needsYou or pinned', async () => {
    const ctx = setup();
    const { host, pinned, timers, adapter } = ctx;
    const { s: pinnedChat } = await idleChat(ctx);
    pinned.add(pinnedChat.sessionId);

    const waiting = host.create('/proj', { text: 'do it' });
    const pending = adapter.lastSession().requestPermission(
      'Bash',
      { command: 'x' },
      {
        requestId: 'w1',
      },
    );
    await settle();
    expect(waiting.status).toBe('needsYou');

    const working = host.create('/proj', { text: 'busy' });

    expect(host.reclaimIdle(timers.now() + 60 * MIN)).toBe(0);
    expect(pinnedChat.live).toBe(true);
    expect(waiting.live).toBe(true);
    expect(working.live).toBe(true);

    waiting.respond('w1', { decision: 'allow' });
    await pending;
    host.stopAll();
  });

  it('send to paused session resumes with same sessionId', async () => {
    const ctx = setup();
    const { host, adapter, timers, registry } = ctx;
    const { s } = await idleChat(ctx, '/proj');
    host.reclaimIdle(timers.now() + 15 * MIN);
    const seqBefore = s.seq;

    const resumed = host.ensureLive(s.sessionId, '/proj');
    expect(resumed.sessionId).toBe(s.sessionId);
    expect(resumed.live).toBe(true);
    const fake = adapter.lastSession();
    expect(fake.options.resume).toBe(s.sessionId);
    expect(fake.options.cwd).toBe('/proj');
    expect(registry.live.get(s.sessionId)).toBe('/proj');

    expect(resumed.send({ text: 'and now?' })).toEqual({ queued: false });
    expect(fake.sent).toHaveLength(1);
    expect(host.get(s.sessionId)).toBe(resumed);
    expect(host.liveCount()).toBe(1);
    // Sequence numbers continue across the resume, so a connected client sees no gap.
    expect(resumed.seq).toBeGreaterThan(seqBefore);
    expect(resumed.since(seqBefore)).not.toBe('gap');

    // ensureLive on a live chat is a no-op.
    expect(host.ensureLive(s.sessionId, '/proj')).toBe(resumed);
    expect(adapter.started).toHaveLength(2);
  });

  it('asks for prompt suggestions only while the setting is on, read at every start', async () => {
    const ctx = setup();
    const { host, adapter, timers, settings } = ctx;
    const { s } = await idleChat(ctx, '/proj');
    expect(adapter.lastSession().options).not.toHaveProperty('promptSuggestions');

    settings.promptSuggestions = true;
    host.reclaimIdle(timers.now() + 15 * MIN);
    host.ensureLive(s.sessionId, '/proj');
    expect(adapter.lastSession().options.promptSuggestions).toBe(true);
    host.create('/other', { text: 'hi' });
    expect(adapter.lastSession().options.promptSuggestions).toBe(true);
    host.stopAll();
  });

  it("turns Claude Code's to-do tools on only while the setting is on, read at every start", async () => {
    const ctx = setup();
    const { host, adapter, timers, settings } = ctx;
    const { s } = await idleChat(ctx, '/proj');
    expect(adapter.lastSession().options.env).not.toHaveProperty('CLAUDE_CODE_ENABLE_TODO_TOOLS');

    settings.claudeTodoTools = true;
    host.reclaimIdle(timers.now() + 15 * MIN);
    host.ensureLive(s.sessionId, '/proj');
    expect(adapter.lastSession().options.env?.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
    host.stopAll();
  });

  it('ensureLive resumes a history chat the host has never seen', () => {
    const { host, adapter } = setup();
    const s = host.ensureLive('hist-1', '/old');
    expect(s.sessionId).toBe('hist-1');
    expect(adapter.lastSession().options.resume).toBe('hist-1');
    expect(host.liveCount()).toBe(1);
  });

  it('restores the remembered permission mode after an interrupted service, before any SDK init', () => {
    const ctx = setup({ getPermissionMode: () => 'auto' });
    ctx.registry.markLive('interrupted', '/proj');
    expect(ctx.host.recoverAfterRestart()).toBe(1);
    expect(ctx.host.get('interrupted')?.header.permissionMode).toBe('auto');
    ctx.settings.defaultPermissionMode = 'plan';
    ctx.host.ensureLive('interrupted', '/proj');
    expect(ctx.adapter.lastSession().options.permissionMode).toBe('auto');
  });

  it.each([
    ['the new-chat default', {}],
    ['an explicit choice', { permissionMode: 'bypassPermissions' as const }],
  ])(
    'as root, a new chat asking for Bypass by %s starts in Ask before acting, with a note why',
    (_, choices) => {
      const recorded: string[] = [];
      const ctx = setup({
        canBypass: () => false,
        onPermissionMode: (_id, mode) => recorded.push(mode),
      });
      ctx.settings.defaultPermissionMode = 'bypassPermissions';
      const s = ctx.host.create('/proj', { text: 'hi' }, choices);
      expect(ctx.adapter.lastSession().options.permissionMode).toBe('default');
      expect(s.header.permissionMode).toBe('default');
      expect(recorded).toEqual(['default']);
      expect(s.snapshot(10).items).toContainEqual(
        expect.objectContaining({ kind: 'system', level: 'warning', text: ROOT_BYPASS_NOTE }),
      );
      ctx.host.stopAll();
    },
  );

  it('as root, a chat with no remembered mode continues in Ask before acting, not a Bypass default', () => {
    const ctx = setup({ canBypass: () => false });
    ctx.settings.defaultPermissionMode = 'bypassPermissions';
    ctx.host.ensureLive('old', '/proj');
    expect(ctx.adapter.lastSession().options.permissionMode).toBe('default');
    ctx.host.stopAll();
  });

  it('as root, other modes start as asked and without a note', () => {
    const ctx = setup({ canBypass: () => false });
    ctx.settings.defaultPermissionMode = 'auto';
    const s = ctx.host.create('/proj', { text: 'hi' });
    expect(ctx.adapter.lastSession().options.permissionMode).toBe('auto');
    expect(s.snapshot(10).items.some((i) => i.kind === 'system')).toBe(false);
    ctx.host.stopAll();
  });

  it('records a chat mode only when it changes, not on every init and status frame', async () => {
    const recorded: string[] = [];
    const ctx = setup({ onPermissionMode: (_id, mode) => recorded.push(mode) });
    const s = ctx.host.create('/proj', { text: 'hi' }, { permissionMode: 'auto' });
    const fake = ctx.adapter.lastSession();
    fake.emit(init(s.sessionId, { permissionMode: 'auto' }));
    fake.emit(sys('status', { status: null, permissionMode: 'auto' }));
    fake.emit(sys('status', { status: 'compacting', permissionMode: 'auto' }));
    await settle();
    expect(recorded).toEqual(['auto']);
    fake.emit(sys('status', { status: null, permissionMode: 'plan' }));
    fake.emit(sys('status', { status: null, permissionMode: 'plan' }));
    await settle();
    await s.setPermissionMode('plan');
    expect(recorded).toEqual(['auto', 'plan']);
    ctx.host.stopAll();
  });

  it('end closes the session, reports history and forgets it', async () => {
    const ctx = setup();
    const { s, fake } = await idleChat(ctx);
    ctx.host.end(s.sessionId);
    expect(fake.closed).toBe(true);
    expect(statuses(ctx.events, s.sessionId).at(-1)).toBe('history');
    expect(ctx.host.get(s.sessionId)).toBeUndefined();
    expect(ctx.host.liveCount()).toBe(0);
    expect(() => ctx.host.end('unknown')).not.toThrow();
  });

  it('stopAll ends every live session and returns count', async () => {
    const ctx = setup();
    const { host, adapter, timers, registry } = ctx;
    const { s: paused } = await idleChat(ctx);
    host.reclaimIdle(timers.now() + 15 * MIN);
    const a = host.create('/a', { text: 'one' });
    const b = host.create('/b', { text: 'two' });

    expect(host.stopAll()).toBe(2);
    expect(host.liveCount()).toBe(0);
    for (const fake of adapter.started.slice(1)) {
      expect(fake.interrupted).toBe(1);
      expect(fake.closed).toBe(true);
    }
    expect(a.live).toBe(false);
    expect(b.live).toBe(false);
    expect(registry.listLive()).toEqual([]);
    expect(host.get(paused.sessionId)?.status).toBe('paused');
    expect(host.stopAll()).toBe(0);
  });

  it('a failing session leaves the others running and stops counting as live', async () => {
    const { host, adapter } = setup();
    const a = host.create('/a', { text: 'one' });
    const fakeA = adapter.lastSession();
    const b = host.create('/b', { text: 'two' });
    fakeA.end(new Error('boom'));
    await a.whenEnded();
    expect(host.get(a.sessionId)?.status).toBe('failed');
    expect(b.status).toBe('working');
    expect(host.liveCount()).toBe(1);
  });

  it('marks previously-live sessions interrupted on startup', () => {
    const { host, registry, events, adapter } = setup();
    registry.markLive('s1', '/one');
    registry.markLive('s2', '/two');

    expect(host.recoverAfterRestart()).toBe(2);
    for (const id of ['s1', 's2']) {
      const s = host.get(id);
      expect(s?.status).toBe('failed');
      expect(s?.live).toBe(false);
      const items: ChatItem[] = s!.snapshot(10).items;
      expect(items).toEqual([
        expect.objectContaining({
          kind: 'system',
          level: 'error',
          text: 'Interrupted when the Threadgarden service stopped — send a message to resume',
        }),
      ]);
      expect(statuses(events, id)).toEqual(['failed']);
    }
    expect(host.get('s2')?.cwd).toBe('/two');
    expect(registry.listLive()).toEqual([]);
    expect(registry.ended).toEqual(['s1', 's2']);
    expect(host.liveCount()).toBe(0);
    expect(adapter.started).toHaveLength(0);

    const resumed = host.ensureLive('s1', '/one');
    expect(adapter.lastSession().options.resume).toBe('s1');
    expect(resumed.since(0)).not.toBe('gap');
  });

  it('keeps seq monotonic when an ended chat is resumed in the same run', async () => {
    const ctx = setup();
    const { host, events } = ctx;
    const { s } = await idleChat(ctx);
    host.end(s.sessionId);
    const oldSeq = s.seq;
    expect(oldSeq).toBeGreaterThan(1);

    const resumed = host.ensureLive(s.sessionId, '/proj');
    resumed.send({ text: 'back again' });
    expect(resumed.seq).toBeGreaterThan(oldSeq);

    const after = resumed.since(oldSeq);
    expect(after).not.toBe('gap');
    const seqs = (after as { data: { seq: number } }[]).map((e) => e.data.seq);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => oldSeq + 1 + i));
    expect(resumed.since(oldSeq - 1)).toBe('gap'); // the old events are gone, never renumbered
    // Every event this session ever emitted has a strictly increasing seq.
    const emitted = events
      .filter((e) => e.event.startsWith('chat.'))
      .map((e) => (e.data as { seq: number }).seq);
    expect(emitted).toEqual([...emitted].sort((a, b) => a - b));
    expect(new Set(emitted).size).toBe(emitted.length);
  });

  it('keeps seq monotonic when a chat stopped by stopAll is resumed', () => {
    const { host } = setup();
    const s = host.create('/a', { text: 'one' });
    host.stopAll();
    const oldSeq = s.seq; // includes the final 'history' status event
    const resumed = host.ensureLive(s.sessionId, '/a');
    expect(resumed.seq).toBeGreaterThan(oldSeq);
    expect(resumed.since(oldSeq)).not.toBe('gap');
    expect(resumed.since(0)).toBe('gap');
  });

  it('contains a throwing registry: no unhandled rejection, other chats unaffected', async () => {
    const errors: string[] = [];
    const { host, adapter } = setup({
      registry: new ThrowingRegistry(),
      onError: (_err, context) => errors.push(context),
    });
    const a = host.create('/a', { text: 'one' });
    const fakeA = adapter.lastSession();
    const b = host.create('/b', { text: 'two' });
    const c = host.create('/c', { text: 'three' });

    const unhandled = await watchUnhandled(async () => {
      fakeA.end(new Error('boom'));
      await a.whenEnded();
      expect(() => host.end(c.sessionId)).not.toThrow();
    });

    expect(unhandled).toEqual([]);
    expect(a.status).toBe('failed');
    expect(b.status).toBe('working');
    expect(b.live).toBe(true);
    expect(host.get(c.sessionId)).toBeUndefined();
    expect(c.status).toBe('history');
    expect(errors.filter((e) => e.startsWith('registry.markEnded'))).toHaveLength(2);
  });

  it('contains a throwing getSettings inside the reclaim timer', async () => {
    const errors: string[] = [];
    const ctx = setup({
      getSettings: () => {
        throw new Error('settings unavailable');
      },
      onError: (_err, context) => errors.push(context),
    });
    ctx.host.start();
    // The chat still starts (in the mode it asked for), without prompt suggestions.
    const s = ctx.host.create('/a', { text: 'one' }, { permissionMode: 'default' });
    expect(ctx.adapter.lastSession().options).not.toHaveProperty('promptSuggestions');
    expect(() => ctx.timers.advance(3 * MIN)).not.toThrow();
    expect(errors).toEqual(['settings', 'idle reclaim', 'idle reclaim', 'idle reclaim']);
    expect(s.live).toBe(true);
    ctx.host.dispose();
  });

  it('reclaim continues past a session whose pin lookup throws', async () => {
    const errors: string[] = [];
    let broken = '';
    const ctx = setup({
      isPinned: (id) => {
        if (id === broken) throw new Error('pins unavailable');
        return false;
      },
      onError: (_err, context) => errors.push(context),
    });
    const { s: first } = await idleChat(ctx, '/one');
    const { s: second } = await idleChat(ctx, '/two');
    broken = first.sessionId;
    expect(ctx.host.reclaimIdle(ctx.timers.now() + 15 * MIN)).toBe(1);
    expect(first.live).toBe(true);
    expect(second.status).toBe('paused');
    expect(errors).toEqual([`idle reclaim (session ${first.sessionId})`]);
  });

  it('stopAll continues past a throwing session', () => {
    const errors: string[] = [];
    const { host } = setup({ onError: (_err, context) => errors.push(context) });
    const a = host.create('/a', { text: 'one' });
    const b = host.create('/b', { text: 'two' });
    const c = host.create('/c', { text: 'three' });
    b.end = () => {
      throw new Error('stuck');
    };

    expect(host.stopAll()).toBe(2);
    expect(a.live).toBe(false);
    expect(c.live).toBe(false);
    expect(host.get(b.sessionId)).toBe(b); // not stopped, still tracked
    expect(errors).toEqual([`stop all (session ${b.sessionId})`]);
    b.end = Object.getPrototypeOf(b).end;
    host.end(b.sessionId);
  });

  it('numbers every chat from seqBase, so seqs of another service run are a gap', async () => {
    const base = seqBaseForEpoch(3);
    const ctx = setup({ seqBase: base });
    expect(ctx.host.seqOf('never-seen')).toBe(base);
    expect(ctx.host.since('never-seen', base)).toEqual([]);
    expect(ctx.host.since('never-seen', 5)).toBe('gap');

    const { s } = await idleChat(ctx);
    expect(s.seq).toBeGreaterThan(base);
    const all = ctx.host.since(s.sessionId, base);
    expect(all).not.toBe('gap');
    expect((all as { data: { seq: number } }[])[0]?.data.seq).toBe(base + 1);
    // A seq the previous service run handed out (epoch 2) is never mistaken for one of ours.
    expect(ctx.host.since(s.sessionId, seqBaseForEpoch(2) + 2)).toBe('gap');

    const last = s.seq;
    ctx.host.end(s.sessionId);
    expect(ctx.host.seqOf(s.sessionId)).toBe(last + 1); // the final 'history' status
    expect(ctx.host.since(s.sessionId, last + 1)).toEqual([]);
    expect(ctx.host.since(s.sessionId, last)).toBe('gap');
  });

  it('nextSeqEpoch advances and wraps within the safe-integer range', () => {
    expect(nextSeqEpoch(undefined)).toBe(1);
    expect(nextSeqEpoch('junk')).toBe(1);
    expect(nextSeqEpoch(1)).toBe(2);
    expect(nextSeqEpoch(MAX_SEQ_EPOCH)).toBe(1);
    expect(Number.isSafeInteger(seqBaseForEpoch(MAX_SEQ_EPOCH) + 2 ** 32)).toBe(true);
  });

  // ── v1.1 T2 ─────────────────────────────────────────────────────────────────

  it('hands turn ends and activity to its deps and lists each chat with its last activity', async () => {
    const turns: string[] = [];
    const activity: string[] = [];
    const ctx = setup({
      onTurnEnded: (id) => turns.push(id),
      onActivity: (id) => activity.push(id),
    });
    const { s } = await idleChat(ctx);
    expect(turns).toEqual([s.sessionId]);
    expect(activity.length).toBeGreaterThan(0);
    expect(new Set(activity)).toEqual(new Set([s.sessionId]));
    expect(ctx.host.list()).toEqual([
      expect.objectContaining({ sessionId: s.sessionId, lastActivity: ctx.timers.now() }),
    ]);
    // A resumed chat still reports its turns.
    s.pause();
    const again = ctx.host.ensureLive(s.sessionId, '/proj');
    again.send({ text: 'more' });
    ctx.adapter.lastSession().emit(result('r-again'));
    await settle();
    expect(turns).toEqual([s.sessionId, s.sessionId]);
  });

  it('lists the running tasks of a live chat and reports changes of the count (R29)', async () => {
    const counts: [string, number][] = [];
    const ctx = setup({ onRunningTasks: (id, n) => counts.push([id, n]) });
    const { s, fake } = await idleChat(ctx);
    expect(ctx.host.list()[0]).not.toHaveProperty('runningTasks');
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    ctx.timers.advance(33);
    expect(s.status).toBe('idle');
    expect(ctx.host.list()).toEqual([
      expect.objectContaining({ sessionId: s.sessionId, status: 'idle', runningTasks: 1 }),
    ]);
    expect(counts).toEqual([[s.sessionId, 1]]);
    fake.emit(notification('b1', 'completed'));
    await settle();
    ctx.timers.advance(33);
    expect(ctx.host.list()[0]).not.toHaveProperty('runningTasks');
    expect(counts).toEqual([
      [s.sessionId, 1],
      [s.sessionId, 0],
    ]);
  });
});

describe('SessionHost: ! commands', () => {
  const SIZE = { cols: 80, rows: 24 };
  const shellSetup = () => {
    const pty = fakePtyFactory();
    const ctx = setup({
      shell: { pty: pty.factory, line: (c) => ({ file: 'sh', args: ['-c', c] }) },
    });
    return { ...ctx, pty };
  };

  it('reclaim spares a chat running a command', async () => {
    const ctx = shellSetup();
    const { host, timers } = ctx;
    const { s, fake } = await idleChat(ctx);
    s.startCommand('sleep 100', SIZE);
    expect(host.reclaimIdle(timers.now() + 60 * MIN)).toBe(0);
    expect(fake.closed).toBe(false);

    // A long command: the idle wait counts from its end, not from before it ran.
    timers.advance(60 * MIN);
    ctx.pty.last().exit(0);
    const wait = ctx.settings.idleReclaimMinutes * MIN;
    expect(host.reclaimIdle(timers.now() + wait - 1)).toBe(0);
    expect(fake.closed).toBe(false);
    expect(host.reclaimIdle(timers.now() + wait)).toBe(1);
    expect(fake.closed).toBe(true);
  });

  it('list counts background agents apart, without shells or a running command', async () => {
    const ctx = shellSetup();
    const { s, fake } = await idleChat(ctx);
    s.startCommand('npm run dev', SIZE);
    fake.emit(started('a1', { task_type: 'local_agent' }));
    await settle();
    ctx.timers.advance(33);
    expect(ctx.host.list()).toEqual([
      expect.objectContaining({ sessionId: s.sessionId, runningTasks: 2, backgroundAgents: 1 }),
    ]);
    ctx.pty.last().exit(0);
  });

  it('list counts a running command in runningTasks and runningAgents', async () => {
    const ctx = shellSetup();
    const { s } = await idleChat(ctx);
    s.startCommand('sleep 100', SIZE);
    expect(ctx.host.list()).toEqual([
      expect.objectContaining({ sessionId: s.sessionId, runningTasks: 1, runningAgents: 1 }),
    ]);
    ctx.pty.last().exit(0);
    expect(ctx.host.list()[0]).not.toHaveProperty('runningTasks');
    expect(ctx.host.list()[0]).not.toHaveProperty('runningAgents');
  });

  it('stopAll stops commands', async () => {
    const ctx = shellSetup();
    const { s, fake } = await idleChat(ctx);
    const run = s.startCommand('sleep 100', SIZE);
    expect(ctx.host.stopAll()).toBe(1);
    expect(ctx.pty.last().kills).toHaveLength(1);
    expect(s.command()?.run).toMatchObject({ runId: run.runId, endReason: 'session' });
    expect(fake.sent.filter((m) => m.shouldQuery === false)).toEqual([]);
  });

  it('restartWhenIdle waits for a running command, then for quiet after it', async () => {
    const ctx = shellSetup();
    ctx.host.start();
    const { s, fake } = await idleChat(ctx);
    s.startCommand('sleep 100', SIZE);
    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    ctx.timers.advance(MIN);
    expect(fake.closed).toBe(false);

    // The command ends 10 s before a tick; its entries were just appended.
    ctx.timers.advance(MIN - 10_000);
    ctx.pty.last().exit(0);
    expect(fake.sent.filter((m) => m.shouldQuery === false)).toHaveLength(2);
    ctx.timers.advance(10_000);
    expect(fake.closed).toBe(false);
    ctx.timers.advance(MIN);
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    expect(ctx.adapter.lastSession().options.resume).toBe(s.sessionId);
    ctx.host.dispose();
  });

  it('restartWhenIdle right after a command waits until its entries can be saved', async () => {
    const ctx = shellSetup();
    ctx.host.start();
    const { s, fake } = await idleChat(ctx);
    s.startCommand('echo hi', SIZE);
    ctx.pty.last().exit(0);
    expect(s.appending).toBe(true);
    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    expect(fake.closed).toBe(false);
    // No answer ever comes: the tick restarts it after the quiet time.
    ctx.timers.advance(MIN);
    ctx.timers.advance(MIN);
    expect(fake.closed).toBe(true);
    ctx.host.dispose();
  });

  it('commandRun finds a run by id', async () => {
    const ctx = shellSetup();
    const { s } = await idleChat(ctx, '/a');
    await idleChat(ctx, '/b');
    const run = s.startCommand('sleep 100', SIZE);
    expect(ctx.host.commandRun(run.runId)).toBe(s.commandRun(run.runId));
    expect(ctx.host.commandRun(run.runId)?.info.runId).toBe(run.runId);
    expect(ctx.host.commandRun('nope')).toBeUndefined();
  });
});

describe('SessionHost.restartWhenIdle', () => {
  it('restartWhenIdle restarts an idle chat with the same session id', async () => {
    const ctx = setup();
    const s = ctx.host.create('/proj', { text: 'hi' }, { model: 'claude-opus-5-5' });
    const fake = ctx.adapter.lastSession();
    fake.emit(result('r1'));
    await settle();
    ctx.pinned.add(s.sessionId); // not a reclaim: pinned chats restart too
    const seqBefore = s.seq;

    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(true);
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    expect(ctx.adapter.lastSession().options).toMatchObject({
      resume: s.sessionId,
      cwd: '/proj',
      model: 'claude-opus-5-5',
    });
    const again = ctx.host.get(s.sessionId)!;
    expect(again.live).toBe(true);
    expect(again.status).toBe('idle');
    expect(again.since(seqBefore)).not.toBe('gap');
    // Done: the next turn end starts nothing new.
    again.send({ text: 'more' });
    ctx.adapter.lastSession().emit(result('r2'));
    await settle();
    expect(ctx.adapter.started).toHaveLength(2);
  });

  it('restartWhenIdle waits for the turn to end', async () => {
    const turns: string[] = [];
    const ctx = setup({ onTurnEnded: (id) => turns.push(id) });
    const s = ctx.host.create('/proj', { text: 'hi' });
    const fake = ctx.adapter.lastSession();
    expect(s.status).toBe('working');

    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    expect(ctx.adapter.started).toHaveLength(1);
    expect(fake.closed).toBe(false);

    fake.emit(result('r1'));
    await settle();
    expect(turns).toEqual([s.sessionId]);
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    expect(ctx.adapter.lastSession().options.resume).toBe(s.sessionId);
    expect(ctx.host.get(s.sessionId)!.live).toBe(true);
  });

  it('restartWhenIdle waits for permission requests and background tasks', async () => {
    const ctx = setup();
    ctx.host.start();
    const s = ctx.host.create('/proj', { text: 'do it' });
    const fake = ctx.adapter.lastSession();
    const pending = fake.requestPermission('Bash', { command: 'x' }, { requestId: 'w1' });
    await settle();
    expect(s.status).toBe('needsYou');
    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    ctx.timers.advance(MIN); // a reclaim tick changes nothing while the request is open
    expect(fake.closed).toBe(false);

    s.respond('w1', { decision: 'allow' });
    await pending;
    // A background task started in this turn outlives it.
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    fake.emit(result('r1'));
    await settle();
    expect(s.status).toBe('idle');
    expect(s.runningTasks).toBe(1); // published with the status change
    expect(fake.closed).toBe(false);
    ctx.timers.advance(MIN);
    expect(s.runningTasks).toBe(1);
    expect(fake.closed).toBe(false);
    expect(ctx.adapter.started).toHaveLength(1);

    fake.emit(notification('b1', 'completed'));
    await settle();
    ctx.timers.advance(33);
    expect(s.runningTasks).toBe(0);
    expect(fake.closed).toBe(false); // waits for the next reclaim tick
    ctx.timers.advance(MIN); // the tick comes 60 s after the last activity: quiet enough
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    expect(ctx.adapter.lastSession().options.resume).toBe(s.sessionId);
    expect(ctx.host.get(s.sessionId)!.live).toBe(true);
    ctx.host.dispose();
  });

  it('restartWhenIdle waits for queued messages', async () => {
    const ctx = setup();
    const s = ctx.host.create('/proj', { text: 'hi' });
    const fake = ctx.adapter.lastSession();
    expect(s.send({ text: 'and then' })).toEqual({ queued: true });
    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    // Claude Code goes straight on to the queued message: not a turn end yet.
    fake.emit({ type: 'command_lifecycle', command_uuid: 'x', state: 'started' } as never);
    fake.emit(result('r1'));
    await settle();
    const [queued] = s.queued();
    expect(queued).toBeDefined();
    expect(fake.closed).toBe(false);
    expect(ctx.adapter.started).toHaveLength(1);
    // The queued message's own turn ends: now it restarts.
    fake.emit({ type: 'command_lifecycle', command_uuid: queued!.id, state: 'started' } as never);
    await settle();
    expect(fake.closed).toBe(false);
    fake.emit(result('r2'));
    await settle();
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    expect(ctx.adapter.lastSession().options.resume).toBe(s.sessionId);
  });

  it('a reclaim tick restarts only once the chat has been quiet for RESTART_QUIET_MS', async () => {
    const ctx = setup();
    ctx.host.start();
    const { s, fake } = await idleChat(ctx);
    fake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    ctx.timers.advance(33);
    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    // The task ends 10 s before the tick; Claude Code may be starting a turn on
    // its notification without having reported it yet.
    ctx.timers.advance(MIN - 33 - 10_000);
    fake.emit(notification('b1', 'completed'));
    await settle();
    ctx.timers.advance(10_000); // first tick: 10 s quiet
    expect(s.status).toBe('idle');
    expect(s.runningTasks).toBe(0);
    expect(fake.closed).toBe(false);
    ctx.timers.advance(MIN); // second tick: 70 s quiet
    expect(RESTART_QUIET_MS).toBeLessThanOrEqual(70_000);
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.lastSession().options.resume).toBe(s.sessionId);
    ctx.host.dispose();
  });

  it("carries a moved chat's session store over to the new process", async () => {
    const ctx = setup();
    const sessionStore = { moved: true } as unknown as SessionStore;
    const s = ctx.host.ensureLive('moved-1', '/proj', { sessionStore });
    expect(s.status).toBe('idle');
    expect(ctx.host.restartWhenIdle('moved-1')).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    expect(ctx.adapter.lastSession().options).toMatchObject({ resume: 'moved-1' });
    expect(ctx.adapter.lastSession().options.sessionStore).toBe(sessionStore);
  });

  it('waits while the chat is being moved', async () => {
    const moving = new Set<string>();
    const ctx = setup({ isMoving: (id) => moving.has(id) });
    ctx.host.start();
    const { s, fake } = await idleChat(ctx);
    moving.add(s.sessionId);
    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    ctx.timers.advance(MIN);
    expect(fake.closed).toBe(false);
    moving.delete(s.sessionId);
    ctx.timers.advance(MIN);
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    ctx.host.dispose();
  });

  it('reports a restart that fails at a turn end', async () => {
    const errors: string[] = [];
    const ctx = setup({ onError: (_err, context) => errors.push(context) });
    const s = ctx.host.create('/proj', { text: 'hi' });
    const fake = ctx.adapter.lastSession();
    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    ctx.adapter.start = () => {
      throw new Error('cannot start');
    };
    fake.emit(result('r1'));
    await settle();
    expect(errors).toEqual([`restart (session ${s.sessionId})`]);
    // The next message resumes it as after an idle reclaim.
    expect(ctx.host.get(s.sessionId)?.status).toBe('paused');
  });

  it('an ended chat is not restarted later', async () => {
    const ctx = setup();
    ctx.host.start();
    const s = ctx.host.create('/proj', { text: 'hi' });
    expect(ctx.host.restartWhenIdle(s.sessionId)).toBe(false);
    ctx.host.end(s.sessionId);

    const again = ctx.host.ensureLive(s.sessionId, '/proj');
    expect(ctx.adapter.started).toHaveLength(2);
    again.send({ text: 'back' });
    ctx.adapter.lastSession().emit(result('r1'));
    await settle();
    ctx.timers.advance(MIN);
    expect(ctx.adapter.started).toHaveLength(2);
    expect(ctx.adapter.lastSession().closed).toBe(false);
    ctx.host.dispose();
  });

  it('waits for the Codex turn before restarting after a Codex account change', async () => {
    const ctx = setup();
    const id = 'codex-cccccccc-cccc-cccc-cccc-cccccccccccc';
    ctx.host.create('/proj', { text: 'hi' }, { model: 'codex:default' }, id);
    const fake = ctx.adapter.lastSession();
    ctx.host.restartCodexAfterLogin();
    expect(fake.closed).toBe(false);
    fake.emit(result('r1'));
    await settle();
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
  });

  it('a chat that has not started restarts as a new one, with its choices and events', async () => {
    const waiting = new Set<string>();
    const ctx = setup({ notStarted: (id) => waiting.has(id) });
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const s = ctx.host.create('/proj', undefined, { model: 'opus', effort: 'high' }, id);
    waiting.add(id);
    const fake = ctx.adapter.lastSession();
    const seqBefore = s.seq;
    expect(ctx.host.restartWhenIdle(id)).toBe(true);
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    const options = ctx.adapter.lastSession().options;
    expect(options).toMatchObject({ sessionId: id, cwd: '/proj', model: 'opus', effort: 'high' });
    expect(options.resume).toBeUndefined();
    const again = ctx.host.get(id)!;
    expect(again.live).toBe(true);
    expect(again.status).toBe('idle');
    expect(again.since(seqBefore)).not.toBe('gap');
    expect(ctx.adapter.lastSession().sent).toEqual([]);
    // Once it has a transcript, it resumes as usual.
    waiting.delete(id);
    expect(ctx.host.restartWhenIdle(id)).toBe(true);
    expect(ctx.adapter.lastSession().options).toMatchObject({ resume: id, model: 'opus' });
  });

  it('a Codex chat that has not started restarts as a new one after a Codex account change', () => {
    const ctx = setup({ notStarted: () => true });
    const id = 'codex-cccccccc-cccc-cccc-cccc-cccccccccccc';
    ctx.host.create('/proj', undefined, { model: 'codex:default', effort: 'medium' }, id);
    const fake = ctx.adapter.lastSession();
    ctx.host.restartCodexAfterLogin();
    expect(fake.closed).toBe(true);
    expect(ctx.adapter.started).toHaveLength(2);
    const options = ctx.adapter.lastSession().options;
    expect(options).toMatchObject({ sessionId: id, model: 'codex:default', effort: 'medium' });
    expect(options.resume).toBeUndefined();
  });

  it('a paused chat that has not started starts as a new one with its saved choices', () => {
    const ctx = setup({ notStarted: () => true });
    const id = 'codex-cccccccc-cccc-cccc-cccc-cccccccccccc';
    ctx.host.create('/proj', undefined, { model: 'codex:default' }, id).pause();
    const s = ctx.host.ensureLive(id, '/proj', {}, { effort: 'low' });
    expect(s.live).toBe(true);
    const options = ctx.adapter.lastSession().options;
    expect(options).toMatchObject({ sessionId: id, model: 'codex:default', effort: 'low' });
    expect(options.resume).toBeUndefined();
    // After a service restart nothing is in memory: Codex is still the one asked.
    const fresh = setup({ notStarted: () => true });
    fresh.host.ensureLive(id, '/proj');
    expect(fresh.adapter.lastSession().options).toMatchObject({
      sessionId: id,
      model: 'codex:default',
    });
  });

  it('a Codex chat is never restarted for Claude changes', async () => {
    const ctx = setup();
    const id = 'codex-cccccccc-cccc-cccc-cccc-cccccccccccc';
    ctx.host.create('/proj', { text: 'hi' }, { model: 'codex:default' }, id);
    const fake = ctx.adapter.lastSession();
    fake.emit(result('r1'));
    await settle();
    expect(ctx.host.get(id)!.status).toBe('idle');
    expect(ctx.host.restartWhenIdle(id)).toBe(false);
    expect(fake.closed).toBe(false);
    expect(ctx.adapter.started).toHaveLength(1);
  });
});

describe('SessionHost.liveIn', () => {
  it('liveIn lists live Claude chats in the same folder', async () => {
    const ctx = setup();
    const a = ctx.host.create('/p', { text: 'a' }, {}, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    const b = ctx.host.create('/p/', { text: 'b' }, {}, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    ctx.host.create('/other', { text: 'c' });
    ctx.host.create(
      '/p',
      { text: 'x' },
      { model: 'codex:default' },
      'codex-cccccccc-cccc-cccc-cccc-cccccccccccc',
    );
    const paused = ctx.host.create('/p', { text: 'd' });
    paused.pause();
    expect(
      ctx.host
        .liveIn('/p')
        .map((s) => s.sessionId)
        .sort(),
    ).toEqual([a.sessionId, b.sessionId]);
    if (process.platform === 'win32') {
      const w = ctx.host.create('C:\\Win\\P', { text: 'w' });
      expect(ctx.host.liveIn('c:\\win\\p\\').map((s) => s.sessionId)).toEqual([w.sessionId]);
    }
  });
});

describe('SessionHost.restartAfterLoginChange', () => {
  afterEach(() => {
    login.othersPickUp = false;
  });
  const wake = (fake: ReturnType<FakeAdapter['lastSession']>, id: string, at: number) => {
    fake.emit({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id,
            name: 'ScheduleWakeup',
            input: { delaySeconds: 3600, prompt: '/loop check' },
          },
        ],
      },
      parent_tool_use_id: null,
    } as never);
    fake.emit({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
      parent_tool_use_id: null,
      tool_use_result: { scheduledFor: at },
    } as never);
  };
  /** A turn Claude Code refuses because it is not signed in (spike L3). */
  const failOnLogin = async (
    s: { send(m: { text: string }): void },
    fake: ReturnType<FakeAdapter['lastSession']>,
    n: string,
  ) => {
    s.send({ text: 'go' });
    fake.emit({
      type: 'assistant',
      uuid: `a-${n}`,
      session_id: 's',
      parent_tool_use_id: null,
      error: 'authentication_failed',
      message: {
        id: `msg_${n}`,
        role: 'assistant',
        content: [{ type: 'text', text: 'Not logged in · Please run /login' }],
      },
    } as never);
    fake.emit(result(`r-${n}`, { is_error: true, result: 'Not logged in · Please run /login' }));
    await settle();
  };
  const notes = (ctx: ReturnType<typeof setup>, id: string) =>
    ctx.host
      .get(id)!
      .snapshot(100)
      .items.filter((i: ChatItem) => i.kind === 'system')
      .map((i) => (i as { text: string }).text);

  it('a sign-in waits for a turn but not for a /loop in a chat that failed on login', async () => {
    const ctx = setup();
    // A chat whose last turn failed on login, holding a /loop wake-up and a background task.
    const { s: failed, fake: failedFake } = await idleChat(ctx, '/a');
    wake(failedFake, 'w1', ctx.timers.now() + 60 * MIN);
    failedFake.emit(result('r-wake'));
    failedFake.emit(started('b1', { task_type: 'local_bash', is_backgrounded: true }));
    await settle();
    await failOnLogin(failed, failedFake, 'f');
    ctx.timers.advance(33);
    expect(failed.failedOnLogin).toBe(true);
    expect(failed.scheduled).toBe(true);
    expect(failed.runningTasks).toBe(1);
    expect(failed.status).toBe('idle');
    // A chat that works, holding a /loop wake-up.
    const { s: looping, fake: loopingFake } = await idleChat(ctx, '/b');
    wake(loopingFake, 'w2', ctx.timers.now() + 60 * MIN);
    loopingFake.emit(result('r-wake2'));
    await settle();
    expect(looping.scheduled).toBe(true);
    // A chat with nothing going on.
    const { fake: quietFake } = await idleChat(ctx, '/c');

    ctx.host.restartAfterLoginChange('signIn');

    expect(failedFake.closed).toBe(true);
    const again = ctx.host.get(failed.sessionId)!;
    expect(again.live).toBe(true);
    expect(again.failedOnLogin).toBe(false);
    // Its loop goes on in the new process (`Loops`): nothing to say.
    expect(notes(ctx, failed.sessionId).filter((n) => n.includes('/loop'))).toEqual([]);
    expect(quietFake.closed).toBe(true);
    // The working chat's /loop is kept: its restart waits as usual.
    expect(loopingFake.closed).toBe(false);
    expect(ctx.host.get(looping.sessionId)).toBe(looping);
  });

  it('a sign-in never restarts a chat that failed on login while a request is open', async () => {
    const ctx = setup();
    const { s, fake } = await idleChat(ctx);
    await failOnLogin(s, fake, 'f');
    expect(s.failedOnLogin).toBe(true);
    s.send({ text: 'again' });
    const pending = fake.requestPermission('Bash', { command: 'x' }, { requestId: 'p1' });
    await settle();
    expect(s.status).toBe('needsYou');
    ctx.host.restartAfterLoginChange('signIn');
    expect(fake.closed).toBe(false);
    s.respond('p1', { decision: 'deny' });
    await pending;
    fake.emit(result('r-again'));
    await settle();
    expect(fake.closed).toBe(true);
    expect(ctx.host.get(s.sessionId)!.live).toBe(true);
  });

  it('a sign-in during a turn restarts that chat only after it', async () => {
    const ctx = setup();
    const { s: failed, fake: failedFake } = await idleChat(ctx, '/a');
    await failOnLogin(failed, failedFake, 'f');
    // Sent again before the sign-in finished: a turn is running.
    failed.send({ text: 'retry' });
    const working = ctx.host.create('/b', { text: 'long task' });
    const workingFake = ctx.adapter.lastSession();
    expect(failed.status).toBe('working');
    expect(working.status).toBe('working');

    ctx.host.restartAfterLoginChange('signIn');
    expect(failedFake.closed).toBe(false);
    expect(workingFake.closed).toBe(false);

    failedFake.emit(result('r-retry'));
    await settle();
    expect(failedFake.closed).toBe(true);
    expect(ctx.host.get(failed.sessionId)!.live).toBe(true);
    expect(workingFake.closed).toBe(false);

    workingFake.emit(result('r-long'));
    await settle();
    expect(workingFake.closed).toBe(true);
    expect(ctx.adapter.lastSession().options.resume).toBe(working.sessionId);
  });

  it('a sign-in leaves Codex chats alone', async () => {
    const ctx = setup();
    const codex = ctx.host.create('/p', { text: 'hi' }, { model: 'codex:gpt-5.5' });
    const fake = ctx.adapter.lastSession();
    fake.emit(result('r1'));
    await settle();
    expect(codex.sessionId.startsWith('codex-')).toBe(true);
    ctx.host.restartAfterLoginChange('signIn');
    expect(fake.closed).toBe(false);
  });

  it('a sign-out restarts every live Claude chat, also when others pick up a login', async () => {
    login.othersPickUp = true;
    const ctx = setup();
    const { s: quiet, fake: quietFake } = await idleChat(ctx, '/a');
    const working = ctx.host.create('/b', { text: 'long task' });
    const workingFake = ctx.adapter.lastSession();
    // After a sign-in, a chat that works keeps its process when others pick up the login.
    ctx.host.restartAfterLoginChange('signIn');
    expect(quietFake.closed).toBe(false);

    ctx.host.restartAfterLoginChange('signOut');
    expect(quietFake.closed).toBe(true);
    expect(ctx.host.get(quiet.sessionId)!.live).toBe(true);
    // Never mid-turn: the working chat restarts when its turn ends.
    expect(workingFake.closed).toBe(false);
    workingFake.emit(result('r-long'));
    await settle();
    expect(workingFake.closed).toBe(true);
    expect(ctx.adapter.lastSession().options.resume).toBe(working.sessionId);
  });

  it('a sign-out restarts a chat that failed on login, its /loop told to the new process', async () => {
    const told: string[] = [];
    const ctx = setup({
      loops: {
        changed: (_id, c) => told.push(c.kind),
        started: () => told.push('started'),
        crashed: () => told.push('crashed'),
        pending: () => true,
        has: () => true,
        guards: () => false,
        mayRun: () => true,
      },
    });
    const { s: failed, fake: failedFake } = await idleChat(ctx, '/a');
    wake(failedFake, 'w1', ctx.timers.now() + 60 * MIN);
    failedFake.emit(result('r-wake'));
    await settle();
    await failOnLogin(failed, failedFake, 'f');
    ctx.timers.advance(33);
    expect(told).toEqual(['started', 'wake']);

    ctx.host.restartAfterLoginChange('signOut');

    expect(failedFake.closed).toBe(true);
    expect(told).toEqual(['started', 'wake', 'started']);
    // Carried on: the new process holds no timer, and the chat still has its loop.
    expect(ctx.host.get(failed.sessionId)!.scheduled).toBe(true);
  });

  it('tells of a process that ended by itself, not of one that was closed', async () => {
    const crashed: string[] = [];
    const ctx = setup({
      loops: {
        changed: () => {},
        started: () => {},
        crashed: (id) => crashed.push(id),
        pending: () => false,
        has: () => false,
        guards: () => false,
        mayRun: () => true,
      },
    });
    const { s: ended } = await idleChat(ctx, '/a');
    ctx.host.end(ended.sessionId);
    const { s, fake } = await idleChat(ctx, '/b');
    fake.end(new Error('gone'));
    await settle();
    expect(crashed).toEqual([s.sessionId]);
  });
});
