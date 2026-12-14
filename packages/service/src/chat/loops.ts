/**
 * Loops that outlive their process (design:
 * `docs/superpowers/specs/2026-12-10-loops-survive-design.md`). Claude Code
 * keeps a chat's wake-up (`ScheduleWakeup`, a `/loop` that paces itself) and
 * its scheduled prompts (`CronCreate`) in the chat's process. This keeps them
 * in `chat_loops` too, and carries them on in a new process.
 *
 * Who runs what, so that nothing runs twice:
 * - A timer is run by the process it was made in, while that lives.
 * - A resumed process gets its scheduled prompts back from Claude Code, except
 *   the runs missed meanwhile: of those, this sends one.
 * - It does not get its wake-up back: this waits for its time and sends the
 *   prompt, which re-enters the loop; the next wake-up is the process's again.
 * - A `durable` job is in the project's folder, and Claude Code runs it.
 *
 * A run counts as done when its turn ends. One the stop cut off is still due,
 * and runs again (`MAX_TRIES` in a row). A wake-up whose turn a usage limit
 * refused is left to the chat's automatic message (`AutoResumes`), which then
 * says the loop's prompt; one that failed on the sign-in waits for that.
 *
 * Claude Code gives a resumed session its scheduled prompts back whoever ended
 * the chat, and nothing but a turn of Claude's deletes one. So the ones that
 * ended with their chat are kept (`ended_jobs`), and `mayRun` refuses them when
 * the process asks, before anything reaches the model.
 */
import type { DatabaseSync } from 'node:sqlite';
import { ServiceError } from '../errors.js';
import { nextCron } from './cron.js';
import type { Timers } from './live-session.js';
import { CRON_MAX_MS, WAKE_GRACE_MS, type ScheduleChange } from './schedule.js';

/** Claude Code ends a loop that paces itself 30 days after it started. */
export const WAKE_LOOP_MAX_MS = 30 * 24 * 60 * 60_000;
/** How long a chat that can't be resumed (open in a terminal, say) is tried again. */
export const RESUME_GIVE_UP_MS = 10 * 60_000;
/** Runs cut off, or processes lost, in a row before a loop is given up. */
export const MAX_TRIES = 3;
/** At least this long between two prompts sent to one chat, whatever made the second one due. */
export const MIN_GAP_MS = 60_000;
/** Ticks come every minute; after a longer gap the machine slept, and its processes did too. */
const SLEPT_MS = 2 * 60_000;
/** A process can write a little more after the service stopped, or was last known to run. */
const HISTORY_SLACK_MS = 5 * 60_000;
/** How exactly the time this service last ran is kept. */
const ALIVE_STEP_MS = 30_000;
/** An ended job is remembered this long past its last possible run. */
const ENDED_KEEP_MS = 24 * 60 * 60_000;

export const CARRIED_NOTE = "Threadgarden restarted. This chat's loop goes on.";
export const CRASHED_NOTE = "This chat's process was started again. Its loop goes on.";
export const LATE_RUN_NOTE =
  "The loop missed a run, or was cut off in one, while this chat wasn't running. It runs now.";
export const GAVE_UP_NOTE =
  'The loop was cut off 3 times in a row, so it ended. Start /loop again if you need it.';
export const EXPIRED_NOTE =
  'The loop ended: it started 30 days ago. Start /loop again if you need it.';

/** The one wake-up of a chat; jobs have ids of their own. */
const WAKE = 'wake';
/** Claude Code may run a wake-up due at :00 or :30 up to 90 seconds early. */
const EARLY_MS = 95_000;
/** What `/loop 5m` makes: it runs 4:45 after the run before, not on the clock. */
const EVERY_5 = '*/5 * * * *';
const EVERY_5_MS = 5 * 60_000;
/** Two runs of it are never closer than this. */
const EVERY_5_MIN_MS = 4 * 60_000;

