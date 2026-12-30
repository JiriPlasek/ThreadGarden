/**
 * Continuing chats after a usage limit (design:
 * `docs/superpowers/specs/2026-12-10-auto-resume-design.md`). When a limit
 * refuses a chat's turn, this schedules a short message for the limit's reset:
 * an ordinary scheduled send (`ScheduledSends`) with a marker, so it survives
 * restarts and goes out late as any other does.
 *
 * One row per cut-off chat (`auto_resumes`), from the refused turn until the
 * chat is answered again: when it was cut off, the reset it waits for (none
 * while that is not known) and the send that will continue it. `wanted` 0 is
 * the user's no (Cancel, Stop, ending the session, …): it holds for that reset,
 * also when a timer of the chat's process is refused again, until the user
 * writes to the chat. The chat's notice offers to switch it back on
 * (`RefusedChat.canResume`).
 *
 * The user's own intent always wins: a message written to the chat, or one
 * scheduled for the reset or before it, takes the automatic one's place. When
 * that message was only a command for Claude Code itself (`/effort`), the chat
 * is still cut off, and the automatic one waits again.
 *
 * When the limit refused a run of the chat's `/loop`, the message is the loop's
 * prompt, which re-enters it (`Loops`).
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { LIMIT_RESET_MARGIN_MS, type ScheduledSend } from '@threadgarden/protocol';
import type { Loops } from '../chat/loops.js';
import { ServiceError } from '../server/router.js';
import type { AutoSends, ScheduledSends } from './scheduled.js';
import {
  SAME_RESET_MS,
  USAGE_AUTO_READ_MS,
  USAGE_READ_INTERVAL_MS,
  type UsageTracker,
} from './usage.js';

/** How long a refusal whose reset never became known is kept across restarts. */
const UNKNOWN_RESET_KEEP_MS = 7 * 24 * 60 * 60_000;
/**
 * How long a refused turn counts as going on while its reset isn't known: one
 * reading by itself (`USAGE_AUTO_READ_MS`) falls into it, also after one that
 * came too early to know.
 */
export const RESET_LEARN_MS = USAGE_AUTO_READ_MS + USAGE_READ_INTERVAL_MS;

type Row = {
  session_id: string;
  /** When the limit cut the chat off; the earliest goes first. */
  cut_at: number;
  /** The reset it waits for; null while not known. */
  reset_at: number | null;
  /** The reset it was continued after, only to be refused again: the next must be later. */
  after_reset: number | null;
  wanted: number;
  /** The send that continues it; null while there is none. */
  send_id: string | null;
};

export type AutoResumesDeps = {
  raw: DatabaseSync;
  now: () => number;
  /** The `autoResume` setting. */
  enabled: () => boolean;
  /** Archived or on hold: the user put the chat away. */
  parked: (sessionId: string) => boolean;
  /** The limits of the chat's own account (Claude's or Codex's). */
  usage: (
    sessionId: string,
  ) => Pick<
    UsageTracker,
    'isRefused' | 'resumeAt' | 'byUsageLimit' | 'restoreRefusal' | 'letThrough'
  >;
  /** What the chats' notices show changed (`UsageTracker.announce`). */
  announce: () => void;
  /** Chats of one lane share an account: the ones continued take turns. */
  lane: (sessionId: string) => string;
  sends: () => ScheduledSends;
  /** The chats' loops: one whose run the limit refused goes on, or not, with its chat. */
  loops?: Pick<Loops, 'promptAfterLimit' | 'limitOff' | 'limitOn'>;
};

export class AutoResumes implements AutoSends {
  /** Chats a message of the user's is on its way to, with how many. */
  private readonly writing = new Map<string, number>();
  /**
   * Chats whose agent has a message of the user's, until its turn ends, with
   * the time of the automatic one it took the place of.
   */
  private readonly asked = new Map<string, number | undefined>();
  /** When each chat was last refused in this run (`cut_at` keeps the first time). */
  private readonly refusedAt = new Map<string, number>();
  private settling = false;
  /** Until `start` the tracker doesn't know the stored refusals: no row may go for that. */
  private started = false;

  constructor(private readonly deps: AutoResumesDeps) {}

