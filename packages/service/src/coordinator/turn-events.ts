/**
 * Tells the coordinator what the chats' processes do, in order and only once a
 * session has finished with the message it was handling: a report sent from
 * inside that would re-enter it.
 *
 * It also keeps back the end of a turn that a usage limit refused while the
 * chat will go on by itself: that turn isn't over.
 */
import type { ChatStatus } from '@threadgarden/protocol';

type Event = { sessionId: string } & ({ status: ChatStatus } | { ok: boolean });

type Deps = {
  statusChanged(sessionId: string, status: ChatStatus): void;
  turnEnded(sessionId: string, ok: boolean): Promise<void>;
  /** A usage limit cut the chat off, and it will be continued by itself. */
  continues(sessionId: string): boolean;
  onError(e: unknown, ctx: string): void;
};

const isTurn = (s: ChatStatus): boolean => s === 'working' || s === 'needsYou';
/** The process is gone, and no `result` will follow. */
const isGone = (s: ChatStatus): boolean => s === 'failed' || s === 'paused' || s === 'history';

export class TurnEvents {
  private queue: Event[] = [];
  /** Each chat's last status: a repeated one (its header changed, say) is no news. */
  private readonly last = new Map<string, ChatStatus>();
  /** Chats whose turn has begun and whose end was not told. */
  private readonly open = new Set<string>();
  /** Chats whose turn a usage limit refused, until they go on or it is clear that they won't. */
  private readonly limited = new Set<string>();
  private closed = false;

  constructor(private readonly deps: Deps) {}

  statusChanged(sessionId: string, status: ChatStatus): void {
    // At once: the sends change in the same moment, and the chat goes on now.
    if (isTurn(status)) this.limited.delete(sessionId);
    if (this.last.get(sessionId) === status) return;
    if (status === 'history') this.last.delete(sessionId);
    else this.last.set(sessionId, status);
    if (isTurn(status)) this.open.add(sessionId);
    this.push({ sessionId, status });
    if (isGone(status) && this.open.has(sessionId)) this.turnEnded(sessionId, false);
  }

  /** The turn is over, and so is any wait for the chat's agents. */
  turnEnded(sessionId: string, ok: boolean): void {
    this.open.delete(sessionId);
    this.push({ sessionId, ok });
  }

  /** The scheduled sends or the limits changed, or time passed: a chat may not be continued after all. */
  limitsChanged(): void {
    if (this.limited.size > 0) setImmediate(() => this.checkLimited());
  }

  /** Before a message goes to the chat: what came earlier is of the turn before it. */
  flush(sessionId: string): void {
    const own = this.queue.filter((e) => e.sessionId === sessionId);
    this.queue = this.queue.filter((e) => e.sessionId !== sessionId);
    for (const e of own) this.tell(e);
  }

  /** The owner writes: a turn that was stopped may still run, and is theirs from the next status on. */
  ownerWrites(sessionId: string): void {
    this.flush(sessionId);
    this.last.delete(sessionId);
  }

  /** The chat was deleted. */
  forget(sessionId: string): void {
    this.queue = this.queue.filter((e) => e.sessionId !== sessionId);
    this.last.delete(sessionId);
    this.open.delete(sessionId);
    this.limited.delete(sessionId);
  }

  close(): void {
    this.closed = true;
    this.queue = [];
    this.limited.clear();
  }

  private push(e: Event): void {
    if (this.closed) return;
    this.queue.push(e);
    // Two turns of the event loop: auto-resume decides about a refused turn in the next
    // one, and both the chat's idle and its turn's end must find that decision made.
    setImmediate(() =>
      setImmediate(() => {
        while (this.queue.includes(e)) this.tell(this.queue.shift()!);
      }),
    );
  }

  private tell(e: Event): void {
    const { sessionId } = e;
    const { deps, limited } = this;
    try {
      if ('status' in e) {
        deps.statusChanged(sessionId, e.status);
      } else if (deps.continues(sessionId)) {
        limited.add(sessionId);
      } else {
        this.end(sessionId, e.ok);
      }
    } catch (err) {
      deps.onError(err, `following the chat ${sessionId}`);
    }
  }

  private end(sessionId: string, ok: boolean): void {
    this.limited.delete(sessionId);
    this.deps
      .turnEnded(sessionId, ok)
      .catch((err: unknown) => this.deps.onError(err, `ending a turn of ${sessionId}`));
  }

  private checkLimited(): void {
    for (const id of [...this.limited]) {
      try {
        if (!this.deps.continues(id)) this.end(id, false);
      } catch (err) {
        this.deps.onError(err, `following the chat ${id}`);
      }
    }
  }
}