type Row = {
  session_id: string;
  id: string;
  kind: 'wake' | 'once' | 'repeat';
  prompt: string;
  cron: string | null;
  /** When it runs; for a repeating job, the next time on its schedule. */
  due_at: number;
  durable: number;
  expires_at: number;
  /** Runs sent, and processes lost, since a turn last worked. */
  tries: number;
  /** 1: a usage limit refused the wake-up's turn, the chat's last. */
  cut: number;
  /** 1: the user doesn't want it to go on at the limit's reset. */
  paused: number;
};

type Chat = {
  rows: Map<string, Row>;
  /** The wake-up is this class's to run: no process holds it. */
  carried: boolean;
  /** The process set the wake-up in the turn that still runs. */
  fresh: boolean;
  /** Jobs that missed a run. */
  owed: Set<string>;
  /** When the current process started. */
  startedAt: number;
  /** The row whose prompt is out, until its turn ends. */
  out: string | undefined;
  sending: boolean;
  /** The last run failed on the sign-in, not because nothing ran it. */
  loginFailed: boolean;
  /** This process failed on the sign-in, whatever other chats do: it gets no prompt. */
  held: boolean;
  /** When a prompt was last sent by itself. */
  askedAt: number;
  /** When a turn last ended. */
  endedAt: number;
  /** When `mayRun` last let a job run, where an ended one has the same prompt. */
  ranAt: Map<string, number>;
};

type EndedJob = { prompt: string; until: number };

export type TurnEnd = {
  /** A message sent by Threadgarden started the turn, not a timer or a finished task. */
  own: boolean;
  /** Claude answered, and nothing failed: not an error, nor a command like `/effort`. */
  worked: boolean;
  /** By a usage limit, not the API's own rate limit. */
  refused: boolean;
  loginFailed: boolean;
};

export type LoopsDeps = {
  raw: DatabaseSync;
  now: () => number;
  timers: Pick<Timers, 'setTimeout' | 'clearTimeout'>;
  /** The chat has a process. */
  live: (sessionId: string) => boolean;
  /** It is between turns, with nothing open: a message would start a turn at once. */
  free: (sessionId: string) => boolean;
  /** A usage limit holds the chat, or its automatic message is about to continue it. */
  limited: (sessionId: string) => boolean;
  /** This machine's Claude sign-in is missing or expired. */
  signedOut: () => boolean;
  /** Moved to another machine, or unknown here. */
  gone: (sessionId: string) => boolean;
  archived: (sessionId: string) => boolean;
  /** When the chat's history was last written to. */
  historyAt: (sessionId: string) => Promise<number | undefined>;
  /** When a service that knows loops, and had some, last ran (kept in the database). */
  alive: { get: () => number | undefined; set: (at: number) => void };
  /**
   * Starts the chat's process without a message (which calls `started`).
   * `wanted` is asked just before: false, and none starts.
   */
  resume: (sessionId: string, wanted: () => boolean) => Promise<unknown>;
  /** `wanted` is asked just before the hand-over: false withdraws the prompt. */
  send: (sessionId: string, text: string, wanted: () => boolean) => Promise<unknown>;
  /** A line of Threadgarden's own in the chat. */
  note: (sessionId: string, text: string) => void;
  onError: (err: unknown, context: string) => void;
};

/**
 * Claude Code turns a mark like `<<autonomous-loop-dynamic>>` into the loop's
 * instructions only when its own timer fires; sent as a message it stays text.
 */
const isMark = (prompt: string): boolean => /^<<.+>>$/.test(prompt.trim());
/** What re-enters a wake-up's loop: for a mark, the `/loop` without a prompt it came from. */
const wakeText = (r: Row): string => (isMark(r.prompt) ? '/loop' : r.prompt);

