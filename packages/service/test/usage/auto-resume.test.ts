import {
  AUTO_RESUME_AT_ONCE,
  AUTO_RESUME_TEXT,
  LIMIT_RESET_MARGIN_MS,
  type EventMsg,
  type ScheduledSend,
  type UsageState,
} from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realTimers } from '../../src/chat/live-session.js';
import { openDb, type Db } from '../../src/history/db.js';
import { AutoResumes } from '../../src/usage/auto-resume.js';
import { CHAT_STOPPED, STOPPED_WHILE_SENDING, ScheduledSends } from '../../src/usage/scheduled.js';
import { UsageTracker } from '../../src/usage/usage.js';

const T0 = Date.UTC(2026, 9, 31, 12, 0, 0);
const MIN = 60_000;
const RESET = T0 + 60 * MIN;
const DUE = RESET + LIMIT_RESET_MARGIN_MS;

type Fired = { sessionId: string; text: string };

/** One run of the service over `db`: the real tracker, sends and automatic resumes. */
const boot = (db: Db, opts: { enabled?: () => boolean; parked?: Set<string> } = {}) => {
  const events: EventMsg[] = [];
  const sent: Fired[] = [];
  const late: { sessionId: string; auto: boolean }[] = [];
  const errors: unknown[] = [];
  const busy = new Set<string>();
  const needsYou = new Set<string>();
  /** What a send waits for before it hands its message over (a chat being resumed). */
  const gates = new Map<string, Promise<void>>();
  const failing = new Map<string, Error>();
  let claudeState: UsageState | undefined;
  let auto: AutoResumes | undefined = undefined;
  const trackers = {} as { claude: UsageTracker; codex: UsageTracker };
  const tracker = (runtime: 'claude' | 'codex') =>
    new UsageTracker({
      runtime,
      raw: db.raw,
      now: () => Date.now(),
      timers: realTimers,
      emit: () => {
        auto?.usageChanged();
        if (runtime === 'claude') claudeState = trackers.claude.state();
      },
      onError: (err) => errors.push(err),
      canResume: (id) => auto?.canResume(id) ?? false,
    });
  trackers.claude = tracker('claude');
  trackers.codex = tracker('codex');
  const usage = (id: string) => (id.startsWith('codex') ? trackers.codex : trackers.claude);
  const sends: ScheduledSends = new ScheduledSends({
    raw: db.raw,
    now: () => Date.now(),
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
    },
    emit: (e) => events.push(e),
    send: async (sessionId, text, _images, wanted) => {
      await gates.get(sessionId);
      const failure = failing.get(sessionId);
      if (failure) throw failure;
      if (wanted && !wanted()) throw new Error('withdrawn');
      busy.add(sessionId);
      sent.push({ sessionId, text });
    },
    busy: (id) => busy.has(id),
    needsYou: (id) => needsYou.has(id),
    limitResetAt: (id) => usage(id ?? '').limitResetAt(),
    exists: () => true,
    describe: (id) => ({ title: `Chat ${id}`, projectName: 'Threadgarden' }),
    noteLate: (sessionId, _dueAt, isAuto) => late.push({ sessionId, auto: isAuto }),
    onError: (err) => errors.push(err),
    auto: () => auto,
  });
  auto = new AutoResumes({
    raw: db.raw,
    now: () => Date.now(),
    enabled: opts.enabled ?? (() => true),
    parked: (id) => opts.parked?.has(id) ?? false,
    usage,
    announce: () => {
      trackers.claude.announce();
      trackers.codex.announce();
    },
    lane: (id) => (id.startsWith('codex') ? 'codex' : 'claude'),
    sends: () => sends,
  });
  const resumes = auto;
  resumes.start();
  sends.start();
  /** The chat's running turn ends, as `onTurnResult` tells it. */
  const endTurn = (id: string, stopped = false) => {
    busy.delete(id);
    needsYou.delete(id);
    sends.turnEnded(id, usage(id).turnEnded(id), stopped);
  };
  const refusedEvent = (id: string, resetsAt: number | null, type = 'five_hour') =>
    usage(id).observeEvent(id, {
      status: 'rejected',
      rateLimitType: type,
      ...(resetsAt === null ? {} : { resetsAt: resetsAt / 1000 }),
    });
  /** A turn a usage limit refuses, whoever started it. */
  const refuse = (id: string, resetsAt: number | null = RESET, type?: string) => {
    refusedEvent(id, resetsAt, type);
    usage(id).noteRefusal(id);
    endTurn(id);
  };
  /** Claude answers, and the turn ends. */
  const reply = (id: string) =>
    usage(id).observeReply(id, {
      type: 'assistant',
      message: { model: 'claude-x', content: [{ type: 'text', text: 'On it.' }] },
    });
  const finish = (id: string) => {
    reply(id);
    endTurn(id);
  };
  const refusalOf = (id: string) =>
    usage(id)
      .state()
      .refused.find((r) => r.sessionId === id);
  return {
    events,
    sent,
    late,
    errors,
    busy,
    needsYou,
    gates,
    failing,
    sends,
    auto: resumes,
    usage,
    endTurn,
    refusedEvent,
    refuse,
    reply,
    finish,
    refusalOf,
    shown: () => claudeState,
    stop: () => sends.dispose(),
  };
};