  /** At service start, before the sends start: the refusals that still matter are known again. */
  start(): void {
    const now = this.deps.now();
    for (let r of this.rows()) {
      if (r.wanted === 1 && this.deps.parked(r.session_id)) {
        // Put away while an older Threadgarden ran, which knows nothing of this.
        if (r.send_id !== null) this.deps.sends().dropAuto(r.send_id);
        r = { ...r, wanted: 0, send_id: null };
        this.put(r);
      }
      if (!this.sendOf(r)) {
        const over =
          r.reset_at === null ? r.cut_at + UNKNOWN_RESET_KEEP_MS <= now : r.reset_at <= now;
        if (over) {
          this.remove(r.session_id);
          continue;
        }
        // Its send went without this knowing: an older Threadgarden cancelled it.
        if (r.send_id !== null) this.put({ ...r, wanted: 0, send_id: null });
      }
      this.deps.usage(r.session_id).restoreRefusal({
        sessionId: r.session_id,
        at: r.cut_at,
        ...(r.reset_at === null ? {} : { resetsAt: r.reset_at }),
      });
    }
    this.started = true;
    this.settle();
  }

  // ── what the rest of the service tells ───────────────────────────────────

  /** The usage state changed: a reset may be known now, or a chat be answered again. */
  usageChanged(): void {
    this.settle();
  }

  /** The user stopped, ended, archived or put the chat on hold: it doesn't continue by itself. */
  off(sessionId: string): void {
    this.asked.delete(sessionId);
    this.deps.loops?.limitOff(sessionId);
    this.drop(sessionId);
  }

  private drop(sessionId: string): void {
    const r = this.row(sessionId);
    if (!r || (r.wanted === 0 && r.send_id === null)) return;
    this.put({ ...r, wanted: 0, send_id: null });
    if (r.send_id !== null) this.deps.sends().dropAuto(r.send_id);
    this.deps.announce();
  }

  /** Stop all work, quitting, or the setting turned off. */
  offAll(): void {
    for (const r of this.rows()) this.off(r.session_id);
  }

  settingChanged(): void {
    if (!this.deps.enabled()) this.offAll();
    this.deps.announce();
  }

  /** The chat went on, moved away or was deleted: nothing is left to continue here. */
  forget(sessionId: string): void {
    this.asked.delete(sessionId);
    const r = this.row(sessionId);
    if (!r) return;
    this.remove(sessionId);
    if (r.send_id !== null) this.deps.sends().dropAuto(r.send_id);
  }

  /**
   * Runs a send of the user's. The automatic message doesn't go out meanwhile,
   * and gives way once the user's is with the agent.
   */
  async whileWriting<T>(sessionId: string, send: () => Promise<T>): Promise<T> {
    this.writing.set(sessionId, (this.writing.get(sessionId) ?? 0) + 1);
    try {
      const sent = await send();
      this.giveWay(sessionId);
      return sent;
    } finally {
      const left = (this.writing.get(sessionId) ?? 1) - 1;
      if (left > 0) this.writing.set(sessionId, left);
      else this.writing.delete(sessionId);
      this.deps.sends().check();
    }
  }

  private giveWay(sessionId: string): void {
    const r = this.row(sessionId);
    if (!r) return;
    const auto = this.sendOf(r);
    this.asked.set(
      sessionId,
      auto && auto.state !== 'failed' ? auto.sendAt : this.asked.get(sessionId),
    );
    if (r.send_id === null) return;
    this.put({ ...r, send_id: null });
    this.deps.sends().dropAuto(r.send_id);
  }

  /**
   * The chat can't go on yet: its automatic message is still to come, or a usage
   * limit refuses it whose reset is ahead or unknown. Not once the reset is past
   * and the message failed (its process died, the chat was open in a terminal).
   */
  holds(sessionId: string): boolean {
    const r = this.row(sessionId);
    const auto = this.sendOf(r);
    if (auto && auto.state !== 'failed') return true;
    const usage = this.deps.usage(sessionId);
    if (!usage.isRefused(sessionId)) return false;
    if (usage.resumeAt(sessionId) !== undefined) return true;
    // Without a row, the refused turn's end is still being handled.
    if (!r) return usage.byUsageLimit(sessionId);
    return r.reset_at === null || r.reset_at + LIMIT_RESET_MARGIN_MS > this.deps.now();
  }

  /**
   * A usage limit cut the chat off, and it goes on by itself: its automatic
   * message is still to come or being answered, or waits for a reset that is not
   * known yet, for `RESET_LEARN_MS`. One learned later still continues the chat.
   */
  continues(sessionId: string): boolean {
    const r = this.row(sessionId);
    const auto = this.sendOf(r);
    if (auto) return auto.state !== 'failed';
    if (r?.wanted !== 1) return false;
    return this.deps.now() < (this.refusedAt.get(sessionId) ?? r.cut_at) + RESET_LEARN_MS;
  }

