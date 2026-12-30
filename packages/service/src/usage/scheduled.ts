/**
 * Scheduled sends (v1.3 B, spec §3): messages the service sends to a chat
 * later, stored in `threadgarden.db` (`scheduled_sends`) so they survive restarts.
 *
 * A due send goes out through the same path as `chat.send` (resuming the
 * chat when Threadgarden is not running it). A chat's sends go out in order, one
 * per turn: the next one waits while the chat works or waits on the user,
 * and until the turn the previous one started has ended. While the account
 * is known to be refused (a rejected window whose reset is ahead), a due send
 * moves to that reset plus `LIMIT_RESET_MARGIN_MS` instead of being refused.
 * A send the limit still refuses is moved to the new reset once; after that
 * it stays as `failed` until the user sends it again or cancels it.
 *
 * Sends due while the service was not running go out at the next start,
 * marked late. One that was going out when the service stopped is not sent
 * again (it may have gone out): it becomes `failed`, for the user to check.
 *
 * Some sends are the service's own: they continue a chat a usage limit cut
 * off (`AutoResumes`, which says which they are). They wait for the limit that
 * refused their chat, and at most `AUTO_RESUME_AT_ONCE` of the chats they
 * started work at a time per account, the earliest cut off first; the others
 * are held back (`waiting`). The user's own sends never are.
 *
 * One timer (via `Timers`) waits for the earliest due send, capped so clock
 * changes and sleep are caught up; `check()` also runs on the service's
 * minute tick.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AUTO_RESUME_AT_ONCE,
  AUTO_RESUME_TEXT,
  LIMIT_RESET_MARGIN_MS,
  type ChatStatus,
  type EventMsg,
  type ImageRef,
  type ScheduledSend,
} from '@threadgarden/protocol';
import type { Timers } from '../chat/live-session.js';
import { ServiceError } from '../server/router.js';

/** Longest single wait of the timer; it re-checks then (sleep, clock changes). */
export const MAX_TIMER_MS = 60 * 60_000;

export const STOPPED_WHILE_SENDING =
  'Threadgarden stopped while this message was going out. Check the chat, then send it again if it is missing.';
export const LIMIT_STILL_REACHED = 'The usage limit was still reached when this message went out.';
export const LIMIT_RESET_UNKNOWN =
  'The usage limit refused this message, and when it resets is not known.';
export const CHAT_STOPPED = 'The chat stopped before Claude answered this message.';

/** What the sends ask `AutoResumes`, which schedules the automatic ones, and tell it. */
export type AutoSends = {
  /** When the limit cut off the chat this send continues; undefined for the user's own sends. */
  cutAt: (sendId: string) => number | undefined;
  /** Chats of one lane share an account, and take turns. */
  lane: (sessionId: string) => string;
  /** When the limit that refuses this chat resets, if one does and it is known. */
  resetFor: (sessionId: string) => number | undefined;
  /** A message of the user's is on its way to the chat. */
  isWriting: (sessionId: string) => boolean;
  /** The chat's process stopped, or the chat was ended. */
  stopped: (sessionId: string) => void;
  /** The chat's automatic send now waits for `reset`. */
  moved: (sessionId: string, reset: number) => void;
  /** Its automatic send was cancelled, or edited and so the user's own from now on. */
  released: (sessionId: string) => void;
  /** The user scheduled or retimed (both for `sendAt`) or cancelled a message of their own. */
  ownChanged: (sessionId: string, sendAt?: number) => void;
  /** A turn ended; `was` is the kind of scheduled message that started it, if one did. */
  turnEnded: (
    sessionId: string,
    turn: { refused: boolean; stopped: boolean; was: 'own' | 'auto' | undefined },
  ) => void;
};

