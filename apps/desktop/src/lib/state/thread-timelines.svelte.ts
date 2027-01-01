import type { ChatThread } from '@threadgarden/protocol';
import { untrack } from 'svelte';
import { quietly, type Api } from './api';
import type { TeamTimelineBlock } from './team-timeline';

/** IDs are local to a chat. Keep the original ID for detail reads, even when two turns share it. */
export type DisplayBlock = TeamTimelineBlock & {
  thread?: { sessionId: string; title: string; blockId: string };
};

type Entry = {
  thread: ChatThread;
  turns: DisplayBlock[];
  reading: boolean;
  dirty: boolean;
  failed: boolean;
};

const running = (entry: Entry): boolean =>
  entry.thread.state === 'working' ||
  entry.thread.state === 'needsYou' ||
  entry.turns.some((t) => t.status === 'running');

/**
 * Only while the coordinator's Timeline is visible. Read a few projections at
 * a time without opening the chats, subscribing to their events or marking
 * them seen. Keep settled turns until their thread changes state.
 */
export class ThreadTimelines {
  blocks = $state.raw<DisplayBlock[]>([]);
  live = $state(false);
  loading = $state(false);
  failed = $state(false);
  private entries = new Map<string, Entry>();
  private reading = 0;

  constructor(
    private api: Api,
    private coordinatorId: string,
  ) {}

  update(threads: readonly ChatThread[]): void {
    const next = new Map<string, Entry>();
    for (const thread of threads) {
      if (!thread.hasChat || thread.archived || thread.coordinatorId !== this.coordinatorId)
        continue;
      const previous = this.entries.get(thread.sessionId);
      const entry = previous ?? { thread, turns: [], reading: false, dirty: true, failed: false };
      if (entry.thread.state !== thread.state) entry.dirty = true;
      if (entry.thread.title !== thread.title)
        entry.turns = entry.turns.map((b) => ({
          ...b,
          thread: { ...b.thread!, title: thread.title },
        }));
      entry.thread = thread;
      next.set(thread.sessionId, entry);
    }
    this.entries = next;
    this.run();
  }

  refresh(all = false): void {
    for (const entry of this.entries.values()) {
      if (!entry.reading && (all || running(entry))) entry.dirty = true;
    }
    this.run();
  }

  close(): void {
    this.entries.clear();
  }

  private run(): void {
    const entries = Array.from(this.entries.values());
    for (const entry of entries) {
      if (this.reading >= 2) break;
      if (entry.dirty && !entry.reading) void this.read(entry);
    }
    this.live = entries.some(running);
    this.loading = entries.some((e) => e.reading || e.dirty);
    this.failed = entries.some((e) => e.failed);
    // A summary refresh or a read starting should not re-lay out the entire timeline.
    const previous = untrack(() => this.blocks);
    const next = entries.flatMap((e) => e.turns);
    if (previous.length !== next.length || next.some((b, i) => previous[i] !== b))
      this.blocks = next;
  }

  private async read(entry: Entry): Promise<void> {
    const { sessionId } = entry.thread;
    entry.dirty = false;
    entry.reading = true;
    this.reading++;
    try {
      const { blocks, pending } = await this.api.request('chat.timeline', {
        sessionId,
        turnsOnly: true,
      });
      // Older services ignore turnsOnly and can start background subagent reads.
      if (pending) quietly(this.api.request('chat.timelineClose', { sessionId }));
      const { title, agent } = entry.thread;
      entry.turns = blocks
        .filter(
          (b) =>
            b.kind === 'turn' &&
            b.startedAt !== undefined &&
            (b.endedAt !== undefined || b.status === 'running'),
        )
        .map((b) => ({
          ...b,
          id: `thread:${sessionId}:${b.id}`,
          provider: agent,
          thread: { sessionId, title, blockId: b.id },
        }));
      entry.failed = false;
    } catch {
      entry.failed = true;
    } finally {
      this.reading--;
      entry.reading = false;
      if (this.entries.size) this.run();
    }
  }
}