  /** `RefusedChat.canResume`: nothing continues the chat at the reset, but asking would. */
  canResume(sessionId: string): boolean {
    const r = this.row(sessionId);
    if (!r || r.send_id !== null || this.asked.has(sessionId) || !this.deps.enabled()) return false;
    const reset = this.deps.usage(sessionId).resumeAt(sessionId);
    return reset !== undefined && !this.ownBy(sessionId, reset + LIMIT_RESET_MARGIN_MS);
  }

  /** The user switched it back on for this refusal (`scheduled.create` with `auto`). */
  turnOn(sessionId: string): ScheduledSend {
    const r = this.row(sessionId);
    const already = this.sendOf(r);
    if (already) return already;
    if (r && this.canResume(sessionId)) {
      this.deps.loops?.limitOn(sessionId);
      this.put({ ...r, wanted: 1, after_reset: null });
      this.settle();
      this.deps.announce();
      const made = this.sendOf(this.row(sessionId));
      if (made) return made;
    }
    throw new ServiceError('NO_RESET_TIME', 'No usage limit with a known reset holds this chat');
  }

  // ── what the scheduled sends ask and tell (`AutoSends`) ──────────────────

  turnEnded(
    sessionId: string,
    t: { refused: boolean; stopped: boolean; was: 'own' | 'auto' | undefined },
  ): void {
    const usage = this.deps.usage(sessionId);
    const asked = this.asked.has(sessionId);
    const instead = this.asked.get(sessionId);
    this.asked.delete(sessionId);
    const known = this.row(sessionId);
    if (!t.refused && usage.isRefused(sessionId) && t.was !== 'auto') {
      // Nobody asked the limit (`/effort`, say), so the chat is still cut off.
      if (known?.wanted === 1 && instead !== undefined && !this.ownBy(sessionId, instead))
        this.schedule(known, instead);
      else this.settle();
      if (asked) this.deps.announce();
      return;
    }
    if (!t.refused || !usage.byUsageLimit(sessionId)) {
      this.forget(sessionId);
      if (!t.refused) usage.letThrough(sessionId);
      return;
    }
    const now = this.deps.now();
    const reset = usage.resumeAt(sessionId);
    if (known?.wanted === 0 && !asked && this.sameReset(known, reset)) {
      // The user's no stands: a timer of the chat's process asked again, not they.
      this.put({ ...known, reset_at: reset ?? known.reset_at });
      // With a message of theirs waiting instead, a loop's run follows that one.
      if (!this.ownBy(sessionId, Number.POSITIVE_INFINITY)) this.deps.loops?.limitOff(sessionId);
      this.deps.announce();
      return;
    }
    const waiting = known?.wanted === 1 ? known : undefined;
    if (waiting && t.was === undefined && !t.stopped && this.sendOf(waiting)) {
      // Refused once more while it waits (a loop's turn, say): only a later reset matters.
      if (reset !== undefined && reset > (waiting.reset_at ?? 0) + SAME_RESET_MS) {
        this.put({ ...waiting, reset_at: reset });
        this.deps.sends().moveAuto(waiting.send_id!, reset + LIMIT_RESET_MARGIN_MS);
      }
      return;
    }
    // A scheduled message of the user's has a retry of its own.
    const wanted =
      t.was !== 'own' && !t.stopped && this.deps.enabled() && !this.deps.parked(sessionId);
    if (!wanted && t.was !== 'own') this.deps.loops?.limitOff(sessionId);
    this.refusedAt.set(sessionId, now);
    const continuedAfter = t.was === 'auto' ? (known?.reset_at ?? null) : null;
    this.put({
      session_id: sessionId,
      cut_at: waiting?.cut_at ?? now,
      reset_at: reset ?? null,
      after_reset:
        continuedAfter !== null && continuedAfter <= now
          ? continuedAfter
          : ((asked ? undefined : waiting?.after_reset) ?? null),
      wanted: wanted ? 1 : 0,
      send_id: null,
    });
    if (known && known.send_id !== null) this.deps.sends().dropAuto(known.send_id);
    this.settle();
    this.deps.announce();
  }

  cutAt(sendId: string): number | undefined {
    const r = this.deps.raw
      .prepare('SELECT cut_at FROM auto_resumes WHERE send_id = ?')
      .get(sendId) as Pick<Row, 'cut_at'> | undefined;
    return r?.cut_at;
  }

  lane(sessionId: string): string {
    return this.deps.lane(sessionId);
  }

  resetFor(sessionId: string): number | undefined {
    return this.deps.usage(sessionId).resumeAt(sessionId);
  }

