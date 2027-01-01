/**
 * Brings the stored reports of threads to their coordinators, all that gathered
 * as one message. A report is forgotten only once its message was taken. What
 * came of the owner's own turns in threads wakes nobody: it goes along with such
 * a message, or with the owner's next one (`along`), whichever is first.
 */
import { isCodexSession } from '../sdk/providers.js';
import type { Chats } from './coordinator.js';
import { reportsContext, reportsMessage } from './report.js';
import type { PendingReport, ThreadStore } from './store.js';

type Delivery = {
  /** Its message is out. */
  sending: boolean;
  /** Look again after it. */
  again: boolean;
  /** Its message came back before `send` was done. */
  cameBack: boolean;
};

/** What goes along with a message of the owner's to a coordinator. */
export type Along = {
  /** Follows the owner's text; only the agent sees it. */
  text: string;
  /** The coordinator's chat took the message. */
  taken(): void;
  /** It came back after that: the agent never read it. */
  unread(): void;
};

type Deps = {
  store: ThreadStore;
  chats: Pick<Chats, 'send' | 'status'>;
  /** The owner stopped the coordinator: nothing goes to it. */
  held(coordinatorId: string): boolean;
  onError(e: unknown, ctx: string): void;
};

export class Deliveries {
  /** The delivery under way to each coordinator: whether its message is out, and to look again after it. */
  private readonly out = new Map<string, Delivery>();
  /** Reports that were taken but could not be forgotten: they must not go out twice. */
  private readonly taken = new Set<number>();
  /** What the last message to each coordinator brought, should it come back unread. */
  private readonly brought = new Map<string, PendingReport[]>();
  /**
   * Coordinators that gave a message back unread. Sending again at once could go
   * round for ever with a process that always crashes, so `resume` comes first.
   */
  private readonly paused = new Set<string>();

  constructor(private readonly deps: Deps) {}

  /**
   * A report was stored, or the coordinator's turn ended: sends what waits if
   * it can go now. Never rejects; a failed send waits for the next call.
   */
  async deliver(coordinatorId: string): Promise<void> {
    const under = this.out.get(coordinatorId);
    if (under) {
      under.again = true;
      return;
    }
    const mine: Delivery = { sending: false, again: false, cameBack: false };
    this.out.set(coordinatorId, mine);
    do {
      mine.again = false;
      try {
        await this.send(coordinatorId, mine);
      } catch (err) {
        this.deps.onError(err, `bringing reports to ${coordinatorId}`);
      }
      // Set only by what came meanwhile, so a failure alone tries nothing again.
    } while (mine.again);
    this.out.delete(coordinatorId);
  }

  /**
   * The coordinator turned idle. A message that is out left with it idle, so
   * this tells nothing new then; a failing send may even cause it, and trying
   * again for it would never end.
   */
  async idle(coordinatorId: string): Promise<void> {
    if (!this.out.get(coordinatorId)?.sending) await this.deliver(coordinatorId);
  }

  /** The last message came back: the coordinator never read it, so its reports wait again. */
  returned(coordinatorId: string): void {
    this.paused.add(coordinatorId);
    const under = this.out.get(coordinatorId);
    if (under?.sending) {
      under.cameBack = true; // its reports are still stored
      return;
    }
    const reports = this.brought.get(coordinatorId) ?? [];
    this.restore(coordinatorId, reports);
    this.brought.delete(coordinatorId);
  }

  /**
   * The reports that wake nobody, for the message the owner sends now; the others
   * go out after its turn. None that would overtake an older one of its thread.
   */
  along(coordinatorId: string): Along | undefined {
    // Those are in a message that is out: it brings them, or is withdrawn for the owner's.
    if (this.out.get(coordinatorId)?.sending) return undefined;
    const { store } = this.deps;
    const waking = new Set<string>();
    const reports = store.reports(coordinatorId).filter((r) => {
      if (r.wake) waking.add(r.sessionId);
      return !waking.has(r.sessionId) && !this.taken.has(r.id);
    });
    if (reports.length === 0) return undefined;
    return {
      text: reportsContext(
        reports.map((r) => r.text),
        isCodexSession(coordinatorId) ? 'codex' : 'claude',
      ),
      taken: () => this.take(reports),
      unread: () => this.restore(coordinatorId, reports),
    };
  }

  /** Keep original order and skip reports superseded or deleted while in flight. */
  private restore(coordinatorId: string, reports: readonly PendingReport[]): void {
    if (reports.length === 0) return;
    this.deps.store.returnReports(coordinatorId, reports);
    for (const r of reports) this.taken.delete(r.id);
  }

  /** The owner wrote to the coordinator, or a turn of it ended well: it can read again. */
  resume(coordinatorId: string): void {
    this.paused.delete(coordinatorId);
  }

  forget(coordinatorId: string): void {
    this.paused.delete(coordinatorId);
    this.brought.delete(coordinatorId);
  }

  private async send(coordinatorId: string, mine: Delivery): Promise<void> {
    const { store, chats, held } = this.deps;
    if (this.paused.has(coordinatorId)) return;
    const reports = store.reports(coordinatorId).filter((r) => !this.taken.has(r.id));
    if (!reports.some((r) => r.wake) || held(coordinatorId)) return;
    if (chats.status(coordinatorId) !== 'idle') return;
    const allDone = !store
      .of(coordinatorId)
      .some((r) => r.state === 'queued' || r.state === 'working' || r.state === 'needsYou');
    const text = reportsMessage(
      reports.map((r) => r.text),
      isCodexSession(coordinatorId) ? 'codex' : 'claude',
      allDone,
    );
    mine.sending = true;
    mine.cameBack = false;
    try {
      await chats.send(coordinatorId, text, () => !held(coordinatorId));
    } finally {
      mine.sending = false;
    }
    if (mine.cameBack) return;
    this.brought.set(coordinatorId, reports);
    this.take(reports);
  }

  private take(reports: readonly PendingReport[]): void {
    for (const r of reports) this.taken.add(r.id);
    this.deps.store.takeReports([...this.taken]);
    this.taken.clear();
  }
}
