import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CARRIED_NOTE,
  CRASHED_NOTE,
  EXPIRED_NOTE,
  GAVE_UP_NOTE,
  LATE_RUN_NOTE,
  Loops,
  RESUME_GIVE_UP_MS,
  WAKE_LOOP_MAX_MS,
} from '../../src/chat/loops.js';
import { WAKE_GRACE_MS } from '../../src/chat/schedule.js';
import { realTimers } from '../../src/chat/live-session.js';
import { openDb, type Db } from '../../src/history/db.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Local time, so the cron expressions below match whatever the runner's zone. */
const T0 = new Date(2026, 11, 10, 12, 0, 0).getTime();
const LOOP = '/loop check CI';

/** One run of the service over `db`, with chats that have a process or don't. */
const boot = (db: Db) => {
  const live = new Set<string>();
  const busy = new Set<string>();
  const limited = new Set<string>();
  const gone = new Set<string>();
  const failing = new Map<string, Error>();
  const gates = new Map<string, Promise<void>>();
  const sent: string[] = [];
  const notes: string[] = [];
  const errors: unknown[] = [];
  const state = { signedOut: false };
  const loops: Loops = new Loops({
    raw: db.raw,
    now: () => Date.now(),
    timers: realTimers,
    live: (id) => live.has(id),
    free: (id) => live.has(id) && !busy.has(id),
    limited: (id) => limited.has(id),
    signedOut: () => state.signedOut,
    gone: (id) => gone.has(id),
    resume: async (id) => {
      await gates.get(id);
      const failure = failing.get(id);
      if (failure) throw failure;
      begin(id);
    },
    send: async (id, text, wanted) => {
      await gates.get(id);
      const failure = failing.get(id);
      if (failure) throw failure;
      if (!wanted()) throw new Error('withdrawn');
      busy.add(id);
      sent.push(`${id}: ${text}`);
    },
    note: (id, text) => notes.push(`${id}: ${text}`),
    onError: (err) => errors.push(err),
  });
  /** A process of the chat starts. */
  const begin = (id: string) => {
    live.add(id);
    loops.started(id);
  };
  /** A wake-up or job of the process starts a turn. */
  const fires = (id: string) => busy.add(id);
  const ends = (
    id: string,
    t: { own?: boolean; refused?: boolean; loginFailed?: boolean } = {},
  ) => {
    busy.delete(id);
    loops.turnEnded(id, {
      own: t.own ?? false,
      refused: t.refused ?? false,
      loginFailed: t.loginFailed ?? false,
    });
  };
  /** The user's turn in which the model schedules the next wake-up. */
  const wake = (id: string, at: number, prompt = LOOP) =>
    loops.changed(id, { kind: 'wake', prompt, at });
  const job = (
    id: string,
    j: { id?: string; cron: string; recurring?: boolean; nextAt?: number; durable?: boolean } & {
      prompt?: string;
      maxAgeMs?: number;
    },
  ) =>
    loops.changed(id, {
      kind: 'job',
      id: 'j1',
      prompt: 'check',
      recurring: true,
      durable: false,
      ...j,
    });
  return {
    loops,
    live,
    busy,
    limited,
    gone,
    failing,
    gates,
    sent,
    notes,
    errors,
    state,
    begin,
    fires,
    ends,
    wake,
    job,
  };
};

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('Loops', () => {
  let db: Db;
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
    db = openDb(':memory:');
  });
  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  /** A run in which `set` happened in chat a's live process, then a new one over the same data. */
  const restart = async (
    set: (r: ReturnType<typeof boot>) => void | Promise<void>,
    downMs: number,
    before?: (r: ReturnType<typeof boot>) => void,
  ) => {
    const first = boot(db);
    first.loops.start();
    first.begin('a');
    await set(first);
    first.loops.dispose();
    await pass(downMs);
    const next = boot(db);
    before?.(next);
    next.loops.start();
    await pass(0);
    return next;
  };

  describe('in its own process', () => {
    it("leaves the process's wake-ups and jobs to it", async () => {
      const r = boot(db);
      r.loops.start();
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.job('a', { cron: '*/10 * * * *', nextAt: T0 + 12 * MIN });
      r.ends('a', { own: true });
      expect(r.loops.pending('a')).toBe(true);
      await pass(11 * MIN);
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual([]);
    });

    it('a wake-up whose turn schedules no other ends the loop', async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      await pass(10 * MIN);
      r.fires('a');
      r.ends('a');
      expect(r.loops.pending('a')).toBe(false);
    });

    it('a run that sets the next wake-up a minute ahead goes on', async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      await pass(10 * MIN);
      r.fires('a');
      r.wake('a', Date.now() + MIN);
      r.ends('a');
      expect(r.loops.pending('a')).toBe(true);
      await pass(MIN);
      r.fires('a');
      r.ends('a');
      expect(r.loops.pending('a')).toBe(false);
    });

    it('a turn of the user that runs past the wake-up does not end it', async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      await pass(12 * MIN);
      r.ends('a', { own: true });
      expect(r.loops.pending('a')).toBe(true);
    });

    it('forgets a wake-up and a one-shot job that never came', async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.job('a', { cron: '10 12 * * *', recurring: false, nextAt: T0 + 10 * MIN });
      await pass(10 * MIN + WAKE_GRACE_MS);
      r.loops.tick();
      expect(r.loops.pending('a')).toBe(false);
    });

    it('the model stops a loop and a job', () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.job('a', { cron: '* * * * *' });
      r.loops.changed('a', { kind: 'wakeStopped' });
      expect(r.loops.pending('a')).toBe(true);
      r.loops.changed('a', { kind: 'jobGone', id: 'j1' });
      expect(r.loops.pending('a')).toBe(false);
    });
  });

  describe('a self-paced loop after a restart', () => {
    it('resumes the chat, waits for the wake-up and sends its prompt once', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, 2 * MIN);
      expect(r.live.has('a')).toBe(true);
      expect(r.notes).toEqual([`a: ${CARRIED_NOTE}`]);
      expect(r.loops.pending('a')).toBe(true);
      await pass(8 * MIN - 1);
      expect(r.sent).toEqual([]);
      await pass(1);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
      // The process holds the next one itself.
      r.wake('a', Date.now() + 10 * MIN);
      r.ends('a', { own: true });
      await pass(10 * MIN);
      r.fires('a');
      r.wake('a', Date.now() + 10 * MIN);
      r.ends('a');
      r.loops.tick();
      await pass(0);
      expect(r.sent).toHaveLength(1);
      expect(r.loops.pending('a')).toBe(true);
      expect(r.notes).toHaveLength(1);
    });

    it('a missed wake-up goes out at the start, once, and says so', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, 3 * HOUR);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
      expect(r.notes).toEqual([`a: ${CARRIED_NOTE}`, `a: ${LATE_RUN_NOTE}`]);
      r.ends('a', { own: true });
      // It scheduled no other: the loop is over.
      expect(r.loops.pending('a')).toBe(false);
      await pass(HOUR);
      expect(r.sent).toHaveLength(1);
    });

    it('a run the stop cut off runs again', async () => {
      const r = await restart(async (f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
        await pass(10 * MIN);
        f.fires('a');
      }, MIN);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });

    it('a run that had scheduled the next wake-up before the stop waits for that', async () => {
      const r = await restart(async (f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
        await pass(10 * MIN);
        f.fires('a');
        f.wake('a', T0 + 30 * MIN);
      }, MIN);
      expect(r.sent).toEqual([]);
      await pass(19 * MIN);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });

    it('a carried-on prompt that was out when the service stopped goes out again', async () => {
      const first = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, HOUR);
      expect(first.sent).toHaveLength(1);
      first.loops.dispose();
      const next = boot(db);
      next.loops.start();
      await pass(0);
      expect(next.sent).toEqual([`a: ${LOOP}`]);
    });

    it('gives up on a loop whose runs never get to their end', async () => {
      let r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, HOUR);
      for (let i = 0; i < 2; i++) {
        r.loops.dispose();
        r = boot(db);
        r.loops.start();
        await pass(0);
        expect(r.sent).toHaveLength(1);
      }
      r.loops.dispose();
      r = boot(db);
      r.loops.start();
      await pass(0);
      expect(r.sent).toEqual([]);
      expect(r.notes).toContain(`a: ${GAVE_UP_NOTE}`);
      expect(r.loops.pending('a')).toBe(false);
    });

    it('the bare /loop goes out for the marks Claude Code only knows from its own timers', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN, '<<autonomous-loop-dynamic>>');
        f.ends('a', { own: true });
      }, HOUR);
      expect(r.sent).toEqual(['a: /loop']);
    });

    it("waits for the user's turn to end", async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, MIN);
      await pass(8 * MIN);
      r.busy.add('a');
      await pass(5 * MIN);
      expect(r.sent).toEqual([]);
      r.ends('a', { own: true });
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });

    it("Stop in the user's own turn leaves an overdue wake-up alone", async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, MIN);
      r.busy.add('a');
      await pass(10 * MIN);
      r.loops.limitOff('a');
      r.ends('a', { own: true });
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });

    it('a new loop of the process takes the place of the carried one', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, MIN);
      r.wake('a', T0 + 40 * MIN, '/loop something else');
      r.ends('a', { own: true });
      await pass(20 * MIN);
      expect(r.sent).toEqual([]);
    });

    it('ends when it is too old, and says so', async () => {
      const r = await restart(async (f) => {
        f.wake('a', T0 + 10 * MIN);
        // The same loop all along: its age counts from the first wake-up.
        await pass(WAKE_LOOP_MAX_MS - 5 * MIN);
        f.wake('a', T0 + WAKE_LOOP_MAX_MS + 5 * MIN);
        f.ends('a');
      }, MIN);
      await pass(10 * MIN);
      expect(r.sent).toEqual([]);
      expect(r.notes).toContain(`a: ${EXPIRED_NOTE}`);
      expect(r.loops.pending('a')).toBe(false);
    });
  });

  describe('scheduled prompts after a restart', () => {
    const hourly = { cron: '0 * * * *', nextAt: T0 + HOUR };

    it('a job that missed nothing only needs its process', async () => {
      const r = await restart((f) => f.job('a', hourly), 10 * MIN);
      expect(r.live.has('a')).toBe(true);
      expect(r.loops.pending('a')).toBe(true);
      await pass(3 * HOUR);
      expect(r.sent).toEqual([]);
    });

    it('missed runs go out once, not once each', async () => {
      const r = await restart((f) => f.job('a', hourly), 5 * HOUR + 10 * MIN);
      expect(r.sent).toEqual(['a: check']);
      r.ends('a', { own: true });
      r.loops.tick();
      await pass(30 * MIN);
      expect(r.sent).toHaveLength(1);
      expect(r.loops.pending('a')).toBe(true);
    });

    it('a run that ended before the stop is not missed', async () => {
      const r = await restart(async (f) => {
        f.job('a', hourly);
        await pass(HOUR);
        f.fires('a');
        await pass(MIN);
        f.ends('a');
      }, 10 * MIN);
      expect(r.sent).toEqual([]);
    });

    it('a run the stop cut off goes out again', async () => {
      const r = await restart(async (f) => {
        f.job('a', hourly);
        await pass(HOUR);
        f.fires('a');
      }, MIN);
      expect(r.sent).toEqual(['a: check']);
    });

    it('knows that Claude Code runs a job some minutes late', async () => {
      // Due at 13:00, run at 13:20. After a stop in between Claude Code skips to the next hour.
      const late = { cron: '0 * * * *', nextAt: T0 + HOUR + 20 * MIN };
      const cut = await restart(async (f) => {
        f.job('a', late);
        await pass(HOUR + 10 * MIN);
      }, MIN);
      expect(cut.sent).toEqual(['a: check']);
      cut.ends('a', { own: true });
      cut.loops.dispose();
      // That run stands for 13:00.
      const next = boot(db);
      next.loops.start();
      await pass(0);
      expect(next.sent).toEqual([]);
    });

    it('a job every 5 minutes, which runs early, needs a whole gap to have missed one', async () => {
      const every5 = { cron: '*/5 * * * *', nextAt: T0 + 5 * MIN - 15_000 };
      const quick = await restart(async (f) => {
        f.job('a', every5);
        await pass(5 * MIN - 15_000);
        f.fires('a');
        f.ends('a');
      }, MIN);
      expect(quick.sent).toEqual([]);
      quick.loops.dispose();
      await pass(5 * MIN);
      const next = boot(db);
      next.loops.start();
      await pass(0);
      expect(next.sent).toEqual(['a: check']);
    });

    it("the job's own next run takes the place of a missed one still waiting", async () => {
      const r = await restart(
        (f) => f.job('a', hourly),
        HOUR + 30 * MIN,
        (n) => n.busy.add('a'),
      );
      await pass(31 * MIN);
      r.ends('a', { own: true });
      await pass(0);
      expect(r.sent).toEqual([]);
    });

    it('a one-shot whose time passed goes out once; one still ahead is left to Claude Code', async () => {
      const r = await restart((f) => {
        f.job('a', { id: 'j1', cron: '30 12 * * *', recurring: false, nextAt: T0 + 30 * MIN });
        f.job('a', {
          id: 'j2',
          cron: '0 15 * * *',
          recurring: false,
          nextAt: T0 + 3 * HOUR,
          prompt: 'later',
        });
      }, HOUR);
      expect(r.sent).toEqual(['a: check']);
      r.ends('a', { own: true });
      await pass(2 * HOUR);
      expect(r.sent).toHaveLength(1);
      r.fires('a');
      r.ends('a');
      expect(r.loops.pending('a')).toBe(false);
    });

    it('two missed prompts go out one after the other', async () => {
      const r = await restart((f) => {
        f.job('a', { ...hourly, id: 'j1', prompt: 'one' });
        f.job('a', { ...hourly, id: 'j2', prompt: 'two' });
      }, HOUR);
      expect(r.sent).toEqual(['a: one']);
      r.ends('a', { own: true });
      await pass(0);
      expect(r.sent).toEqual(['a: one', 'a: two']);
    });

    it("keeps a job's expiry from when it was created", async () => {
      const r = await restart((f) => f.job('a', hourly), 7 * DAY);
      expect(r.sent).toEqual([]);
      expect(r.live.has('a')).toBe(false);
      const longer = boot(db);
      longer.begin('b');
      longer.job('b', { cron: '0 * * * *', maxAgeMs: 30 * DAY });
      await pass(8 * DAY);
      expect(longer.loops.pending('b')).toBe(true);
      await pass(22 * DAY);
      expect(longer.loops.pending('b')).toBe(false);
    });

    it('never sends a durable job, nor a mark: Claude Code runs those itself', async () => {
      const r = await restart((f) => {
        f.job('a', { ...hourly, id: 'j1', durable: true });
        f.job('a', { ...hourly, id: 'j2', prompt: '<<autonomous-loop>>' });
      }, 3 * HOUR);
      expect(r.live.has('a')).toBe(true);
      expect(r.sent).toEqual([]);
    });
  });

  describe('ends', () => {
    it('with the chat, and nothing is left for the next start', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.job('a', { cron: '* * * * *' });
        f.loops.end('a');
      }, HOUR);
      expect(r.live.has('a')).toBe(false);
      expect(r.sent).toEqual([]);
    });

    it('with all work', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.begin('b');
        f.wake('b', T0 + 10 * MIN);
        f.loops.endAll();
      }, HOUR);
      expect(r.live.size).toBe(0);
    });

    it('while its prompt is on the way: it is withdrawn', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, MIN);
      let open = () => {};
      r.gates.set('a', new Promise((done) => (open = done)));
      await pass(9 * MIN);
      r.loops.end('a');
      open();
      await pass(0);
      expect(r.sent).toEqual([]);
      expect(r.errors).toEqual([]);
    });

    it('for a chat that moved away or is gone', async () => {
      const r = await restart(
        (f) => f.wake('a', T0 + 10 * MIN),
        HOUR,
        (n) => n.gone.add('a'),
      );
      expect(r.live.has('a')).toBe(false);
      expect(r.loops.pending('a')).toBe(false);
    });
  });

  describe('a chat that cannot be resumed', () => {
    it('is tried again every minute, for a while', async () => {
      const r = await restart(
        (f) => f.wake('a', T0 + 10 * MIN),
        HOUR,
        (n) => n.failing.set('a', new Error('open in a terminal')),
      );
      expect(r.live.has('a')).toBe(false);
      expect(r.loops.waiting()).toBe(true);
      r.failing.clear();
      await pass(MIN);
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
      expect(r.loops.waiting()).toBe(false);
    });

    it('is given up in the end', async () => {
      const r = await restart(
        (f) => f.wake('a', T0 + 10 * MIN),
        HOUR,
        (n) => n.failing.set('a', new Error('open in a terminal')),
      );
      await pass(RESUME_GIVE_UP_MS);
      r.loops.tick();
      await pass(0);
      expect(r.loops.waiting()).toBe(false);
      r.failing.clear();
      r.loops.tick();
      await pass(0);
      expect(r.live.has('a')).toBe(false);
    });
  });

  it("a chat's process that died is started again, at most three times in a row", async () => {
    const r = boot(db);
    r.begin('a');
    r.wake('a', T0 + 10 * MIN);
    r.ends('a', { own: true });
    for (let i = 0; i < 2; i++) {
      r.live.delete('a');
      r.loops.crashed('a');
      expect(r.live.has('a')).toBe(false);
      r.loops.tick();
      await pass(0);
      expect(r.live.has('a')).toBe(true);
    }
    expect(r.notes).toEqual([`a: ${CRASHED_NOTE}`, `a: ${CRASHED_NOTE}`]);
    r.live.delete('a');
    r.loops.crashed('a');
    r.loops.tick();
    await pass(0);
    expect(r.live.has('a')).toBe(false);
    expect(r.notes.at(-1)).toBe(`a: ${GAVE_UP_NOTE}`);
  });

  describe('signed out', () => {
    it('a restart of the process alone keeps the wake-up', async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      r.begin('a');
      await pass(10 * MIN);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
      expect(r.notes).toEqual([]);
    });

    it('a run that failed on the sign-in runs once after it', async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      await pass(10 * MIN);
      r.state.signedOut = true;
      r.fires('a');
      r.ends('a', { loginFailed: true });
      await pass(HOUR);
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual([]);
      r.state.signedOut = false;
      r.begin('a');
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });
  });

  describe('a usage limit', () => {
    /** A wake-up's turn that the limit refuses. */
    const cut = async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      await pass(10 * MIN);
      r.fires('a');
      r.limited.add('a');
      r.ends('a', { refused: true });
      return r;
    };

    it("gives the automatic message the loop's prompt, and leaves the run to it", async () => {
      const r = await cut();
      expect(r.loops.promptAfterLimit('a')).toBe(LOOP);
      // Waiting for a reset keeps neither the process nor the machine.
      expect(r.loops.pending('a')).toBe(false);
      await pass(HOUR);
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual([]);
      // The automatic message went out.
      r.busy.add('a');
      r.loops.handedOver('a', LOOP);
      r.limited.clear();
      r.wake('a', Date.now() + 10 * MIN);
      r.ends('a', { own: true });
      expect(r.loops.promptAfterLimit('a')).toBeUndefined();
      r.loops.tick();
      await pass(5 * MIN);
      expect(r.sent).toEqual([]);
      expect(r.loops.pending('a')).toBe(true);
    });

    it('a loop that ends in the run after the reset is over', async () => {
      const r = await cut();
      r.busy.add('a');
      r.loops.handedOver('a', LOOP);
      r.limited.clear();
      r.ends('a', { own: true });
      r.loops.tick();
      await pass(HOUR);
      expect(r.sent).toEqual([]);
      expect(r.loops.pending('a')).toBe(false);
    });

    it("runs after the user's own message when that was cut off too", async () => {
      const r = await cut();
      r.ends('a', { own: true, refused: true });
      // Their message comes first: "Continue from where you left off."
      expect(r.loops.promptAfterLimit('a')).toBeUndefined();
      r.busy.add('a');
      r.loops.handedOver('a', 'Continue from where you left off.');
      r.limited.clear();
      r.ends('a', { own: true });
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });

    it('Cancel holds it, Continue at reset brings it back', async () => {
      const r = await cut();
      r.loops.limitOff('a');
      expect(r.loops.promptAfterLimit('a')).toBeUndefined();
      r.loops.limitOn('a');
      expect(r.loops.promptAfterLimit('a')).toBe(LOOP);
      r.loops.limitOff('a');
      r.limited.clear();
      r.loops.tick();
      await pass(HOUR);
      expect(r.sent).toEqual([]);
      // The chat went on without it: over for good.
      r.ends('a', { own: true });
      r.loops.limitOn('a');
      await pass(0);
      expect(r.sent).toEqual([]);
    });

    it('Cancel leaves a wake-up that is still ahead alone', async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true, refused: true });
      r.loops.limitOff('a');
      expect(r.loops.pending('a')).toBe(true);
    });

    it('survives a restart while it waits, and runs once', async () => {
      const first = await cut();
      first.loops.dispose();
      const r = boot(db);
      r.limited.add('a');
      r.loops.start();
      await pass(0);
      expect(r.loops.promptAfterLimit('a')).toBe(LOOP);
      expect(r.sent).toEqual([]);
      r.limited.clear();
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });
  });
});
