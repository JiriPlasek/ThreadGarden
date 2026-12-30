/**
 * Sends the coordinator's further messages to its threads. A text is taken by
 * the chat, or goes back to `nextMessage`, or its failure is told, or a stop
 * drops it: never silently gone, never sent twice.
 */
import { THREAD_MESSAGES_MAX } from '@threadgarden/protocol';
import type { Chats } from './coordinator.js';
import { followUpMessage } from './report.js';
import type { ThreadRow, ThreadStore } from './store.js';

/** Where a thread rests when no turn runs in it. */
type Rest = Pick<ThreadRow, 'state' | 'error'>;

/** A message on its way. The thread counts as working until it arrives, whatever ends meanwhile. */
type Sending = {
  /** The thread was stopped: that drops the message, which has no say in the thread any more. */
  stopped: boolean;
  /** Stop, on the thread or the coordinator, came before the chat took it. */
  withdrawn: boolean;
  /** Where the thread goes without this message; absent while the turn before it runs on. */
  rest?: Rest;
  /** A turn ended since, and none began after it. */
  ended: boolean;
};

type Deps = {
  store: ThreadStore;
  chats: Pick<Chats, 'send' | 'status'>;
  held(coordinatorId: string): boolean;
  set(row: ThreadRow, patch: Partial<ThreadRow>): void;
  /** Whether a turn's end is being measured, which then sets the state. */
  isEnding(sessionId: string): boolean;
  /** The chat took a message, and its turn runs. */
  began(sessionId: string): void;
  /** The chat took a message, maybe of a thread that was stopped just then. */
  taken(sessionId: string): Promise<void>;
  /** The chat did not; its thread is not on the way any more. */
  refused(sessionId: string): void;
  /** A waiting message can't be sent, and nothing will send it later. */
  failed(sessionId: string, err: unknown): Promise<void>;
  /** A thread came to rest, so its place is free. */
  rested(coordinatorId: string): void;
  onError(e: unknown, ctx: string): void;
};

const isRunning = (s: string | undefined): boolean => s === 'working' || s === 'needsYou';

export class ThreadMessages {
  private readonly sending = new Map<string, Sending>();
  /** The last of each thread's `inOrder` calls. */
  private readonly last = new Map<string, Promise<unknown>>();
  /** Starts of threads, which messages wait for. */
  private readonly starts = new Map<string, Promise<void>>();

  constructor(private readonly deps: Deps) {}

  /** Runs `run` after the thread's earlier calls, and once its start is settled. */
  async inOrder(sessionId: string, run: () => Promise<void>): Promise<void> {
    const before = this.last.get(sessionId) ?? Promise.resolve();
    const next = async () => {
      // Another may begin while this waits.
      while (this.starts.has(sessionId)) await this.starts.get(sessionId);
      await run();
    };
    const mine = before.then(next, next);
    this.last.set(sessionId, mine);
    try {
      await mine;
    } finally {
      if (this.last.get(sessionId) === mine) this.last.delete(sessionId);
    }
  }

  /** The thread's chat is being made, or its waiting message sent; `start` never rejects. */
  starting(sessionId: string, start: Promise<void>): void {
    const mine = start.finally(() => {
      if (this.starts.get(sessionId) === mine) this.starts.delete(sessionId);
    });
    this.starts.set(sessionId, mine);
  }

  /** A message is out, also one a stop dropped: the chat may take it yet. */
  isOut(sessionId: string): boolean {
    return this.sending.has(sessionId);
  }

  /** A message is on its way whose turn is still to come. */
  isSending(sessionId: string): boolean {
    return this.wanted(sessionId) !== undefined;
  }

  /** The turn before the message on its way is over, and the next has not begun. */
  isBetweenTurns(sessionId: string): boolean {
    return this.wanted(sessionId)?.ended ?? false;
  }

  turnBegan(sessionId: string): void {
    const sending = this.wanted(sessionId);
    if (!sending) return;
    sending.rest ??= { state: 'ready', error: null };
    sending.ended = false;
  }

  turnEnded(sessionId: string, state: ThreadRow['state']): void {
    const sending = this.wanted(sessionId);
    if (sending) Object.assign(sending, { rest: { state, error: null }, ended: true });
  }

  stop(sessionId: string): void {
    const sending = this.sending.get(sessionId);
    if (sending) sending.stopped = true;
  }

