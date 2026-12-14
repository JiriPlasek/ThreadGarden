import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CARRIED_NOTE,
  CRASHED_NOTE,
  EXPIRED_NOTE,
  GAVE_UP_NOTE,
  LATE_RUN_NOTE,
  Loops,
  MIN_GAP_MS,
  RESUME_GIVE_UP_MS,
  WAKE_LOOP_MAX_MS,
} from '../../src/chat/loops.js';
import { WAKE_GRACE_MS } from '../../src/chat/schedule.js';
import { realTimers } from '../../src/chat/live-session.js';
import { ServiceError } from '../../src/errors.js';
import { openDb, type Db } from '../../src/history/db.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Local time, so the cron expressions below match whatever the runner's zone. */
const T0 = new Date(2026, 11, 10, 12, 0, 0).getTime();
const LOOP = '/loop check CI';

/** When a service with loops last ran, as the database keeps it. */
let alive: number | undefined;

/** One run of the service over `db`, with chats that have a process or don't. */
const boot = (db: Db) => {
  const live = new Set<string>();
  const busy = new Set<string>();
  const limited = new Set<string>();
  const gone = new Set<string>();
  const archived = new Set<string>();
  /** When a chat's history was last written to. */
  const history = new Map<string, number>();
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
    archived: (id) => archived.has(id),
    historyAt: async (id) => history.get(id),
    alive: {
      get: () => alive,
      set: (at) => {
        alive = at;
      },
    },
    resume: async (id, wanted) => {
      await gates.get(id);
      const failure = failing.get(id);
      if (failure) throw failure;
      if (!wanted()) throw new Error('withdrawn');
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
    t: { own?: boolean; worked?: boolean; refused?: boolean; loginFailed?: boolean } = {},
  ) => {
    busy.delete(id);
    loops.turnEnded(id, {
      own: t.own ?? false,
      worked: t.worked ?? !(t.refused || t.loginFailed),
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
    archived,
    history,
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
    alive = undefined;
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

    it('after a sleep past its time the process still gets to run it', async () => {
      const r = boot(db);
      r.loops.start();
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      await pass(MIN);
      r.loops.tick();
      await pass(3 * HOUR);
      r.loops.tick();
      expect(r.loops.pending('a')).toBe(true);
      // The process runs it, so nothing is sent.
      r.fires('a');
      r.wake('a', Date.now() + 10 * MIN);
      r.ends('a');
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual([]);
      expect(r.loops.pending('a')).toBe(true);
    });

    it('after a sleep, one the process does not run is forgotten all the same', async () => {
      const r = boot(db);
      r.loops.start();
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      await pass(3 * HOUR);
      for (let i = 0; i <= WAKE_GRACE_MS / MIN; i++) {
        r.loops.tick();
        await pass(MIN);
      }
      expect(r.loops.pending('a')).toBe(false);
      expect(r.sent).toEqual([]);
    });

    it('a long turn leaves the process its time to run what came due meanwhile', async () => {
      const r = boot(db);
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      await pass(30 * MIN);
      r.ends('a', { own: true });
      r.loops.tick();
      expect(r.loops.pending('a')).toBe(true);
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
      await pass(MIN_GAP_MS);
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

    it('does not charge a retry if a team takes the chat before handoff', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, MIN);
      let release!: () => void;
      r.gates.set('a', new Promise((done) => (release = done)));
      await pass(9 * MIN);
      r.busy.add('a');
      r.failing.set('a', new ServiceError('TEAM_BUSY', 'Reserved'));
      release();
      await pass(0);
      expect(r.errors).toEqual([]);
      expect(db.raw.prepare('SELECT tries FROM chat_loops').get()).toMatchObject({ tries: 0 });
      r.busy.delete('a');
      r.failing.clear();
      r.loops.check();
      await pass(0);
      expect(r.sent).toEqual(['a: ' + LOOP]);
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
      // Nor is anything of it written again.
      expect(db.raw.prepare('SELECT * FROM chat_loops').all()).toEqual([]);
      expect(r.loops.pending('a')).toBe(false);
    });

    it('while its chat is being resumed: no process starts', async () => {
      let open = () => {};
      const r = await restart(
        (f) => f.wake('a', T0 + 10 * MIN),
        HOUR,
        (n) => n.gates.set('a', new Promise((done) => (open = done))),
      );
      r.loops.end('a');
      open();
      await pass(0);
      expect(r.live.has('a')).toBe(false);
      expect(r.notes).toEqual([]);
      expect(r.errors).toEqual([]);
      expect(r.loops.waiting()).toBe(false);
    });

    it('for a chat archived in a Threadgarden that knew no loops', async () => {
      const r = await restart(
        (f) => f.wake('a', T0 + 10 * MIN),
        HOUR,
        (n) => n.archived.add('a'),
      );
      expect(r.live.has('a')).toBe(false);
      expect(r.loops.pending('a')).toBe(false);
    });

    it('for a chat that went on elsewhere since', async () => {
      const r = await restart(
        (f) => f.wake('a', T0 + 10 * MIN),
        HOUR,
        (n) => n.history.set('a', T0 + 30 * MIN),
      );
      expect(r.live.has('a')).toBe(false);
      expect(r.sent).toEqual([]);
      expect(r.loops.pending('a')).toBe(false);
    });

    it("not for one whose process wrote its last lines as the service stopped, or that has this run's", async () => {
      const r = await restart(
        (f) => {
          f.wake('a', T0 + 10 * MIN);
          f.begin('b');
          f.wake('b', T0 + 10 * MIN);
        },
        HOUR,
        (n) => {
          n.history.set('a', T0 + MIN);
          n.history.set('b', Date.now() + 1000);
        },
      );
      expect(r.live).toEqual(new Set(['a', 'b']));
      expect(r.sent).toEqual([`a: ${LOOP}`, `b: ${LOOP}`]);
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

  describe('a scheduled prompt that was ended', () => {
    // Claude Code gives a resumed session its jobs back, ended or not.
    const check5 = { cron: '*/5 * * * *', nextAt: T0 + 5 * MIN - 15_000 };

    it('may not run in a later process of the chat, nor after a restart', async () => {
      const r = boot(db);
      r.begin('a');
      expect(r.loops.guards('a')).toBe(false);
      r.job('a', check5);
      expect(r.loops.mayRun('a', 'check')).toBe(true);
      r.loops.end('a');
      r.begin('a');
      expect(r.loops.guards('a')).toBe(true);
      expect(r.loops.mayRun('a', 'check')).toBe(false);
      expect(r.loops.pending('a')).toBe(false);
      r.loops.dispose();
      const next = boot(db);
      next.loops.start();
      await pass(0);
      expect(next.live.has('a')).toBe(false);
      next.begin('a');
      expect(next.loops.mayRun('a', 'check')).toBe(false);
      // Not this chat's, or not ended.
      expect(next.loops.mayRun('b', 'check')).toBe(true);
      expect(next.loops.mayRun('a', 'made in a terminal')).toBe(true);
    });

    it('leaves a new one in the same chat alone', async () => {
      const r = boot(db);
      r.begin('a');
      r.job('a', check5);
      r.loops.endAll();
      r.begin('a');
      r.job('a', { id: 'j2', cron: '0 * * * *', prompt: 'something else' });
      expect(r.loops.mayRun('a', 'something else')).toBe(true);
      expect(r.loops.mayRun('a', 'check')).toBe(false);
      expect(r.loops.pending('a')).toBe(true);
    });

    it('with the very same prompt as a new one adds no runs to it', async () => {
      const r = boot(db);
      r.begin('a');
      r.job('a', check5);
      r.loops.end('a');
      r.begin('a');
      const run = (): boolean => {
        const may = r.loops.mayRun('a', 'check');
        if (!may) return false;
        r.fires('a');
        return true;
      };
      // The new one runs at 2, 7, 12… minutes, the ended one at 5, 10, 15…
      r.job('a', { id: 'j2', cron: '*/5 * * * *', nextAt: T0 + 2 * MIN });
      r.ends('a', { own: true });
      const ran: number[] = [];
      for (let m = 0.5; m <= 20; m += 0.5) {
        await pass(MIN / 2);
        if (r.busy.has('a')) r.ends('a');
        if ((m % 5 === 2 || m % 5 === 0) && run()) ran.push(m);
      }
      expect(ran).toEqual([2, 7, 12, 17]);
    });

    it('is forgotten once Claude deletes it, or its time is over', async () => {
      const r = boot(db);
      r.begin('a');
      r.job('a', check5);
      r.job('a', { id: 'j2', cron: '0 15 * * *', recurring: false, prompt: 'at three' });
      r.loops.end('a');
      r.loops.changed('a', { kind: 'jobGone', id: 'j1' });
      expect(r.loops.mayRun('a', 'check')).toBe(true);
      expect(r.loops.mayRun('a', 'at three')).toBe(false);
      await pass(3 * DAY);
      expect(r.loops.guards('a')).toBe(false);
      boot(db);
      expect(db.raw.prepare('SELECT * FROM ended_jobs').all()).toEqual([]);
    });

    it("knows a mark by its being none of the chat's other prompts", () => {
      const r = boot(db);
      r.begin('a');
      r.job('a', { ...check5, prompt: '<<autonomous-loop>>' });
      r.loops.end('a');
      r.begin('a');
      r.job('a', { id: 'j2', cron: '0 * * * *', prompt: 'mine' });
      expect(r.loops.mayRun('a', '# Autonomous loop check')).toBe(false);
      expect(r.loops.mayRun('a', 'mine')).toBe(true);
    });

    it("goes on when it is durable: that one is the project's", () => {
      const r = boot(db);
      r.begin('a');
      r.job('a', { ...check5, durable: true });
      r.loops.end('a');
      expect(r.loops.mayRun('a', 'check')).toBe(true);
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

    it('preserves a loop when a team holds its chat past the retry window', async () => {
      const r = await restart(
        (f) => f.wake('a', T0 + 10 * MIN),
        HOUR,
        (n) => n.failing.set('a', new ServiceError('TEAM_BUSY', 'Reserved')),
      );
      await pass(RESUME_GIVE_UP_MS);
      r.loops.tick();
      await pass(0);
      expect(r.loops.waiting()).toBe(true);
      expect(r.errors).toEqual([]);
      r.failing.clear();
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual(['a: ' + LOOP]);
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

  describe('a sign-in that fails in one chat only', () => {
    /** Chat a's wake-up failed on the sign-in; another chat's turn worked since. */
    const failed = async () => {
      const r = boot(db);
      r.loops.start();
      r.begin('a');
      r.wake('a', T0 + 10 * MIN);
      r.ends('a', { own: true });
      await pass(10 * MIN);
      r.fires('a');
      r.ends('a', { loginFailed: true });
      return r;
    };

    it('holds the run until its process restarts', async () => {
      const r = await failed();
      for (let i = 0; i < 30; i++) {
        r.loops.tick();
        await pass(MIN);
      }
      expect(r.sent).toEqual([]);
      // Nothing to keep the process, or the machine, for.
      expect(r.loops.pending('a')).toBe(false);
      r.begin('a');
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });

    it('or until a turn of it worked', async () => {
      const r = await failed();
      // `/effort` asks no one.
      r.ends('a', { own: true, worked: false, loginFailed: true });
      await pass(5 * MIN);
      expect(r.sent).toEqual([]);
      r.ends('a', { own: true });
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });

    it('gives up after three runs that failed on it', async () => {
      const r = await failed();
      for (let i = 0; i < 5; i++) {
        r.begin('a');
        await pass(MIN_GAP_MS);
        if (r.busy.has('a')) r.ends('a', { own: true, loginFailed: true });
      }
      expect(r.sent).toHaveLength(3);
      expect(r.notes.at(-1)).toBe(`a: ${GAVE_UP_NOTE}`);
    });

    it('a reclaimed chat comes back for its loop once it is signed in', async () => {
      const r = await failed();
      r.state.signedOut = true;
      r.live.delete('a');
      r.loops.tick();
      await pass(MIN);
      expect(r.live.has('a')).toBe(false);
      expect(r.loops.waiting()).toBe(false);
      r.state.signedOut = false;
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
    });
  });

  it('a machine that is signed out is not kept on for a loop', () => {
    const r = boot(db);
    r.begin('a');
    r.wake('a', T0 + 10 * MIN);
    r.job('a', { cron: '0 * * * *' });
    expect(r.loops.pending('a')).toBe(true);
    r.state.signedOut = true;
    expect(r.loops.pending('a')).toBe(false);
    // Nor for a timer only the process knows.
    expect(r.loops.pending('b', true)).toBe(false);
    r.state.signedOut = false;
    expect(r.loops.pending('b', true)).toBe(true);
  });

  it('never sends two prompts to a chat within a minute', async () => {
    const r = await restart((f) => {
      for (let i = 0; i < 4; i++)
        f.job('a', { id: `j${i}`, cron: '0 * * * *', prompt: `p${i}`, nextAt: T0 + HOUR });
    }, HOUR);
    const at: number[] = [];
    for (let s = 0; s < 240; s++) {
      if (r.busy.has('a')) {
        at.push(Date.now());
        r.ends('a', { own: true });
      }
      await pass(1000);
    }
    expect(r.sent).toHaveLength(4);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(MIN);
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
      await pass(MIN_GAP_MS);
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

    it('a command that asks no one leaves a cancelled run to be switched on again', async () => {
      const r = await cut();
      r.loops.limitOff('a');
      r.ends('a', { own: true, worked: false });
      r.loops.limitOn('a');
      expect(r.loops.promptAfterLimit('a')).toBe(LOOP);
    });

    it('after Cancel, a restart before the reset neither resumes the chat nor says it goes on', async () => {
      const first = await cut();
      first.loops.limitOff('a');
      first.loops.dispose();
      const r = boot(db);
      r.limited.add('a');
      r.loops.start();
      await pass(0);
      expect(r.live.has('a')).toBe(false);
      expect(r.notes).toEqual([]);
      r.limited.clear();
      r.loops.tick();
      await pass(HOUR);
      expect(r.live.has('a')).toBe(false);
      expect(r.sent).toEqual([]);
    });

    it('runs by itself once the automatic message failed and the reset is past', async () => {
      const r = await cut();
      r.busy.add('a');
      r.loops.handedOver('a', LOOP);
      // The process died before Claude answered, or the chat was open elsewhere.
      r.busy.delete('a');
      r.live.delete('a');
      r.loops.crashed('a');
      r.limited.clear();
      await pass(MIN);
      r.loops.tick();
      await pass(0);
      expect(r.sent).toEqual([`a: ${LOOP}`]);
      expect(r.notes[0]).toBe(`a: ${CRASHED_NOTE}`);
    });

    it('a prompt on the way when the limit comes is withdrawn', async () => {
      const r = await restart((f) => {
        f.wake('a', T0 + 10 * MIN);
        f.ends('a', { own: true });
      }, MIN);
      let open = () => {};
      r.gates.set('a', new Promise((done) => (open = done)));
      await pass(9 * MIN);
      r.limited.add('a');
      open();
      await pass(0);
      expect(r.sent).toEqual([]);
      expect(r.errors).toEqual([]);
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
