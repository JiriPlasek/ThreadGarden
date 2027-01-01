import type { ChatSummary, ChatThread, ChatThreadState } from '@threadgarden/protocol';
import type { Api } from './api';

export const threadGroups = [
  ['Needs you', ['needsYou']],
  ['Ready for review', ['ready']],
  ['Working', ['working']],
  ['Queued', ['queued']],
  ['Stopped', ['failed', 'stopped', 'interrupted']],
  ['Done', ['done']],
] as const satisfies readonly [string, readonly ChatThreadState[]][];

export const canStopThread = (t: ChatThread): boolean =>
  t.state === 'working' || t.state === 'needsYou' || t.state === 'queued';

export type ThreadEntry = ChatThread & { summary?: ChatSummary | undefined };

/** Only newer services can move stopped queue entries that have no chat to move. */
export const canMoveStopped = (t: ChatThread): boolean =>
  t.canArchive === true && t.state === 'stopped' && t.hasChat === false;

export async function moveStopped(
  api: Api,
  threads: readonly ChatThread[],
  bucket: 'active' | 'archived',
): Promise<void> {
  if (api.status !== 'open') throw new Error('Reconnect to manage these threads.');
  if (!threads.length || !threads.every(canMoveStopped))
    throw new Error('Only stopped threads that never started can be moved here.');
  const { skipped } = await api.request('chat.setBucket', {
    sessionIds: threads.map((t) => t.sessionId),
    bucket,
    stoppedThreadsOnly: true,
  });
  if (skipped.length)
    throw new Error('Some threads could not be moved. Refresh the thread list and try again.');
}

/** A panel subscribes only while visible. All IDs here belong to its own machine. */
export class ChatThreads {
  items = $state.raw<ThreadEntry[]>([]);
  loading = $state(false);
  online = $state(false);
  error = $state('');
  private generation = 0;
  private again = false;

  constructor(
    private api: Api,
    private coordinatorId: string,
  ) {}

  watch(): () => void {
    const off = this.api.on('sessions.changed', ({ sessionIds }) => {
      if (
        sessionIds.includes(this.coordinatorId) ||
        this.items.some((t) => sessionIds.includes(t.sessionId))
      )
        void this.refresh();
    });
    const status = (s: Api['status']) => {
      this.online = s === 'open';
      if (this.online) void this.refresh();
      else this.cancel();
    };
    const offStatus = this.api.onStatus(status);
    status(this.api.status);
    return () => {
      off();
      offStatus();
      this.cancel();
    };
  }

  private cancel() {
    this.generation++;
    this.loading = this.again = false;
  }

  refresh = async (): Promise<void> => {
    if (!this.online) return;
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    const generation = ++this.generation;
    try {
      const { items } = await this.api.request('chatThreads.list', {
        sessionId: this.coordinatorId,
      });
      if (generation !== this.generation) return;
      const sessionIds = items.map((t) => t.sessionId);
      const summaries = sessionIds.length
        ? (await this.api.request('sessions.summaries', { sessionIds })).items
        : [];
      if (generation !== this.generation) return;
      const byId = new Map(summaries.map((s) => [s.sessionId, s]));
      this.items = items.map((t) => {
        const summary = byId.get(t.sessionId);
        return { ...t, title: summary?.title ?? t.title, summary };
      });
      this.error = '';
    } catch (e) {
      if (generation === this.generation) this.error = e instanceof Error ? e.message : String(e);
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        if (this.again) {
          this.again = false;
          void this.refresh();
        }
      }
    }
  };

  async stop(child?: string): Promise<void> {
    if (!this.online) throw new Error('Reconnect to stop threads.');
    try {
      await this.api.request(child ? 'chatThreads.stop' : 'chatThreads.stopAll', {
        sessionId: child ?? this.coordinatorId,
      });
    } finally {
      void this.refresh();
    }
  }
}