  isWriting(sessionId: string): boolean {
    return this.writing.has(sessionId);
  }

  /** The user's message never got its turn's end: nothing is known of the limit. */
  stopped(sessionId: string): void {
    if (this.asked.has(sessionId)) this.forget(sessionId);
  }

  moved(sessionId: string, reset: number): void {
    const r = this.row(sessionId);
    if (r) this.put({ ...r, reset_at: reset });
  }

  released(sessionId: string): void {
    const r = this.row(sessionId);
    if (!r) return;
    this.deps.loops?.limitOff(sessionId);
    this.put({ ...r, wanted: 0, send_id: null });
    this.deps.announce();
  }

  ownChanged(sessionId: string, sendAt?: number): void {
    const r = this.row(sessionId);
    const auto = this.sendOf(r);
    if (auto && sendAt !== undefined && sendAt <= auto.sendAt) this.drop(sessionId);
    else if (r) this.deps.announce();
  }

  // ── rows ─────────────────────────────────────────────────────────────────

  /**
   * Brings every row in line with the limits: gone once its chat is answered,
   * scheduled once its reset is known. Not re-entered: scheduling and the
   * announcements it causes lead back here.
   */
  private settle(): void {
    if (this.settling || !this.started) return;
    this.settling = true;
    try {
      for (const r of this.rows()) {
        const usage = this.deps.usage(r.session_id);
        if (!usage.isRefused(r.session_id)) {
          // Also one that is out: it was answered, so a restart needn't ask about it.
          this.forget(r.session_id);
          continue;
        }
        if (r.wanted === 0 || r.send_id !== null || this.asked.has(r.session_id)) continue;
        const reset = usage.resumeAt(r.session_id);
        if (reset === undefined) continue;
        // Continued after a reset and refused again: the same reset once more would spin.
        if (r.after_reset !== null && reset <= r.after_reset + SAME_RESET_MS) continue;
        const sendAt = reset + LIMIT_RESET_MARGIN_MS;
        if (this.ownBy(r.session_id, sendAt)) {
          this.put({ ...r, wanted: 0, reset_at: reset });
          continue;
        }
        this.schedule({ ...r, reset_at: reset }, sendAt);
      }
    } finally {
      this.settling = false;
    }
  }

  private schedule(r: Row, sendAt: number): void {
    const id = randomUUID();
    this.put({ ...r, send_id: id });
    const text = this.deps.loops?.promptAfterLimit(r.session_id);
    this.deps.sends().createAuto({
      id,
      sessionId: r.session_id,
      sendAt,
      ...(text === undefined ? {} : { text }),
    });
  }

  /** `reset` is the one `r` is about, also when only one of them is known yet. */
  private sameReset(r: Row, reset: number | undefined): boolean {
    if (r.reset_at === null) return true;
    if (reset === undefined) return r.reset_at > this.deps.now();
    return reset <= r.reset_at + SAME_RESET_MS;
  }

  /** The user has a message of their own waiting that goes out by `at`. */
  private ownBy(sessionId: string, at: number): boolean {
    return this.deps
      .sends()
      .list(sessionId)
      .some((s) => s.auto !== true && s.state === 'pending' && s.sendAt <= at);
  }

  private sendOf(r: Row | undefined): ScheduledSend | undefined {
    if (!r || r.send_id === null) return undefined;
    return this.deps
      .sends()
      .list(r.session_id)
      .find((s) => s.id === r.send_id);
  }

  private rows(): Row[] {
    return this.deps.raw
      .prepare('SELECT * FROM auto_resumes ORDER BY cut_at, rowid')
      .all() as Row[];
  }

  private row(sessionId: string): Row | undefined {
    return this.deps.raw
      .prepare('SELECT * FROM auto_resumes WHERE session_id = ?')
      .get(sessionId) as Row | undefined;
  }

  private put(r: Row): void {
    this.deps.raw
      .prepare(
        `INSERT INTO auto_resumes (session_id, cut_at, reset_at, after_reset, wanted, send_id)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET cut_at = excluded.cut_at,
           reset_at = excluded.reset_at, after_reset = excluded.after_reset,
           wanted = excluded.wanted, send_id = excluded.send_id`,
      )
      .run(r.session_id, r.cut_at, r.reset_at, r.after_reset, r.wanted, r.send_id);
  }

  private remove(sessionId: string): void {
    this.refusedAt.delete(sessionId);
    this.deps.raw.prepare('DELETE FROM auto_resumes WHERE session_id = ?').run(sessionId);
  }
}