export type ScheduledDeps = {
  raw: DatabaseSync;
  now: () => number;
  timers: Pick<Timers, 'setTimeout' | 'clearTimeout'>;
  emit: (e: EventMsg) => void;
  /**
   * `chat.send`: resumes the chat when needed; rejects with the reason it could not
   * send. `wanted` is asked just before the message is handed over: false withdraws it.
   * `by`: the user asked to send it now, or it is an automatic one, or else its time came.
   */
  send: (
    sessionId: string,
    text: string,
    images: ImageRef[],
    wanted: () => boolean,
    by: 'hand' | 'auto' | 'time',
  ) => Promise<unknown>;
  /** The chat is in a turn (working, or waiting on the user): a new message would only queue. */
  busy: (sessionId: string) => boolean;
  /** The chat waits on the user: it uses nothing of the limit meanwhile. */
  needsYou?: (sessionId: string) => boolean;
  /** The reset time of the usage limit refusing requests now, if one does and it is known. */
  limitResetAt: (sessionId?: string) => number | undefined;
  /** A chat Threadgarden knows (`NOT_FOUND` otherwise). */
  exists: (sessionId: string) => boolean;
  describe: (sessionId: string) => { title: string; projectName: string };
  /** Says in the chat that a scheduled message went out late. */
  noteLate: (sessionId: string, dueAt: number, auto: boolean) => void;
  onError: (err: unknown, context: string) => void;
  /** Says which sends are automatic; without it none is. */
  auto?: () => AutoSends | undefined;
};

type Row = {
  id: string;
  session_id: string;
  text: string;
  images: string | null;
  send_at: number;
  created_at: number;
  state: string;
  after_reset: number;
  rescheduled: number;
  late: number;
  error: string | null;
};

/** A send on its way: from going out until the turn it started ends. */
type InFlight = {
  id: string;
  auto: boolean;
  /** An automatic one nobody wants any more: withdrawn, unless it was handed over already. */
  dropped: boolean;
  /** An automatic one that let a message of the user's go first: it waits again. */
  yielded: boolean;
  /** The agent has it. Until then the chat may still be resumed, and its status is no news of it. */
  handed: boolean;
};

const STATES = new Set(['pending', 'sending', 'failed']);
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const imagesOf = (json: string | null): ImageRef[] => {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v)
      ? v.filter(
          (i): i is ImageRef =>
            typeof i === 'object' &&
            i !== null &&
            typeof (i as ImageRef).mediaType === 'string' &&
            typeof (i as ImageRef).data === 'string',
        )
      : [];
  } catch {
    return [];
  }
};

const ORDER = 'ORDER BY send_at, created_at, rowid';

export type When = { sendAt?: number | undefined; whenLimitResets?: true | undefined };

export class ScheduledSends {
  private timer: unknown = undefined;
  private disposed = false;
  /** Chats whose scheduled message is out and whose turn has not ended. */
  private readonly inFlight = new Map<string, InFlight>();
  /** Due automatic sends held back while others work. */
  private held = new Set<string>();

  constructor(private readonly deps: ScheduledDeps) {}

  /**
   * At service start: a send that was going out is not sent again (it may
   * have gone out), and the sends that fell due meanwhile are marked late;
   * then the due ones go out.
   */
  start(): void {
    const { raw } = this.deps;
    const now = this.deps.now();
    raw
      .prepare(`UPDATE scheduled_sends SET state = 'failed', error = ? WHERE state = 'sending'`)
      .run(STOPPED_WHILE_SENDING);
    raw
      .prepare(`UPDATE scheduled_sends SET late = 1 WHERE state = 'pending' AND send_at <= ?`)
      .run(now);
    this.changed();
    this.check();
  }

  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  list(sessionId?: string): ScheduledSend[] {
    const rows =
      sessionId === undefined
        ? this.deps.raw.prepare(`SELECT * FROM scheduled_sends ${ORDER}`).all()
        : this.deps.raw
            .prepare(`SELECT * FROM scheduled_sends WHERE session_id = ? ${ORDER}`)
            .all(sessionId);
    return (rows as Row[]).map((r) => this.toSend(r));
  }

  get(id: string): ScheduledSend & { images: ImageRef[] } {
    const r = this.row(id);
    return { ...this.toSend(r), images: imagesOf(r.images) };
  }

  /** Sends that still wait for their time (they keep the service from exiting on idle). */
  pendingCount(): number {
    const r = this.deps.raw
      .prepare(`SELECT COUNT(*) AS n FROM scheduled_sends WHERE state IN ('pending', 'sending')`)
      .get() as { n: number };
    return r.n;
  }