describe('continuing chats after a usage limit', () => {
  let db: Db;
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const until = (at: number) => tick(at - Date.now());
  const rowCount = () =>
    (db.raw.prepare('SELECT COUNT(*) AS n FROM auto_resumes').get() as { n: number }).n;

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
    db = openDb(':memory:');
  });
  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  it('a refused chat continues once the limit resets, with a visible message', async () => {
    const s = boot(db);
    s.refuse('a');
    expect(s.sends.list()).toMatchObject([
      {
        sessionId: 'a',
        text: AUTO_RESUME_TEXT,
        sendAt: DUE,
        state: 'pending',
        auto: true,
        afterLimitReset: true,
      },
    ]);
    expect(s.refusalOf('a')).toMatchObject({ resetsAt: RESET });
    expect(s.refusalOf('a')?.canResume).toBeUndefined();
    await until(DUE - 1);
    expect(s.sent).toEqual([]);
    await tick(1);
    expect(s.sent).toEqual([{ sessionId: 'a', text: AUTO_RESUME_TEXT }]);
    expect(s.events.filter((e) => e.event === 'scheduledSent').map((e) => e.data)).toMatchObject([
      { sessionId: 'a', auto: true, late: false },
    ]);
    s.finish('a');
    expect(s.sends.list()).toEqual([]);
    expect(rowCount()).toBe(0);
    await tick(24 * 60 * MIN);
    expect(s.sent).toHaveLength(1);
    expect(s.errors).toEqual([]);
  });

  it('a turn that goes through, or an error that is no usage limit, schedules nothing', () => {
    const s = boot(db);
    s.finish('a');
    // The API's own rate limit: the same error, with no plan window behind it.
    s.usage('b').noteRefusal('b');
    s.endTurn('b');
    expect(s.sends.list()).toEqual([]);
    expect(rowCount()).toBe(0);
  });

  describe("the owner's intent wins", () => {
    it('Cancel holds for that refusal, can be taken back, and a later refusal starts afresh', async () => {
      const s = boot(db);
      s.refuse('a');
      s.sends.cancel(s.sends.list()[0]!.id);
      expect(s.sends.list()).toEqual([]);
      expect(s.refusalOf('a')).toMatchObject({ resetsAt: RESET, canResume: true });
      expect(s.shown()?.refused).toMatchObject([{ sessionId: 'a', canResume: true }]);
      // A new reading of the same limit doesn't bring it back.
      s.refusedEvent('b', RESET);
      expect(s.sends.list('a')).toEqual([]);

      expect(s.auto.turnOn('a')).toMatchObject({ auto: true, sendAt: DUE, state: 'pending' });
      expect(s.refusalOf('a')?.canResume).toBeUndefined();
      // Asking twice makes one.
      s.auto.turnOn('a');
      expect(s.sends.list('a')).toHaveLength(1);

      s.sends.cancel(s.sends.list('a')[0]!.id);
      await until(DUE + MIN);
      expect(s.sent).toEqual([]);
      s.refuse('a', DUE + 60 * MIN);
      expect(s.sends.list('a')).toMatchObject([{ auto: true, state: 'pending' }]);
    });

    it('there is nothing to switch on for a chat no limit refused', () => {
      const s = boot(db);
      expect(() => s.auto.turnOn('a')).toThrow(expect.objectContaining({ code: 'NO_RESET_TIME' }));
    });

    it('Stop, ending, archiving and hold (off) remove it; Stop all work removes every one', async () => {
      const s = boot(db);
      s.refuse('a');
      s.refuse('b');
      s.refuse('c');
      s.auto.off('a');
      expect(s.sends.list().map((x) => x.sessionId)).toEqual(['b', 'c']);
      expect(s.refusalOf('a')?.canResume).toBe(true);
      s.auto.offAll();
      expect(s.sends.list()).toEqual([]);
      await until(DUE + MIN);
      expect(s.sent).toEqual([]);
    });

    it('a turn the owner stopped, or a chat put away meanwhile, is not continued', () => {
      const parked = new Set(['b']);
      const s = boot(db, { parked });
      s.refusedEvent('a', RESET);
      s.endTurn('a', true);
      s.refuse('b');
      expect(s.sends.list()).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBe(true);
    });

    it('a message of the owner takes its place, and only once it went out', async () => {
      const s = boot(db);
      s.refuse('a');
      await expect(
        s.auto.whileWriting('a', async () => {
          throw new Error('no such folder');
        }),
      ).rejects.toThrow('no such folder');
      expect(s.sends.list('a')).toHaveLength(1);
      await s.auto.whileWriting('a', async () => undefined);
      expect(s.sends.list('a')).toEqual([]);
      await until(DUE + MIN);
      expect(s.sent).toEqual([]);
    });

    it('it does not go out while a message of the owner is on its way', async () => {
      const s = boot(db);
      s.refuse('a');
      let arrive!: () => void;
      const writing = s.auto.whileWriting('a', () => new Promise<void>((r) => (arrive = r)));
      await until(DUE + 5 * MIN);
      expect(s.sent).toEqual([]);
      arrive();
      await writing;
      await tick(5 * MIN);
      expect(s.sent).toEqual([]);
      expect(s.sends.list()).toEqual([]);
    });

    it('Stop while the chat is being resumed withdraws the message', async () => {
      const s = boot(db);
      let resumed!: () => void;
      s.gates.set('a', new Promise<void>((r) => (resumed = r)));
      s.refuse('a');
      await until(DUE);
      expect(s.sends.list('a')).toMatchObject([{ state: 'sending' }]);
      s.auto.off('a');
      resumed();
      await tick(0);
      expect(s.sent).toEqual([]);
      expect(s.sends.list()).toEqual([]);
      expect(s.events.filter((e) => e.event === 'scheduledSent')).toEqual([]);
      expect(s.sends.pendingCount()).toBe(0);
    });

    it("a no holds when a timer of the chat's own process is refused by the same limit", async () => {
      const s = boot(db);
      s.refuse('a');
      s.sends.cancel(s.sends.list()[0]!.id);
      await tick(5 * MIN);
      s.refuse('a');
      expect(s.sends.list()).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBe(true);
      // The owner wrote themselves: that message continues at the reset.
      await s.auto.whileWriting('a', async () => undefined);
      s.refuse('a');
      expect(s.sends.list('a')).toMatchObject([{ auto: true, sendAt: DUE }]);
    });

    it('a no to a reset not known yet holds once it is', () => {
      const s = boot(db);
      s.refuse('a', null);
      s.auto.off('a');
      s.refuse('a');
      expect(s.sends.list()).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBe(true);
    });

    it('a local command leaves it waiting, typed by the owner or not', async () => {
      const s = boot(db);
      s.refuse('a');
      // `/effort` from the menu: a turn without a reply.
      s.endTurn('a');
      expect(s.sends.list('a')).toMatchObject([{ auto: true, state: 'pending', sendAt: DUE }]);
      expect(s.refusalOf('a')).toMatchObject({ resetsAt: RESET });
      await s.auto.whileWriting('a', async () => undefined);
      expect(s.sends.list('a')).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBeUndefined();
      s.endTurn('a');
      expect(s.sends.list('a')).toMatchObject([{ auto: true, state: 'pending', sendAt: DUE }]);
      await until(DUE);
      expect(s.sent).toHaveLength(1);
      s.finish('a');
      expect(rowCount()).toBe(0);
    });

    it('a local command does not bring back one the owner cancelled', async () => {
      const s = boot(db);
      s.refuse('a');
      s.auto.off('a');
      await s.auto.whileWriting('a', async () => undefined);
      s.endTurn('a');
      expect(s.sends.list()).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBe(true);
    });

    it('nor does one join a message the owner scheduled meanwhile', async () => {
      const s = boot(db);
      s.refuse('a');
      await s.auto.whileWriting('a', async () => undefined);
      s.sends.create({ sessionId: 'a', text: 'Mine', whenLimitResets: true });
      s.endTurn('a');
      expect(s.sends.list().map((x) => x.text)).toEqual(['Mine']);
    });

    it('a local command after the reset, while others go first, leaves it waiting too', async () => {
      const s = boot(db);
      for (const id of ['a', 'b', 'c', 'd']) s.refuse(id);
      await until(DUE);
      expect(s.sends.list('d')).toMatchObject([{ waiting: true }]);
      s.endTurn('d');
      await s.auto.whileWriting('d', async () => undefined);
      s.endTurn('d');
      expect(s.sends.list('d')).toMatchObject([{ auto: true, state: 'pending' }]);
      s.finish('a');
      await tick(0);
      expect(s.sent.map((x) => x.sessionId)).toEqual(['a', 'b', 'c', 'd']);
    });

    it("a chat that stops before the owner's message is answered is not continued", async () => {
      const s = boot(db);
      s.refuse('a');
      await s.auto.whileWriting('a', async () => undefined);
      s.sends.statusChanged('a', 'failed');
      s.usage('a').announce();
      expect(s.sends.list()).toEqual([]);
      expect(rowCount()).toBe(0);
    });

    it('Codex, without a reply to go by: any turn that was not refused ends it', () => {
      const s = boot(db);
      s.usage('codex-a').observeEvent('codex-a', {
        status: 'rejected',
        rateLimitType: 'primary',
        utilization: 1,
        resetsAt: RESET / 1000,
      });
      s.endTurn('codex-a');
      expect(s.sends.list()).toHaveLength(1);
      s.endTurn('codex-a');
      expect(s.sends.list()).toEqual([]);
      expect(rowCount()).toBe(0);
    });

    it('a message the owner sends while the chat is being resumed goes first', async () => {
      const s = boot(db);
      let resumed!: () => void;
      const gate = new Promise<void>((r) => (resumed = r));
      s.gates.set('a', gate);
      s.refuse('a');
      await until(DUE);
      expect(s.sends.list('a')).toMatchObject([{ state: 'sending' }]);
      // It waits for the same resume, behind the automatic one.
      const writing = s.auto.whileWriting('a', async () => {
        await gate;
        await Promise.resolve();
        s.sent.push({ sessionId: 'a', text: 'Mine' });
      });
      resumed();
      await writing;
      await tick(MIN);
      expect(s.sent).toEqual([{ sessionId: 'a', text: 'Mine' }]);
      expect(s.sends.list()).toEqual([]);
    });

    it('and when that message fails, the automatic one waits again and goes out', async () => {
      const s = boot(db);
      let resumed!: () => void;
      const gate = new Promise<void>((r) => (resumed = r));
      s.gates.set('a', gate);
      s.refuse('a');
      await until(DUE);
      let fail!: (err: Error) => void;
      const writing = s.auto.whileWriting('a', () => new Promise((_, reject) => (fail = reject)));
      resumed();
      await tick(MIN);
      expect(s.sent).toEqual([]);
      expect(s.sends.list('a')).toMatchObject([{ auto: true, state: 'pending' }]);
      expect(s.sends.list('a')[0]?.error).toBeUndefined();
      fail(new Error('no such folder'));
      await expect(writing).rejects.toThrow('no such folder');
      await tick(0);
      expect(s.sent).toEqual([{ sessionId: 'a', text: AUTO_RESUME_TEXT }]);
    });

    it('a chat moved away or deleted leaves nothing behind', async () => {
      const s = boot(db);
      s.refuse('a');
      s.auto.forget('a');
      expect(s.sends.list()).toEqual([]);
      expect(rowCount()).toBe(0);
      s.usage('a').announce();
      expect(s.sends.list()).toEqual([]);
    });

    it('none is added to a message the owner scheduled for the reset or before', () => {
      const s = boot(db);
      s.refusedEvent('a', RESET);
      const own = s.sends.create({ sessionId: 'a', text: 'Mine', whenLimitResets: true });
      s.endTurn('a');
      expect(s.sends.list('a')).toMatchObject([{ text: 'Mine' }]);
      expect(s.refusalOf('a')?.canResume).toBeUndefined();
      // Without it the chat can be asked to continue by itself again.
      s.sends.cancel(own.id);
      expect(s.shown()?.refused).toMatchObject([{ sessionId: 'a', canResume: true }]);
    });

    it('one the owner schedules by its time replaces it; a later one does not', () => {
      const s = boot(db);
      s.refuse('a');
      s.sends.create({ sessionId: 'a', text: 'Tomorrow', sendAt: RESET + 24 * 60 * MIN });
      expect(s.sends.list('a').map((x) => x.text)).toEqual([AUTO_RESUME_TEXT, 'Tomorrow']);
      s.sends.create({ sessionId: 'a', text: 'At the reset', whenLimitResets: true });
      expect(s.sends.list('a').map((x) => x.text)).toEqual(['At the reset', 'Tomorrow']);
    });

    it('moving one of their own forward replaces it too', () => {
      const s = boot(db);
      s.refuse('a');
      const own = s.sends.create({ sessionId: 'a', text: 'Mine', sendAt: RESET + 600 * MIN });
      s.sends.update({ id: own.id, sendAt: T0 + MIN });
      expect(s.sends.list('a').map((x) => x.text)).toEqual(['Mine']);
    });

    it("edited, it is the owner's message", async () => {
      const s = boot(db);
      s.refuse('a');
      const id = s.sends.list()[0]!.id;
      const edited = s.sends.update({ id, text: 'Continue, but skip the tests.' });
      expect(edited).toMatchObject({ sendAt: DUE, state: 'pending' });
      expect(edited.auto).toBeUndefined();
      expect(s.refusalOf('a')?.canResume).toBeUndefined();
      await until(DUE);
      expect(s.sent).toEqual([{ sessionId: 'a', text: 'Continue, but skip the tests.' }]);
    });

    it('a scheduled message the limit refused has its own retry: never both', async () => {
      const s = boot(db);
      s.sends.create({ sessionId: 'a', text: 'Mine', sendAt: T0 + MIN });
      await tick(MIN);
      expect(s.sent).toHaveLength(1);
      s.refuse('a');
      expect(s.sends.list('a')).toMatchObject([
        { text: 'Mine', state: 'pending', rescheduled: true, sendAt: DUE },
      ]);
      await until(DUE);
      expect(s.sent.map((x) => x.text)).toEqual(['Mine', 'Mine']);
      s.finish('a');
      await tick(600 * MIN);
      expect(s.sent).toHaveLength(2);
    });

    it('with the setting off nothing is scheduled, and turning it off removes what waits', () => {
      let enabled = true;
      const s = boot(db, { enabled: () => enabled });
      s.refuse('a');
      enabled = false;
      s.auto.settingChanged();
      expect(s.sends.list()).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBeUndefined();
      s.refuse('b');
      expect(s.sends.list()).toEqual([]);
      // On again: the notice offers it, nothing starts by itself.
      enabled = true;
      s.auto.settingChanged();
      expect(s.sends.list()).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBe(true);
    });
  });

  describe('the reset', () => {
    it('unknown: nothing is scheduled until it is known', () => {
      const s = boot(db);
      s.refuse('codex-a', null, 'current');
      expect(s.sends.list()).toEqual([]);
      s.usage('codex-a').observeEvent('codex-b', {
        status: 'rejected',
        rateLimitType: 'primary',
        utilization: 1,
        resetsAt: RESET / 1000,
      });
      expect(s.sends.list('codex-a')).toMatchObject([{ auto: true, sendAt: DUE }]);
    });

    it('unknown, and the chat goes on meanwhile: nothing is left to schedule', () => {
      const s = boot(db);
      s.refuse('a', null);
      expect(rowCount()).toBe(1);
      s.reply('a');
      expect(rowCount()).toBe(0);
      s.refusedEvent('b', RESET);
      expect(s.sends.list()).toEqual([]);
    });

    it('a message that went through but failed on something else is not sent again', async () => {
      const s = boot(db);
      s.refuse('a');
      await until(DUE);
      // Say, an overloaded API: an error, no reply and no limit.
      s.endTurn('a');
      expect(s.sends.list()).toEqual([]);
      expect(rowCount()).toBe(0);
      expect(s.usage('a').isRefused('a')).toBe(false);
    });

    it('refused again by another window: waits for that reset', async () => {
      const s = boot(db);
      s.refuse('a');
      await until(DUE);
      const week = RESET + 3 * 24 * 60 * MIN;
      s.refuse('a', week, 'seven_day');
      expect(s.sends.list('a')).toMatchObject([
        { auto: true, state: 'pending', sendAt: week + LIMIT_RESET_MARGIN_MS },
      ]);
      expect(s.sent).toHaveLength(1);
    });

    it('refused again with no later reset: stops there, and can be asked to', async () => {
      const s = boot(db);
      s.refuse('a');
      await until(DUE);
      // The same window, its reset a few seconds on.
      s.refuse('a', RESET + 40_000);
      expect(s.sends.list('a')).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBe(true);
      await tick(600 * MIN);
      expect(s.sent).toHaveLength(1);
    });

    it('another window found full before it went out moves it', async () => {
      const s = boot(db);
      s.refuse('a');
      await until(RESET);
      const later = RESET + 120 * MIN;
      s.refusedEvent('b', later, 'seven_day');
      await until(DUE);
      expect(s.sent).toEqual([]);
      expect(s.sends.list('a')).toMatchObject([
        { auto: true, sendAt: later + LIMIT_RESET_MARGIN_MS },
      ]);
    });

    it("another model's full window does not hold a chat back", async () => {
      const s = boot(db);
      s.refusedEvent('opus', RESET + 5000 * MIN, 'seven_day_opus');
      s.refuse('a');
      expect(s.sends.list('a')).toMatchObject([{ sendAt: DUE }]);
      await until(DUE);
      expect(s.sent.map((x) => x.sessionId)).toEqual(['a']);
    });
  });

  describe('a few at a time', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const sentIds = (s: ReturnType<typeof boot>) => s.sent.map((x) => x.sessionId);

    it('the earliest cut off first; the next when one finishes or waits on the owner', async () => {
      const s = boot(db);
      for (const id of [...ids].reverse()) {
        s.refuse(id);
        await tick(1000);
      }
      await until(DUE);
      expect(AUTO_RESUME_AT_ONCE).toBe(3);
      expect(sentIds(s)).toEqual(['e', 'd', 'c']);
      const waiting = () =>
        s.sends
          .list()
          .filter((x) => x.waiting)
          .map((x) => x.sessionId)
          .sort();
      expect(waiting()).toEqual(['a', 'b']);
      const last = s.events.filter((e) => e.event === 'scheduled.changed').at(-1);
      expect(
        (last?.data as { items: ScheduledSend[] }).items.filter((x) => x.waiting),
      ).toHaveLength(2);
      await tick(10 * MIN);
      expect(s.sent).toHaveLength(3);

      s.finish('d');
      await tick(0);
      expect(sentIds(s)).toEqual(['e', 'd', 'c', 'b']);
      expect(waiting()).toEqual(['a']);

      s.needsYou.add('e');
      s.sends.statusChanged('e', 'needsYou');
      await tick(0);
      expect(sentIds(s)).toEqual(['e', 'd', 'c', 'b', 'a']);
      expect(waiting()).toEqual([]);
    });

    it('checks the limit again before the next one', async () => {
      const s = boot(db);
      for (const id of ids) s.refuse(id);
      await until(DUE);
      expect(s.sent).toHaveLength(3);
      // The three used the fresh limit up.
      const next = RESET + 300 * MIN;
      s.reply('a');
      s.refuse('a', next);
      await tick(0);
      expect(s.sent).toHaveLength(3);
      for (const id of ['a', 'd', 'e']) {
        expect(s.sends.list(id)).toMatchObject([
          { auto: true, state: 'pending', sendAt: next + LIMIT_RESET_MARGIN_MS },
        ]);
        expect(s.sends.list(id)[0]?.waiting).toBeUndefined();
      }
    });

    it("accounts don't share turns, and the owner's own messages are not held back", async () => {
      const s = boot(db);
      for (const id of ids) s.refuse(id);
      s.refuse('codex-a', null, 'current');
      s.usage('codex-a').observeEvent('codex-a', {
        status: 'rejected',
        rateLimitType: 'primary',
        utilization: 1,
        resetsAt: RESET / 1000,
      });
      s.sends.create({ sessionId: 'own', text: 'Mine', sendAt: DUE });
      s.sends.create({ sessionId: 'e', text: 'Also mine', sendAt: DUE + MIN });
      await until(DUE);
      expect(sentIds(s).sort()).toEqual(['a', 'b', 'c', 'codex-a', 'own']);
      // Chat e waits its turn, but its own message goes at its time, and takes the turn's place.
      await tick(MIN);
      expect(s.sent.at(-1)).toEqual({ sessionId: 'e', text: 'Also mine' });
      s.finish('e');
      expect(s.sends.list('e')).toEqual([]);
    });

    it('one that cannot go out, or whose chat stops, makes room for the next', async () => {
      const s = boot(db);
      for (const id of ids) s.refuse(id);
      s.failing.set('a', new Error('The folder is gone'));
      await until(DUE);
      await tick(0);
      expect(sentIds(s)).toEqual(['b', 'c', 'd']);
      expect(s.sends.list('a')).toMatchObject([
        { auto: true, state: 'failed', error: 'The folder is gone' },
      ]);
      s.busy.delete('b');
      s.sends.statusChanged('b', 'failed');
      await tick(0);
      expect(sentIds(s)).toEqual(['b', 'c', 'd', 'e']);
      expect(s.sends.list('b')).toMatchObject([{ state: 'failed', error: CHAT_STOPPED }]);
    });
  });

  describe('restarts', () => {
    it('a waiting one survives, with its notice and its Cancel', async () => {
      const before = boot(db);
      before.refuse('a');
      before.refuse('b');
      before.sends.cancel(before.sends.list('b')[0]!.id);
      before.stop();
      await tick(MIN);
      const s = boot(db);
      expect(s.sends.list()).toMatchObject([{ sessionId: 'a', auto: true, sendAt: DUE }]);
      expect(s.refusalOf('a')).toMatchObject({ resetsAt: RESET });
      expect(s.refusalOf('b')).toMatchObject({ resetsAt: RESET, canResume: true });
      await until(DUE);
      expect(s.sent).toEqual([{ sessionId: 'a', text: AUTO_RESUME_TEXT }]);
      expect(s.late).toEqual([]);
    });

    it('not running at the reset: they go at the next start, late, still a few at a time', async () => {
      const before = boot(db);
      for (const id of ['a', 'b', 'c', 'd']) before.refuse(id);
      before.stop();
      await until(DUE + 300 * MIN);
      expect(before.sent).toEqual([]);
      const s = boot(db);
      await tick(0);
      expect(s.sent.map((x) => x.sessionId)).toEqual(['a', 'b', 'c']);
      expect(s.late).toEqual(['a', 'b', 'c'].map((sessionId) => ({ sessionId, auto: true })));
      s.finish('a');
      await tick(0);
      expect(s.sent.map((x) => x.sessionId)).toEqual(['a', 'b', 'c', 'd']);
    });

    it('a chat archived or put on hold meanwhile (by an older version) is not continued', async () => {
      const before = boot(db);
      before.refuse('a');
      before.refuse('b');
      before.stop();
      await until(DUE + MIN);
      const s = boot(db, { parked: new Set(['a']) });
      await tick(0);
      expect(s.sent.map((x) => x.sessionId)).toEqual(['b']);
      expect(s.sends.list('a')).toEqual([]);
    });

    it('one that was going out is not sent twice: it says so in the chat', async () => {
      const before = boot(db);
      before.gates.set('a', new Promise(() => undefined));
      before.refuse('a');
      await until(DUE);
      expect(before.sends.list('a')).toMatchObject([{ state: 'sending' }]);
      before.stop();
      const s = boot(db);
      await tick(600 * MIN);
      expect(s.sent).toEqual([]);
      expect(s.sends.list('a')).toMatchObject([
        { auto: true, state: 'failed', error: STOPPED_WHILE_SENDING },
      ]);
      // Cancelled (Dismiss), nothing is left.
      s.sends.cancel(s.sends.list('a')[0]!.id);
      expect(s.sends.list()).toEqual([]);
    });

    it('one Claude already answered is done, though its turn was cut short', async () => {
      const before = boot(db);
      before.refuse('a');
      await until(DUE);
      before.reply('a');
      before.stop();
      const s = boot(db);
      expect(s.sends.list()).toEqual([]);
      expect(rowCount()).toBe(0);
    });

    it('a reset that passed with nothing left to send is forgotten', async () => {
      const before = boot(db);
      before.refuse('a');
      before.auto.off('a');
      before.stop();
      await until(DUE + MIN);
      const s = boot(db);
      expect(rowCount()).toBe(0);
      expect(s.refusalOf('a')).toBeUndefined();
    });

    it('a refusal whose reset was never known is kept for a week', async () => {
      const before = boot(db);
      before.refuse('a', null);
      before.stop();
      await tick(24 * 60 * MIN);
      const next = boot(db);
      expect(next.usage('a').isRefused('a')).toBe(true);
      next.stop();
      await tick(7 * 24 * 60 * MIN);
      boot(db);
      expect(rowCount()).toBe(0);
    });

    it('one an older Threadgarden cancelled is not scheduled again', async () => {
      const before = boot(db);
      before.refuse('a');
      before.stop();
      db.raw.exec('DELETE FROM scheduled_sends');
      const s = boot(db);
      expect(s.sends.list()).toEqual([]);
      expect(s.refusalOf('a')?.canResume).toBe(true);
    });
  });
});