  private wanted(sessionId: string): Sending | undefined {
    const sending = this.sending.get(sessionId);
    return sending?.stopped ? undefined : sending;
  }

  /**
   * Sends `text` at once. Throws when the place can't be stored. Rejects when
   * it was not taken; it is not spent then, and what waited in `row` before
   * waits again.
   */
  send(row: ThreadRow, text: string): Promise<void> {
    const sending = this.claim(row, { messagesLeft: row.messagesLeft - 1 });
    return this.handOver(row, text, sending).catch((err: unknown) => {
      this.putBack(row, sending, 1);
      throw err;
    });
  }

  /**
   * Sends the message `row` waited with. Throws at once when its place can't be
   * stored; after that only a failed write rejects.
   */
  sendWaiting(row: ThreadRow, text: string): Promise<void> {
    const sending = this.claim(row, {});
    return this.handOver(row, text, sending).catch(async (err: unknown) => {
      // It waits on after a withdrawal, and when the owner's turn came first. Any other
      // failure is told, and the message stays spent: the two could go round for ever.
      const waits =
        sending.stopped ||
        sending.withdrawn ||
        this.deps.isEnding(row.sessionId) ||
        isRunning(this.deps.chats.status(row.sessionId));
      if (waits) this.putBack(row, sending, 0);
      else await this.deps.failed(row.sessionId, err);
    });
  }

  /** Takes the place before the message goes: its turn is then known as the coordinator's. */
  private claim(row: ThreadRow, patch: Partial<ThreadRow>): Sending {
    const { sessionId, state, error } = row;
    const running = isRunning(state);
    const sending: Sending = {
      stopped: false,
      withdrawn: false,
      ended: false,
      ...(!running && { rest: { state, error } }),
    };
    // First: a stop may come from inside `set`.
    this.sending.set(sessionId, sending);
    try {
      this.deps.set(row, {
        state: running ? state : 'working',
        turnBy: 'coordinator',
        error: null,
        nextMessage: null,
        ...patch,
      });
    } catch (err) {
      this.sending.delete(sessionId);
      throw err;
    }
    return sending;
  }

  /** Rejects only when the chat did not take it. */
  private async handOver(row: ThreadRow, text: string, sending: Sending): Promise<void> {
    const { chats, held, taken, refused, onError } = this.deps;
    const { sessionId, coordinatorId, agent } = row;
    try {
      await chats.send(sessionId, followUpMessage(text, agent), () => {
        sending.withdrawn = sending.stopped || held(coordinatorId);
        return !sending.withdrawn;
      });
    } catch (err) {
      this.sending.delete(sessionId);
      refused(sessionId);
      throw err;
    }
    this.sending.delete(sessionId);
    try {
      if (!sending.stopped) this.arrived(row, sending);
      await taken(sessionId);
    } catch (err) {
      // The thread keeps its place: it can still end or be stopped.
      onError(err, `after a message to thread ${sessionId}`);
    }
  }

  private arrived({ sessionId }: ThreadRow, sending: Sending): void {
    const { store, chats, set, isEnding, began, rested } = this.deps;
    if (isRunning(chats.status(sessionId))) {
      began(sessionId);
      return;
    }
    const now = store.get(sessionId);
    if (!now || !sending.rest || !sending.ended || isEnding(sessionId)) return;
    // The turn that took it has ended already.
    set(now, { ...sending.rest, turnBy: null });
    rested(now.coordinatorId);
  }

  /** The message was not taken: what waited in `before` waits again, unless a stop dropped it. */
  private putBack(before: ThreadRow, sending: Sending, refund: number): void {
    const { store, chats, set, isEnding, rested } = this.deps;
    const { sessionId, coordinatorId, nextMessage } = before;
    const { rest, stopped } = sending;
    const now = store.get(sessionId);
    if (!now) return;
    const messagesLeft = Math.min(THREAD_MESSAGES_MAX, now.messagesLeft + refund);
    if (stopped) {
      set(now, { messagesLeft });
    } else if (!rest || isEnding(sessionId) || isRunning(chats.status(sessionId))) {
      // A turn runs, or its end is being measured: that end queues what waits.
      set(now, { messagesLeft, nextMessage, turnBy: rest ? 'owner' : before.turnBy });
    } else {
      const next: Rest = nextMessage === null ? rest : { state: 'queued', error: null };
      set(now, { messagesLeft, nextMessage, turnBy: null, ...next });
      rested(coordinatorId);
    }
  }
}
