/**
 * Brings the stored reports of threads to their coordinators, all that gathered
 * as one message. A report is forgotten only once its message was taken.
 */
import { isCodexSession } from '../sdk/providers.js';
import type { Chats } from './coordinator.js';
import { reportsMessage } from './report.js';
import type { ThreadStore } from './store.js';

type Deps = {
  store: ThreadStore;
  chats: Pick<Chats, 'send' | 'status'>;
  /** The owner stopped the coordinator: nothing goes to it. */
  held(coordinatorId: string): boolean;
  onError(e: unknown, ctx: string): void;
};

export class Deliveries {
  /** The delivery under way to each coordinator, and whether to look again after it. */
  private readonly out = new Map<string, { again: boolean }>();
  /** Reports that were taken but could not be forgotten: they must not go out twice. */
  private readonly taken = new Set<number>();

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
    const mine = { again: false };
    this.out.set(coordinatorId, mine);
    do {
      mine.again = false;
      try {
        await this.send(coordinatorId);
      } catch (err) {
        this.deps.onError(err, `bringing reports to ${coordinatorId}`);
      }
      // Set only by what came meanwhile, so a failure alone tries nothing again.
    } while (mine.again);
    this.out.delete(coordinatorId);
  }

  /**
   * The coordinator turned idle. A delivery under way began with it idle, so
   * this tells nothing new then; a failing send may even cause it, and trying
   * again for it would never end.
   */
  async idle(coordinatorId: string): Promise<void> {
    if (!this.out.has(coordinatorId)) await this.deliver(coordinatorId);
  }

  private async send(coordinatorId: string): Promise<void> {
    const { store, chats, held } = this.deps;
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
    await chats.send(coordinatorId, text, () => !held(coordinatorId));
    for (const r of reports) this.taken.add(r.id);
    store.takeReports([...this.taken]);
    this.taken.clear();
  }
}
