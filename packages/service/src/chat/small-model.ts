/**
 * Threadgarden's own questions to a small model (chat titles, topics): one
 * tool-less `oneShot` each. Their `claude` processes show in Claude Code's
 * session list, so their session ids are kept here and left out of the
 * external chats.
 */
import { randomUUID } from 'node:crypto';
import type { AgentAdapter, OneShotOptions } from '../sdk/adapter.js';

/** Claude Code's alias of its small fast model (`--model haiku`). */
export const SMALL_MODEL = 'haiku';
/**
 * How long a finished query still counts as Threadgarden's own session: its
 * `claude` process may take seconds to exit and stay in `claude agents` meanwhile.
 */
export const GHOST_GRACE_MS = 15_000;

/** Waits for `operation`, but no longer than until `signal` aborts (it rejects with the reason). */
export const untilAborted = <T>(operation: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });

export class SmallModel {
  private readonly running = new Set<string>();
  private readonly recent = new Map<string, number>();

  constructor(
    private readonly adapter: Pick<AgentAdapter, 'oneShot'>,
    private readonly now: () => number,
  ) {}

  /** The model's answer; rejects at once when `signal` aborts. */
  async ask(o: Omit<OneShotOptions, 'sessionId'>): Promise<string> {
    const sessionId = randomUUID();
    this.running.add(sessionId);
    try {
      return await untilAborted(this.adapter.oneShot({ ...o, sessionId }), o.signal);
    } finally {
      this.running.delete(sessionId);
      this.recent.set(sessionId, this.now());
    }
  }

  /** Finished queries may still appear in the external poller but no longer need the machine. */
  get busy(): boolean {
    return this.running.size > 0;
  }

  /** The session ids of the queries running now or just finished. */
  ids(): string[] {
    for (const [id, at] of this.recent)
      if (this.now() - at >= GHOST_GRACE_MS) this.recent.delete(id);
    return [...this.running, ...this.recent.keys()];
  }
}