export class Loops {
  private readonly chats = new Map<string, Chat>();
  /** Chats whose process has to come back, since when, and what to say then. */
  private readonly resuming = new Map<string, { since: number; note: string }>();
  private resumeRun: Promise<void> | undefined;
  private timer: unknown = undefined;
  private disposed = false;
  /** Claude Code says which messages a turn answered (so a turn without any is a timer's). */
  private tellsOwn = false;
  /** By chat and id. */
  private readonly ended = new Map<string, Map<string, EndedJob>>();
  /** Chats that may have gone on elsewhere while this service wasn't running. */
  private readonly unsure = new Set<string>();
  private lastTick: number | undefined;
  /** When the machine last woke from sleep. */
  private wokeAt = Number.NEGATIVE_INFINITY;
  private aliveAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly deps: LoopsDeps) {
    deps.raw.prepare('DELETE FROM ended_jobs WHERE until <= ?').run(deps.now());
    const ended = deps.raw.prepare('SELECT * FROM ended_jobs').all() as (EndedJob & {
      session_id: string;
      id: string;
    })[];
    for (const { session_id, id, prompt, until } of ended)
      this.endedOf(session_id).set(id, { prompt, until });
    const rows = deps.raw.prepare('SELECT * FROM chat_loops ORDER BY rowid').all() as Row[];
    for (const r of rows) this.chat(r.session_id).rows.set(r.id, r);
  }

  /**
   * At service start, once the chats a usage limit holds are known: the chats
   * with a loop to wait for resume, except those that were archived or went on
   * elsewhere meanwhile (a terminal, an older Threadgarden).
   */
  start(): void {
    const now = this.deps.now();
    this.lastTick = now;
    const before = this.deps.alive.get();
    for (const [id, c] of [...this.chats]) {
      this.prune(id, c);
      if (c.rows.size === 0) continue;
      if (this.deps.gone(id) || this.deps.archived(id)) this.end(id);
      else if (this.triesOf(c) >= MAX_TRIES) this.giveUp(id);
      else {
        if (before !== undefined) this.unsure.add(id);
        if (!this.deps.live(id) && this.pending(id))
          this.resuming.set(id, { since: now, note: CARRIED_NOTE });
      }
    }
    this.keepAlive();
    this.resumeAll(before === undefined ? undefined : () => this.settleUnsure(before, now));
  }

  /** Ends the loops of chats whose history has something this service didn't do. */
  private async settleUnsure(before: number, startedAt: number): Promise<void> {
    await Promise.all(
      [...this.unsure].map(async (id) => {
        const at = await this.deps.historyAt(id).catch((err: unknown) => {
          this.deps.onError(err, `loop of ${id}`);
          return undefined;
        });
        if (this.disposed) return;
        // Not what this run wrote: the user may have sent a message already.
        if (at !== undefined && at > before + HISTORY_SLACK_MS && at < startedAt) this.end(id);
        this.unsure.delete(id);
      }),
    );
  }

  dispose(): void {
    if (!this.disposed) this.keepAlive();
    this.disposed = true;
    this.disarm();
  }

  /** Notes that this service runs, for its next start; only worth it with loops. */
  private keepAlive(): void {
    if (![...this.chats.values()].some((c) => c.rows.size > 0)) return;
    this.aliveAt = this.deps.now();
    this.deps.alive.set(this.aliveAt);
  }

  // ── what the chats' processes tell ───────────────────────────────────────

  /** The model set or ended a timer in the chat's process. */
  changed(sessionId: string, change: ScheduleChange): void {
    if (this.disposed) return;
    const now = this.deps.now();
    const c = this.chat(sessionId);
    if (change.kind === 'job' || change.kind === 'jobGone') this.dropEnded(sessionId, change.id);
    switch (change.kind) {
      case 'wake': {
        const before = c.rows.get(WAKE);
        this.put({
          session_id: sessionId,
          id: WAKE,
          kind: 'wake',
          prompt: change.prompt,
          cron: null,
          due_at: change.at,
          durable: 0,
          // The same loop keeps its age.
          expires_at: before?.prompt === change.prompt ? before.expires_at : now + WAKE_LOOP_MAX_MS,
          tries: 0,
          cut: 0,
          paused: 0,
        });
        c.carried = false;
        c.fresh = true;
        if (c.out === WAKE) c.out = undefined;
        break;
      }
      case 'wakeStopped':
        this.remove(sessionId, WAKE);
        break;
      case 'job': {
        const expires = now + (change.maxAgeMs ?? CRON_MAX_MS);
        const next = nextCron(change.cron, now) ?? expires;
        this.put({
          session_id: sessionId,
          id: change.id,
          kind: change.recurring ? 'repeat' : 'once',
          prompt: change.prompt,
          cron: change.cron,
          due_at: change.recurring && change.cron !== EVERY_5 ? next : (change.nextAt ?? next),
          durable: change.durable ? 1 : 0,
          expires_at: change.recurring ? expires : Number.MAX_SAFE_INTEGER,
          tries: 0,
          cut: 0,
          paused: 0,
        });
        c.owed.delete(change.id);
        break;
      }
      case 'jobGone':
        this.remove(sessionId, change.id);
    }
    if (now - this.aliveAt >= ALIVE_STEP_MS) this.keepAlive();
    this.arm();
  }

  /** A process of the chat started: its wake-up is ours now, and so is a run it missed. */
  started(sessionId: string): void {
    this.resuming.delete(sessionId);
    const c = this.chats.get(sessionId);
    if (!c || this.disposed) return;
    const now = this.deps.now();
    c.startedAt = now;
    c.carried = true;
    c.fresh = false;
    c.out = undefined;
    c.held = false;
    c.owed.clear();
    this.prune(sessionId, c);
    for (const r of [...c.rows.values()]) {
      if (r.kind === 'wake' || r.durable === 1 || r.due_at > now) continue;
      if (!isMark(r.prompt)) c.owed.add(r.id);
      else if (r.kind === 'once') this.remove(sessionId, r.id);
      else this.advance(r, now);
    }
    // Once the host knows the new process.
    this.disarm();
    this.timer = this.deps.timers.setTimeout(() => this.check(), 0);
  }

  /** The chat's process ended by itself; the next `tick` starts it again. */
  crashed(sessionId: string): void {
    const c = this.chats.get(sessionId);
    if (!c || c.rows.size === 0 || this.disposed) return;
    this.addTry(sessionId, c, 1);
    if (this.triesOf(c) >= MAX_TRIES) this.giveUp(sessionId);
  }

  /** A turn ended. Told before the scheduled sends are. */
  turnEnded(sessionId: string, turn: TurnEnd): void {
    if (turn.own) this.tellsOwn = true;
    const c = this.chats.get(sessionId);
    if (!c || this.disposed) return;
    const now = this.deps.now();
    const ran = c.out !== undefined && (turn.own || !this.tellsOwn) ? c.out : undefined;
    if (ran !== undefined) c.out = undefined;
    /** Started by a timer of the process, as far as one can tell. */
    const byTimer = ran === undefined && !turn.own;
    c.endedAt = now;
    // A turn that failed proves nothing: what it made due again must not start over.
    if (turn.worked) this.addTry(sessionId, c, 0);
    c.loginFailed = turn.loginFailed;
    c.held = turn.loginFailed || (c.held && !turn.worked);

    const wake = c.rows.get(WAKE);
    const wakeRan =
      wake !== undefined &&
      (ran === WAKE || (byTimer && !c.carried && !c.fresh && wake.due_at - EARLY_MS <= now));
    c.fresh = false;
    if (wakeRan && (turn.refused || turn.loginFailed)) {
      // Not done, and no process will do it.
      c.carried = true;
      this.put({ ...wake, due_at: Math.min(wake.due_at, now), cut: turn.refused ? 1 : 0 });
    } else if (wakeRan) {
      // It set no other wake-up (that would have replaced this one): the loop is over.
      this.remove(sessionId, WAKE);
    } else if (wake && turn.refused && !byTimer && wake.cut === 1) {
      this.put({ ...wake, cut: 0 });
    }

    for (const r of [...c.rows.values()]) {
      if (r.kind === 'wake') continue;
      // `/loop 5m` runs before its time on the clock.
      const itsTime = r.due_at <= now || r.cron === EVERY_5;
      const done = ran === r.id ? !turn.loginFailed : byTimer && itsTime && !c.owed.has(r.id);
      if (!done) continue;
      c.owed.delete(r.id);
      if (r.kind === 'once') this.remove(sessionId, r.id);
      else this.advance(r, now);
    }
    // The chat went on without the loop the user had cancelled at the limit.
    if (turn.worked && c.rows.get(WAKE)?.paused === 1) this.remove(sessionId, WAKE);
    this.arm();
  }

  // ── what the usage limit's automatic message asks and tells ──────────────

  /** What the automatic message says instead of "Continue…": the limit cut the loop's own run. */
  promptAfterLimit(sessionId: string): string | undefined {
    const wake = this.chats.get(sessionId)?.rows.get(WAKE);
    return wake && wake.cut === 1 && wake.paused === 0 ? wakeText(wake) : undefined;
  }

  /** The automatic message went out: with the loop's prompt, its turn is the loop's run. */
  handedOver(sessionId: string, text: string): void {
    const c = this.chats.get(sessionId);
    const wake = c?.rows.get(WAKE);
    if (c) c.askedAt = this.deps.now();
    if (c && wake && c.carried && wake.cut === 1 && wakeText(wake) === text) c.out = WAKE;
  }

  /** The chat won't continue by itself at the reset: nor does the run waiting for it. */
  limitOff(sessionId: string): void {
    const c = this.chats.get(sessionId);
    const wake = c?.rows.get(WAKE);
    if (!c || !wake || !c.carried || wake.due_at > this.deps.now()) return;
    // Also called for a Stop that has nothing to do with a limit.
    if (wake.cut === 1 || this.deps.limited(sessionId)) this.put({ ...wake, paused: 1 });
  }

  /** The user switched continuing back on. */
  limitOn(sessionId: string): void {
    const wake = this.chats.get(sessionId)?.rows.get(WAKE);
    if (wake && wake.paused === 1) this.put({ ...wake, paused: 0 });
  }

  // ── the user, and the rest of the service ────────────────────────────────

  /** The user ended or archived the chat, or it is gone: its loop ends with it. */
  end(sessionId: string): void {
    this.resuming.delete(sessionId);
    this.unsure.delete(sessionId);
    const c = this.chats.get(sessionId);
    if (!c) return;
    const now = this.deps.now();
    for (const r of c.rows.values()) {
      // A wake-up is gone with its process, and a durable job is the project's, not the chat's.
      if (r.kind === 'wake' || r.durable === 1) continue;
      const until = (r.kind === 'once' ? r.due_at : r.expires_at) + ENDED_KEEP_MS;
      if (until > now) this.putEnded(sessionId, r.id, { prompt: r.prompt, until });
    }
    this.chats.delete(sessionId);
    this.deps.raw.prepare('DELETE FROM chat_loops WHERE session_id = ?').run(sessionId);
    this.arm();
  }

  /** Stop all work, or quitting. */
  endAll(): void {
    for (const id of [...this.chats.keys()]) this.end(id);
  }

  /** The chat's next process has to ask `mayRun`: it can get an ended job back. */
  guards(sessionId: string): boolean {
    return (this.chats.get(sessionId)?.rows.size ?? 0) > 0 || this.endedIn(sessionId).length > 0;
  }

  /**
   * A timer of the chat's process is about to run `prompt`: false when it is a
   * job that ended with an earlier process. Told apart by the prompt, the only
   * thing the process says of it; a mark (`isMark`) comes as the text it stands
   * for, so it is one when none of the chat's prompts matches.
   */
  mayRun(sessionId: string, prompt: string): boolean {
    const ended = this.endedIn(sessionId);
    if (ended.length === 0) return true;
    const c = this.chats.get(sessionId);
    const live = [...(c?.rows.values() ?? [])];
    const is = (j: { prompt: string }): boolean => j.prompt.trim() === prompt.trim();
    const same = [...live, ...ended].some(is) ? is : (j: { prompt: string }) => isMark(j.prompt);
    if (!ended.some(same)) return true;
    // A new loop with the prompt of an ended one runs at its own times only.
    const due = live.find((r) => same(r) && this.isDue(c!, r));
    if (!due) return false;
    c!.ranAt.set(due.id, this.deps.now());
    return true;
  }

  private isDue(c: Chat, r: Row): boolean {
    const now = this.deps.now();
    if (r.kind === 'wake' && c.carried) return false;
    if (r.kind !== 'repeat') return r.due_at - EARLY_MS <= now;
    if (r.cron !== EVERY_5) return r.due_at <= now;
    // Paced by its runs' starts, while `due_at` counts from their ends.
    const ran = c.ranAt.get(r.id);
    return ran === undefined ? r.due_at - EARLY_MS <= now : now - ran >= EVERY_5_MIN_MS;
  }

  /** The chat has a loop, also one that only waits: ending the chat ends it. */
  has(sessionId: string): boolean {
    const now = this.deps.now();
    return [...(this.chats.get(sessionId)?.rows.values() ?? [])].some(
      (r) => r.paused === 0 && r.expires_at > now,
    );
  }

  /**
   * The chat has a loop that can run (`inProcess`: its process holds a timer):
   * the process stays, and so does the machine. Not while the loop only waits
   * for a usage limit's reset, which can be days away, or for the sign-in.
   */
  pending(sessionId: string, inProcess = false): boolean {
    const c = this.chats.get(sessionId);
    if (this.deps.signedOut() || (c?.held && this.deps.live(sessionId))) return false;
    if (inProcess) return true;
    if (!c) return false;
    const now = this.deps.now();
    for (const r of c.rows.values()) {
      if (r.paused === 1 || r.expires_at <= now) continue;
      const waits = r.kind === 'wake' && c.carried && r.due_at <= now;
      if (!waits || !this.deps.limited(sessionId)) return true;
    }
    return false;
  }

  /** Chats with a loop still have to be resumed: the service stays for them. */
  waiting(): boolean {
    return this.resuming.size > 0;
  }

  /** Every minute. */
  tick(): void {
    const now = this.deps.now();
    if (this.lastTick !== undefined && now - this.lastTick > SLEPT_MS) this.wokeAt = now;
    this.lastTick = now;
    this.keepAlive();
    for (const [id, c] of [...this.chats]) {
      const live = this.deps.live(id);
      if (live && !this.deps.free(id)) continue;
      this.prune(id, c);
      if (!live) {
        // Its process died, or was closed while the loop couldn't run.
        if (!this.resuming.has(id) && this.pending(id))
          this.resuming.set(id, { since: now, note: CRASHED_NOTE });
        continue;
      }
      // Its time is long past and the process did nothing: it isn't coming.
      for (const r of [...c.rows.values()]) {
        const held = r.kind === 'wake' ? !c.carried : r.kind === 'once' && !c.owed.has(r.id);
        const since = Math.max(r.due_at, this.wokeAt, c.endedAt);
        if (held && since + WAKE_GRACE_MS <= now) this.remove(id, r.id);
      }
    }
    this.resumeAll();
    this.check();
  }

  /** Sends what is due in the chats that are free. */
  check(): void {
    if (this.disposed) return;
    for (const [id, c] of [...this.chats]) this.runDue(id, c);
    this.arm();
  }

  // ── running ──────────────────────────────────────────────────────────────

  private runDue(sessionId: string, c: Chat): void {
    const { deps } = this;
    if (c.sending || c.out !== undefined || !deps.free(sessionId)) return;
    const due = this.nextDue(c);
    if (!due || this.blocked(sessionId, c)) return;
    if (due.tries >= MAX_TRIES) {
      this.giveUp(sessionId);
      return;
    }
    if (due.kind === 'wake' && due.expires_at <= deps.now()) {
      this.remove(sessionId, WAKE);
      this.note(sessionId, EXPIRED_NOTE);
      return;
    }
    if (deps.now() < c.askedAt + MIN_GAP_MS) return;
    const late = due.due_at < c.startedAt && due.cut === 0 && !c.loginFailed;
    const text = due.kind === 'wake' ? wakeText(due) : due.prompt;
    c.sending = true;
    this.addTry(sessionId, c, 1);
    let withdrawn = false;
    const wanted = (): boolean => {
      const still = this.chats.get(sessionId)?.rows.get(due.id);
      withdrawn =
        this.disposed ||
        still === undefined ||
        still.due_at !== due.due_at ||
        still.paused === 1 ||
        this.blocked(sessionId, c) ||
        !deps.free(sessionId);
      if (!withdrawn) {
        // Before the hand-over, so its turn can't end unnoticed.
        c.out = due.id;
        c.askedAt = deps.now();
      }
      return !withdrawn;
    };
    deps
      .send(sessionId, text, wanted)
      .then(() => {
        if (late) this.note(sessionId, LATE_RUN_NOTE);
      })
      .catch((err: unknown) => {
        c.out = undefined;
        if (withdrawn || (err instanceof ServiceError && err.code === 'TEAM_BUSY'))
          this.addTry(sessionId, c, -1);
        else deps.onError(err, `loop of ${sessionId}`);
      })
      .finally(() => {
        c.sending = false;
      });
  }

  /** A prompt sent now would only fail, or isn't known to be wanted yet. */
  private blocked(sessionId: string, c: Chat): boolean {
    const { deps } = this;
    return c.held || this.unsure.has(sessionId) || deps.signedOut() || deps.limited(sessionId);
  }

  /** The missed job or the carried wake-up to send now; jobs whose own next run came are settled. */
  private nextDue(c: Chat): Row | undefined {
    const now = this.deps.now();
    for (const id of [...c.owed]) {
      const r = c.rows.get(id);
      if (!r) {
        c.owed.delete(id);
        continue;
      }
      const own = r.kind === 'repeat' ? nextCron(r.cron ?? '', c.startedAt) : null;
      if (own === null || own > now) return r;
      c.owed.delete(id);
      this.advance(r, now);
    }
    const wake = c.rows.get(WAKE);
    return wake && c.carried && wake.paused === 0 && wake.due_at <= now ? wake : undefined;
  }

  /** Resumes the chats that wait for it, one after the other, once `first` is done. */
  private resumeAll(first?: () => Promise<void>): void {
    if (this.resumeRun || this.disposed || (!first && this.resuming.size === 0)) return;
    const run = first ? first().then(() => this.resumeEach()) : this.resumeEach();
    this.resumeRun = run.finally(() => {
      this.resumeRun = undefined;
    });
  }

  private async resumeEach(): Promise<void> {
    for (const [id, { since, note }] of [...this.resuming]) {
      if (this.disposed) return;
      if (!this.resuming.has(id)) continue;
      if (this.deps.live(id)) {
        this.resuming.delete(id);
        continue;
      }
      try {
        // The user may end it meanwhile (`started` has taken it out when it worked).
        await this.deps.resume(id, () => !this.disposed && this.resuming.has(id));
        if (this.chats.has(id)) this.note(id, note);
        this.resuming.delete(id);
      } catch (err) {
        if (!this.resuming.has(id)) continue;
        if (err instanceof ServiceError && err.code === 'TEAM_BUSY') {
          this.resuming.set(id, { since: this.deps.now(), note });
          continue;
        }
        if (this.disposed || this.deps.now() - since < RESUME_GIVE_UP_MS) continue;
        this.deps.onError(err, `the loop of ${id} ends: its chat can't be resumed`);
        this.end(id);
      }
    }
    this.check();
  }

  private giveUp(sessionId: string): void {
    this.end(sessionId);
    this.note(sessionId, GAVE_UP_NOTE);
  }

  private note(sessionId: string, text: string): void {
    try {
      this.deps.note(sessionId, text);
    } catch (err) {
      this.deps.onError(err, `loop of ${sessionId}`);
    }
  }

  /** One timer for the next carried wake-up, or for what `started` found due. */
  private arm(): void {
    this.disarm();
    if (this.disposed) return;
    const now = this.deps.now();
    let next = Number.POSITIVE_INFINITY;
    for (const [id, c] of this.chats) {
      if (c.sending || c.out !== undefined || !this.deps.free(id)) continue;
      const wake = c.rows.get(WAKE);
      const from = Math.max(now, c.askedAt + MIN_GAP_MS);
      const ahead = wake && c.carried && wake.paused === 0 && wake.due_at > now;
      if (ahead) next = Math.min(next, Math.max(wake.due_at, from));
      // Held by a limit or the sign-in: the minute's `tick` looks again.
      if (!this.blocked(id, c) && this.nextDue(c)) next = Math.min(next, from);
    }
    if (next === Number.POSITIVE_INFINITY) return;
    this.timer = this.deps.timers.setTimeout(() => this.check(), Math.max(0, next - now));
  }

  private disarm(): void {
    if (this.timer === undefined) return;
    this.deps.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  // ── rows ─────────────────────────────────────────────────────────────────

  private chat(sessionId: string): Chat {
    let c = this.chats.get(sessionId);
    if (!c) {
      c = {
        rows: new Map(),
        carried: true,
        fresh: false,
        owed: new Set(),
        startedAt: 0,
        out: undefined,
        sending: false,
        loginFailed: false,
        held: false,
        askedAt: Number.NEGATIVE_INFINITY,
        endedAt: Number.NEGATIVE_INFINITY,
        ranAt: new Map(),
      };
      this.chats.set(sessionId, c);
    }
    return c;
  }

  /** Expired jobs go (Claude Code drops them too), and a cancelled run no limit holds any more. */
  private prune(sessionId: string, c: Chat): void {
    const now = this.deps.now();
    for (const r of [...c.rows.values()]) {
      const over = r.kind === 'repeat' && r.expires_at <= now;
      if (over || (r.paused === 1 && !this.deps.limited(sessionId))) this.remove(sessionId, r.id);
    }
  }

  /** A repeating job ran: it is due again at the next time on its schedule. */
  private advance(r: Row, now: number): void {
    const next = r.cron === EVERY_5 ? now + EVERY_5_MS : nextCron(r.cron ?? '', now);
    this.put({ ...r, due_at: next ?? r.expires_at });
  }

  private triesOf(c: Chat): number {
    return Math.max(0, ...[...c.rows.values()].map((r) => r.tries));
  }

  /** Counts a try (1), takes one back (-1), or starts over (0: a turn worked). */
  private addTry(sessionId: string, c: Chat, by: 1 | 0 | -1): void {
    // Ended while its prompt was on the way: nothing of it is written again.
    if (this.chats.get(sessionId) !== c) return;
    const tries = by === 0 ? 0 : Math.max(0, this.triesOf(c) + by);
    for (const r of [...c.rows.values()]) if (r.tries !== tries) this.put({ ...r, tries });
  }

  private put(r: Row): void {
    this.chat(r.session_id).rows.set(r.id, r);
    this.deps.raw
      .prepare(
        `INSERT OR REPLACE INTO chat_loops
           (session_id, id, kind, prompt, cron, due_at, durable, expires_at, tries, cut, paused)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.session_id,
        r.id,
        r.kind,
        r.prompt,
        r.cron,
        r.due_at,
        r.durable,
        r.expires_at,
        r.tries,
        r.cut,
        r.paused,
      );
  }

  private endedOf(sessionId: string): Map<string, EndedJob> {
    let jobs = this.ended.get(sessionId);
    if (!jobs) this.ended.set(sessionId, (jobs = new Map()));
    return jobs;
  }

  private endedIn(sessionId: string): EndedJob[] {
    const now = this.deps.now();
    return [...(this.ended.get(sessionId)?.values() ?? [])].filter((j) => j.until > now);
  }

  private putEnded(sessionId: string, id: string, j: EndedJob): void {
    this.endedOf(sessionId).set(id, j);
    this.deps.raw
      .prepare(
        'INSERT OR REPLACE INTO ended_jobs (session_id, id, prompt, until) VALUES (?, ?, ?, ?)',
      )
      .run(sessionId, id, j.prompt, j.until);
  }

  private dropEnded(sessionId: string, id: string): void {
    if (!this.ended.get(sessionId)?.delete(id)) return;
    this.deps.raw
      .prepare('DELETE FROM ended_jobs WHERE session_id = ? AND id = ?')
      .run(sessionId, id);
  }

  private remove(sessionId: string, id: string): void {
    const c = this.chats.get(sessionId);
    if (!c?.rows.delete(id)) return;
    c.owed.delete(id);
    this.deps.raw
      .prepare('DELETE FROM chat_loops WHERE session_id = ? AND id = ?')
      .run(sessionId, id);
  }
}