  /**
   * With an `id` already there for this chat (a move re-creating its sends),
   * returns that send unchanged while it is pending or going out; a failed one
   * (e.g. left behind by an earlier move) is made pending again with the new
   * text and time. Another chat's id is refused.
   */
  create(
    p: {
      sessionId: string;
      text: string;
      images?: ImageRef[] | undefined;
      id?: string | undefined;
    } & When,
  ) {
    if (p.id !== undefined) {
      const existing = this.deps.raw
        .prepare('SELECT * FROM scheduled_sends WHERE id = ?')
        .get(p.id) as Row | undefined;
      if (existing?.session_id === p.sessionId) {
        if (existing.state !== 'failed') return this.toSend(existing);
        return this.update({
          id: existing.id,
          text: p.text,
          images: p.images,
          sendAt: p.sendAt,
          whenLimitResets: p.whenLimitResets,
        });
      }
      if (existing) {
        throw new ServiceError('INVALID_PARAMS', 'This id is a scheduled message of another chat');
      }
    }
    if (!this.deps.exists(p.sessionId)) {
      throw new ServiceError('NOT_FOUND', `Unknown chat ${p.sessionId}`);
    }
    const images = p.images ?? [];
    if (p.text.trim() === '' && images.length === 0) {
      throw new ServiceError('INVALID_PARAMS', 'A scheduled message needs text or an image');
    }
    const { sendAt, afterReset } = this.when(p, p.sessionId);
    const id = p.id ?? randomUUID();
    this.deps.raw
      .prepare(
        `INSERT INTO scheduled_sends (id, session_id, text, images, send_at, created_at, after_reset)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        p.sessionId,
        p.text,
        images.length > 0 ? JSON.stringify(images) : null,
        sendAt,
        this.deps.now(),
        afterReset ? 1 : 0,
      );
    this.auto?.ownChanged(p.sessionId, sendAt);
    this.changed();
    this.check();
    return this.toSend(this.row(id));
  }

  /** An automatic send; `AutoResumes` already knows it by its id. */
  createAuto(p: { id: string; sessionId: string; sendAt: number; text?: string }): void {
    this.deps.raw
      .prepare(
        `INSERT INTO scheduled_sends (id, session_id, text, images, send_at, created_at, after_reset)
         VALUES (?, ?, ?, NULL, ?, ?, 1)`,
      )
      .run(p.id, p.sessionId, p.text ?? AUTO_RESUME_TEXT, p.sendAt, this.deps.now());
    this.changed();
    this.arm();
  }

  /** The limit an automatic send waits for resets later than thought. */
  moveAuto(id: string, sendAt: number): void {
    this.deps.raw
      .prepare(
        `UPDATE scheduled_sends SET state = 'pending', send_at = ?, error = NULL, late = 0
         WHERE id = ?`,
      )
      .run(sendAt, id);
    this.changed();
    this.arm();
  }

  /** An automatic send nobody wants any more; one on its way is withdrawn if it still can be. */
  dropAuto(id: string): void {
    for (const out of this.inFlight.values()) if (out.id === id) out.dropped = true;
    const { changes } = this.deps.raw.prepare('DELETE FROM scheduled_sends WHERE id = ?').run(id);
    if (Number(changes) === 0) return;
    this.changed();
    this.arm();
  }

  /**
   * Edits a send that has not gone out. A new time also gives a failed send
   * (and one moved after a refusal) a fresh start. An automatic one is the
   * user's own from then on.
   */
  update(p: { id: string; text?: string | undefined; images?: ImageRef[] | undefined } & When) {
    const r = this.row(p.id);
    if (r.state === 'sending') {
      throw new ServiceError('ALREADY_SENT', 'This message has already gone out');
    }
    const text = p.text ?? r.text;
    const images = p.images ?? imagesOf(r.images);
    if (text.trim() === '' && images.length === 0) {
      throw new ServiceError('INVALID_PARAMS', 'A scheduled message needs text or an image');
    }
    const retimed = p.sendAt !== undefined || p.whenLimitResets === true;
    const { sendAt, afterReset } = retimed
      ? this.when(p, r.session_id)
      : { sendAt: r.send_at, afterReset: r.after_reset === 1 };
    this.deps.raw
      .prepare(
        `UPDATE scheduled_sends SET text = ?1, images = ?2, send_at = ?3, after_reset = ?4,
           state = CASE WHEN ?5 THEN 'pending' ELSE state END,
           rescheduled = CASE WHEN ?5 THEN 0 ELSE rescheduled END,
           error = CASE WHEN ?5 THEN NULL ELSE error END,
           late = CASE WHEN ?5 THEN 0 ELSE late END
         WHERE id = ?6`,
      )
      .run(
        text,
        images.length > 0 ? JSON.stringify(images) : null,
        sendAt,
        afterReset ? 1 : 0,
        retimed ? 1 : 0,
        p.id,
      );
    if (this.isAuto(p.id)) this.auto?.released(r.session_id);
    else if (retimed) this.auto?.ownChanged(r.session_id, sendAt);
    this.changed();
    this.check();
    return this.toSend(this.row(p.id));
  }

  cancel(id: string): void {
    const r = this.row(id);
    if (r.state === 'sending') {
      throw new ServiceError('ALREADY_SENT', 'This message has already gone out');
    }
    const auto = this.isAuto(id);
    this.deps.raw.prepare('DELETE FROM scheduled_sends WHERE id = ?').run(id);
    if (auto) this.auto?.released(r.session_id);
    else this.auto?.ownChanged(r.session_id);
    this.changed();
    this.check();
  }

  /** Sends it now, limit or not (the user asked); a failure is this call's error too. */
  async sendNow(id: string): Promise<void> {
    const r = this.row(id);
    if (r.state === 'sending') {
      throw new ServiceError('ALREADY_SENT', 'This message has already gone out');
    }
    if (this.inFlight.has(r.session_id)) {
      throw new ServiceError('BUSY', 'Another scheduled message of this chat is going out');
    }
    await this.fire(r, true);
  }

  /**
   * A turn of `sessionId` ended. Its scheduled message (if it started the
   * turn) is done, unless a usage limit refused it: then it waits for the new
   * reset, once. An automatic one is done either way: `AutoResumes` decides
   * on the next. `stopped`: the user stopped the turn.
   */
  turnEnded(sessionId: string, refused: boolean, stopped = false): void {
    const going = this.inFlight.get(sessionId);
    const out = going?.handed ? going : undefined;
    if (out) {
      this.inFlight.delete(sessionId);
      if (!refused || out.auto) {
        this.deps.raw.prepare('DELETE FROM scheduled_sends WHERE id = ?').run(out.id);
      } else {
        this.refusedAgain(out.id);
      }
      this.changed();
    }
    const was = out && (out.auto ? 'auto' : 'own');
    this.guard('auto-resume', () => this.auto?.turnEnded(sessionId, { refused, stopped, was }));
    this.check();
  }

  /** A chat's status changed: it may be free for its next send, or have stopped mid-turn. */
  statusChanged(sessionId: string, status: ChatStatus): void {
    const out = this.inFlight.get(sessionId);
    const stopped = status === 'failed' || status === 'history' || status === 'paused';
    if (stopped) this.guard('auto-resume', () => this.auto?.stopped(sessionId));
    if (out?.handed && stopped) {
      this.inFlight.delete(sessionId);
      // Whatever the user does drops an automatic one first. One still wanted was cut off
      // by the service stopping (a restart, an update), before Claude answered.
      if (status === 'failed' || (out.auto && !out.dropped)) {
        this.deps.raw
          .prepare(`UPDATE scheduled_sends SET state = 'failed', error = ? WHERE id = ?`)
          .run(CHAT_STOPPED, out.id);
      } else {
        // Ended or reclaimed by the user's choice: the message went out.
        this.deps.raw.prepare('DELETE FROM scheduled_sends WHERE id = ?').run(out.id);
      }
      this.changed();
    }
    // A continued chat that waits on the user leaves its turn to the next one.
    if (stopped || status === 'idle' || (status === 'needsYou' && out?.auto === true)) {
      this.check();
    }
  }

  /** Sends what is due (one per chat that is free), then waits for the next. */
  check(): void {
    if (this.disposed) return;
    this.disarm();
    const now = this.deps.now();
    const due = this.deps.raw
      .prepare(`SELECT * FROM scheduled_sends WHERE state = 'pending' AND send_at <= ? ${ORDER}`)
      .all(now) as Row[];
    const taken = new Set<string>();
    const autos: { r: Row; cutAt: number }[] = [];
    for (const r of due) {
      const cutAt = this.auto?.cutAt(r.id);
      if (cutAt !== undefined) {
        autos.push({ r, cutAt });
        continue;
      }
      if (taken.has(r.session_id)) continue;
      taken.add(r.session_id);
      if (this.blocked(r.session_id)) continue;
      const reset = this.deps.limitResetAt(r.session_id);
      if (reset !== undefined && reset > now) {
        // Known to be refused until then: wait for the reset rather than be refused.
        this.deps.raw
          .prepare('UPDATE scheduled_sends SET send_at = ?, after_reset = 1 WHERE id = ?')
          .run(reset + LIMIT_RESET_MARGIN_MS, r.id);
        this.changed();
        continue;
      }
      void this.fire(r, false).catch(() => {
        // Recorded on the send (`failed` with the reason).
      });
    }
    this.checkAutos(autos, now);
    this.arm();
  }

  /** The due automatic sends, the earliest cut off first, as far as there is room. */
  private checkAutos(due: { r: Row; cutAt: number }[], now: number): void {
    const held = new Set<string>();
    const { auto } = this;
    if (auto) {
      for (const { r } of due.sort((a, b) => a.cutAt - b.cutAt)) {
        if (this.blocked(r.session_id) || auto.isWriting(r.session_id)) continue;
        const reset = auto.resetFor(r.session_id);
        if (reset !== undefined && reset > now) {
          this.deps.raw
            .prepare('UPDATE scheduled_sends SET send_at = ?, late = 0 WHERE id = ?')
            .run(reset + LIMIT_RESET_MARGIN_MS, r.id);
          auto.moved(r.session_id, reset);
          this.changed();
        } else if (this.working(auto.lane(r.session_id)) >= AUTO_RESUME_AT_ONCE) {
          held.add(r.id);
        } else {
          void this.fire(r, false).catch(() => {
            // Recorded on the send (`failed` with the reason).
          });
        }
      }
    }
    const same = held.size === this.held.size && [...held].every((id) => this.held.has(id));
    this.held = held;
    if (!same) this.changed();
  }

  /** How many chats of an account work now because an automatic send continued them. */
  private working(lane: string): number {
    let n = 0;
    for (const [sessionId, out] of this.inFlight) {
      if (!out.auto || this.auto?.lane(sessionId) !== lane) continue;
      if (!this.deps.needsYou?.(sessionId)) n++;
    }
    return n;
  }

  private get auto(): AutoSends | undefined {
    return this.deps.auto?.();
  }

  private isAuto(id: string): boolean {
    return this.auto?.cutAt(id) !== undefined;
  }

  private toSend(r: Row): ScheduledSend {
    return {
      id: r.id,
      sessionId: r.session_id,
      text: r.text,
      imageCount: imagesOf(r.images).length,
      sendAt: r.send_at,
      createdAt: r.created_at,
      state: (STATES.has(r.state) ? r.state : 'failed') as ScheduledSend['state'],
      afterLimitReset: r.after_reset === 1,
      rescheduled: r.rescheduled === 1,
      ...(r.error ? { error: r.error } : {}),
      ...(r.late === 1 ? { late: true } : {}),
      ...(this.isAuto(r.id) ? { auto: true } : {}),
      ...(r.state === 'pending' && this.held.has(r.id) ? { waiting: true } : {}),
    };
  }

  private blocked(sessionId: string): boolean {
    try {
      return this.inFlight.has(sessionId) || this.deps.busy(sessionId);
    } catch (err) {
      this.deps.onError(err, 'scheduled send (busy)');
      return true;
    }
  }

  /** Sends one; `failed` with the reason when it could not go out. */
  private async fire(r: Row, now: boolean): Promise<void> {
    const out: InFlight = {
      id: r.id,
      auto: this.isAuto(r.id),
      dropped: false,
      yielded: false,
      handed: false,
    };
    const wanted = (): boolean => {
      out.yielded = out.auto && !now && this.auto?.isWriting(r.session_id) === true;
      out.handed = !out.dropped && !out.yielded;
      return out.handed;
    };
    const by = now ? 'hand' : out.auto ? 'auto' : 'time';
    this.inFlight.set(r.session_id, out);
    this.deps.raw
      .prepare(`UPDATE scheduled_sends SET state = 'sending', error = NULL WHERE id = ?`)
      .run(r.id);
    this.changed();
    try {
      await this.deps.send(r.session_id, r.text, imagesOf(r.images), wanted, by);
      out.handed = true;
    } catch (err) {
      if (this.inFlight.get(r.session_id) === out) this.inFlight.delete(r.session_id);
      if (!this.disposed) {
        // A team may have reserved the chat while its history was loading.
        if (err instanceof ServiceError && err.code === 'TEAM_BUSY') out.yielded = true;
        // A withdrawn one has no row left, so it fails nowhere.
        this.deps.raw
          .prepare('UPDATE scheduled_sends SET state = ?, error = ? WHERE id = ?')
          .run(...(out.yielded ? ['pending', null] : ['failed', errorText(err)]), r.id);
        this.changed();
        // An automatic one leaves its turn to the next.
        if (out.auto) this.check();
        else this.arm();
      }
      throw err;
    }
    if (this.disposed) return;
    const late = r.late === 1 && !now;
    if (late) this.guard('late note', () => this.deps.noteLate(r.session_id, r.send_at, out.auto));
    this.guard('scheduledSent', () =>
      this.deps.emit({
        event: 'scheduledSent',
        data: {
          sessionId: r.session_id,
          ...this.deps.describe(r.session_id),
          late,
          dueAt: r.send_at,
          ...(out.auto ? { auto: true } : {}),
        },
      }),
    );
  }

  /** The limit refused a send that went out: the new reset once, then `failed`. */
  private refusedAgain(id: string): void {
    const r = this.deps.raw.prepare('SELECT * FROM scheduled_sends WHERE id = ?').get(id) as
      Row | undefined;
    if (!r) return;
    const reset = this.deps.limitResetAt(r.session_id);
    if (r.rescheduled === 1 || reset === undefined) {
      this.deps.raw
        .prepare(`UPDATE scheduled_sends SET state = 'failed', error = ? WHERE id = ?`)
        .run(
          reset === undefined && r.rescheduled !== 1 ? LIMIT_RESET_UNKNOWN : LIMIT_STILL_REACHED,
          id,
        );
      return;
    }
    this.deps.raw
      .prepare(
        `UPDATE scheduled_sends SET state = 'pending', send_at = ?, after_reset = 1,
           rescheduled = 1, late = 0, error = NULL WHERE id = ?`,
      )
      .run(reset + LIMIT_RESET_MARGIN_MS, id);
  }

  private when(p: When, sessionId: string): { sendAt: number; afterReset: boolean } {
    if (p.whenLimitResets === true) {
      const reset = this.deps.limitResetAt(sessionId);
      if (reset === undefined) {
        throw new ServiceError('NO_RESET_TIME', 'When the usage limit resets is not known');
      }
      return { sendAt: reset + LIMIT_RESET_MARGIN_MS, afterReset: true };
    }
    if (p.sendAt === undefined || !Number.isFinite(p.sendAt)) {
      throw new ServiceError('INVALID_PARAMS', 'sendAt or whenLimitResets is required');
    }
    return { sendAt: p.sendAt, afterReset: false };
  }

  private row(id: string): Row {
    const r = this.deps.raw.prepare('SELECT * FROM scheduled_sends WHERE id = ?').get(id) as
      Row | undefined;
    if (!r) throw new ServiceError('NOT_FOUND', 'This scheduled message was sent or cancelled');
    return r;
  }

  /**
   * Waits for the earliest pending send that could go out then. Due ones that
   * can't yet are woken by what they wait for: a status, a turn's end, a send.
   */
  private arm(): void {
    if (this.disposed) return;
    this.disarm();
    const rows = this.deps.raw
      .prepare(
        `SELECT id, session_id, send_at FROM scheduled_sends WHERE state = 'pending' ${ORDER}`,
      )
      .all() as Pick<Row, 'id' | 'session_id' | 'send_at'>[];
    const now = this.deps.now();
    const stuck = (r: Pick<Row, 'id' | 'session_id'>): boolean =>
      this.blocked(r.session_id) ||
      this.held.has(r.id) ||
      (this.isAuto(r.id) && this.auto?.isWriting(r.session_id) === true);
    const next = rows.find((r) => r.send_at > now || !stuck(r));
    if (!next) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, next.send_at - now));
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = undefined;
      this.guard('scheduled sends', () => this.check());
    }, delay);
  }

  private disarm(): void {
    if (this.timer === undefined) return;
    this.deps.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private changed(): void {
    this.guard('scheduled.changed', () =>
      this.deps.emit({ event: 'scheduled.changed', data: { items: this.list() } }),
    );
  }

  private guard(context: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.deps.onError(err, context);
    }
  }
}
