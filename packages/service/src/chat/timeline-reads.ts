import type { ChatItem, TimelineActivity, TimelineBlock } from '@threadgarden/protocol';
import type { AgentAdapter, HistoryOptions } from '../sdk/adapter.js';
import { Normalizer } from './normalize.js';
import type { TimelineProjection } from './timeline.js';
import { timelineActivity } from './timeline-activity.js';

/**
 * How long one Timeline read keeps a chat "shown". The desktop asks again on
 * every change and every 5 s while something runs, and says when the user
 * leaves (`chat.timelineClose`); a desktop that cannot (a machine without the
 * method) just stops asking, and agent reads not yet started are skipped.
 */
export const TIMELINE_LEASE_MS = 30_000;
/** Items per `chat.timelineDetail` page. */
export const TIMELINE_PAGE = 100;
/** SDK messages per subagent read while paging an agent's details. */
const SUBAGENT_PAGE = 250;
/** The first answer waits this long for agents' activity, then answers `pending`. */
const AGENT_WAIT_MS = 1_000;
/** An agent that may still change (running, or never settled) is read again at most this often. */
const AGENT_RECHECK_MS = 60_000;
/** Subagent transcripts read at once for activity, service-wide. */
const AGENT_READERS = 2;
/** Memory for cached agent activity (rough chars), across chats. */
const AGENT_CACHE_CHARS = 2 * 1024 * 1024;
/** Agents whose details stay paged in memory (one inspector per pane, roughly). */
const DETAIL_READERS = 2;
/** Memory for paged agent details (rough chars). */
const DETAIL_CHARS = 8 * 1024 * 1024;
/** A running agent's open details look for new steps at most this often. */
const DETAIL_RECHECK_MS = 10_000;
/** An agent with no known end is taken as done (its footer shown) after this long without a step. */
const QUIET_AS_DONE_MS = 10 * 60_000;

export type TimelineReadsDeps = {
  adapter: Pick<AgentAdapter, 'getSubagentMessages'>;
  historyOf: (sessionId: string) => HistoryOptions;
  now: () => number;
  onError: (err: unknown, context: string) => void;
  /** Rough memory weight of an item (the history cache's measure). */
  itemChars: (item: ChatItem) => number;
  /** Overrides `AGENT_WAIT_MS` (tests). */
  agentWaitMs?: number;
};

type AgentHit = {
  signature: string;
  readAt: number;
  activity: TimelineActivity | undefined;
  /** The last read failed: it is retried after `AGENT_RECHECK_MS`, not on every refresh. */
  failed: boolean;
  read: Promise<void> | undefined;
  chars: number;
  /** What `agentChars` counts for it. */
  counted: number;
};

type DetailReader = {
  signature: string;
  normalizer: Normalizer;
  items: ChatItem[];
  index: Map<string, number>;
  /** SDK messages read so far (the next page's offset). */
  read: number;
  done: boolean;
  /** When a read last reached the transcript's end (or failed). */
  checkedAt: number;
  /** When a read last found new messages. */
  grewAt: number;
  /** The last read failed: tried again after `DETAIL_RECHECK_MS`. */
  failed: boolean;
  finished: boolean;
  chars: number;
  queue: Promise<unknown>;
};

/** Running, or launched in the background with no end known yet: its transcript may grow. */
const mayChange = (b: TimelineBlock): boolean =>
  b.status === 'running' || (b.status === 'unknown' && b.endedAt === undefined);

/**
 * The Timeline's reads of subagent transcripts: their activity strips (cached
 * across chats within a memory budget, read again only on evidence of a
 * change) and their paged details. Nothing here runs unless a Timeline read
 * asks for it.
 */
export const createTimelineReads = (deps: TimelineReadsDeps) => {
  const leases = new Map<string, number>();
  const agents = new Map<string, AgentHit>();
  let agentChars = 0;
  const readers = new Map<string, DetailReader>();
  let detailChars = 0;
  let reading = 0;
  /** Reads waiting for a slot, per chat. */
  const queues = new Map<string, ((go: boolean) => void)[]>();
  /** Reads under way, per chat. */
  const active = new Map<string, number>();

  const dropReaders = (sessionId: string): void => {
    for (const [key, reader] of readers) {
      if (!key.startsWith(`${sessionId}\n`)) continue;
      detailChars -= reader.chars;
      readers.delete(key);
    }
  };

  /** A Timeline read of `sessionId`: it is shown for another lease; lapsed leases let go. */
  const touch = (sessionId: string): void => {
    const now = deps.now();
    for (const [id, until] of leases) {
      if (until > now) continue;
      leases.delete(id);
      dropReaders(id);
    }
    leases.set(sessionId, now + TIMELINE_LEASE_MS);
  };
  const shown = (sessionId: string): boolean => (leases.get(sessionId) ?? -Infinity) > deps.now();

  /**
   * Starts waiting reads while slots are free: the chat with the fewest reads under
   * way first, round-robin, so one chat's backlog (hundreds of agents) never holds
   * every slot while another chat's Timeline waits.
   */
  const startWaiting = (): void => {
    while (reading < AGENT_READERS) {
      let pick: string | undefined;
      for (const id of queues.keys())
        if (pick === undefined || (active.get(id) ?? 0) < (active.get(pick) ?? 0)) pick = id;
      if (pick === undefined) return;
      const queue = queues.get(pick)!;
      const go = queue.shift()!;
      queues.delete(pick);
      if (queue.length > 0) queues.set(pick, queue); // to the back of the line
      reading++;
      active.set(pick, (active.get(pick) ?? 0) + 1);
      go(true);
    }
  };
  /** Runs `run` in a read slot; false when `sessionId`'s Timeline closed before its turn. */
  const limited = async (sessionId: string, run: () => Promise<void>): Promise<boolean> => {
    const go = await new Promise<boolean>((resolve) => {
      const queue = queues.get(sessionId);
      if (queue) queue.push(resolve);
      else queues.set(sessionId, [resolve]);
      startWaiting();
    });
    if (!go) return false;
    try {
      await run();
      return true;
    } finally {
      reading--;
      const left = (active.get(sessionId) ?? 1) - 1;
      if (left > 0) active.set(sessionId, left);
      else active.delete(sessionId);
      startWaiting();
    }
  };
  /** Drops `sessionId`'s waiting reads at once. */
  const cancel = (sessionId: string): void => {
    const queue = queues.get(sessionId) ?? [];
    queues.delete(sessionId);
    for (const go of queue) go(false);
  };

  const keep = (key: string, hit: AgentHit): void => {
    const old = agents.get(key);
    if (old) agentChars -= old.counted;
    agents.delete(key);
    agents.set(key, hit);
    hit.counted = hit.chars;
    agentChars += hit.counted;
    for (const [k, h] of agents) {
      if (agentChars <= AGENT_CACHE_CHARS || k === key) break;
      if (h.read) continue;
      agentChars -= h.counted;
      agents.delete(k);
    }
  };

  const readActivity = (
    sessionId: string,
    agentId: string,
    key: string,
    block: TimelineBlock,
    signature: string,
    previous: AgentHit | undefined,
  ): AgentHit => {
    const { startedAt, endedAt } = block;
    const running = block.status === 'running';
    const hit: AgentHit = {
      signature,
      readAt: deps.now(),
      activity: previous?.activity,
      failed: false,
      read: undefined,
      chars: previous?.chars ?? 200,
      counted: 0,
    };
    hit.read = limited(sessionId, async () => {
      // The user left the Timeline before this read's turn came: skip it, read it next time.
      if (!shown(sessionId)) {
        hit.signature = '';
        return;
      }
      const messages = await deps.adapter.getSubagentMessages!(
        sessionId,
        agentId,
        deps.historyOf(sessionId),
      );
      const n = new Normalizer({ turnEnds: true, observe: true });
      const byId = new Map<string, ChatItem>();
      for (const message of messages)
        for (const item of n.push(message).items) byId.set(item.id, item);
      hit.activity = timelineActivity(
        [...byId.values()],
        n.activityTimes(),
        startedAt,
        endedAt,
        running ? deps.now() : undefined,
      );
      hit.chars = 200 + (hit.activity?.bins.length ?? 0);
    })
      .then((ran) => {
        if (!ran) hit.signature = ''; // closed before its turn: read it next time
      })
      .catch((err: unknown) => {
        // A missing or unreadable child transcript must not hide its parent's timeline.
        hit.failed = true;
        hit.readAt = deps.now();
        deps.onError(err, `timeline activity for ${sessionId}/${agentId}`);
      })
      .finally(() => {
        hit.read = undefined;
        if (agents.get(key) === hit) keep(key, hit); // its size is known now
      });
    keep(key, hit);
    return hit;
  };

  /**
   * `projection`'s blocks with each agent's activity from its own transcript.
   * An agent is read when it has none cached yet, when it settled since, or,
   * while it may still change, at most once a minute when it runs live or its
   * parent chat changed (`parentRevision`). Reads beyond `AGENT_WAIT_MS` go on
   * in the background (`pending`).
   */
  const withAgentActivity = async (
    sessionId: string,
    projection: TimelineProjection,
    parentRevision: string,
  ): Promise<{ blocks: TimelineBlock[]; pending: boolean }> => {
    const now = deps.now();
    const reads: Promise<void>[] = [];
    const awaited: string[] = [];
    const keys = new Map<string, string>();
    if (deps.adapter.getSubagentMessages) {
      for (const block of projection.blocks) {
        const agentId = projection.agents.get(block.id);
        if (block.kind !== 'agent' || !agentId || block.startedAt === undefined) continue;
        // A running agent whose steps stream into this chat already shows them.
        if (
          block.status === 'running' &&
          (projection.items.get(block.id) ?? []).some(
            (i) =>
              'parentToolUseId' in i &&
              i.parentToolUseId &&
              (i.kind === 'toolCall' || i.kind === 'assistantText' || i.kind === 'thinking'),
          )
        )
          continue;
        // Per block too: a resumed workflow's replayed agent is a second block of one agent.
        const key = `${sessionId}\n${agentId}\n${block.id}`;
        keys.set(block.id, key);
        const open = mayChange(block);
        const signature = !open
          ? `${block.startedAt}:${block.endedAt}:${block.status}`
          : block.status === 'running'
            ? `${block.startedAt}:running:${Math.floor(now / AGENT_RECHECK_MS)}`
            : `${block.startedAt}:open:${parentRevision}`;
        let hit = agents.get(key);
        const recent = hit !== undefined && now - hit.readAt < AGENT_RECHECK_MS;
        const stale =
          !hit ||
          (hit.failed
            ? !recent
            : hit.signature !== signature && (!open || !recent || !hit.signature));
        if (stale && !hit?.read) hit = readActivity(sessionId, agentId, key, block, signature, hit);
        if (hit?.read) {
          reads.push(hit.read);
          awaited.push(key);
        }
      }
    }
    let pending = false;
    if (reads.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), deps.agentWaitMs ?? AGENT_WAIT_MS);
        timer.unref?.();
      });
      pending = !(await Promise.race([Promise.all(reads).then(() => true), late]));
      clearTimeout(timer);
      // A read skipped or cancelled (another client closed this chat's Timeline while
      // this one still shows it) is not done: asking again renews the lease and reads it.
      if (awaited.some((key) => agents.get(key)?.signature === '')) pending = true;
    }
    const blocks = projection.blocks.map((block) => {
      const key = keys.get(block.id);
      const activity = key === undefined ? undefined : agents.get(key)?.activity;
      if (!activity) return block;
      const next = { ...block, activity };
      if (
        block.status === 'unknown' &&
        block.endedAt === undefined &&
        activity.endedAt > activity.startedAt
      )
        next.endedAt = activity.endedAt;
      return next;
    });
    return { blocks, pending };
  };

  const settle = (key: string, reader: DetailReader, chars: number): void => {
    reader.chars += chars;
    if (readers.get(key) === reader) detailChars += chars;
  };

  /**
   * One page of a block's messages from `offset`, preceded by any earlier item
   * this read updated (a tool's result arriving a page later): the caller
   * upserts by id. An agent's transcript is paged through the SDK and kept
   * normalized, so a further page reads only what follows; a block that
   * changed reads its transcript's new tail. A turn's items are the
   * projection's.
   */
  const detail = async (
    sessionId: string,
    projection: TimelineProjection,
    blockId: string,
    offset: number,
  ): Promise<{ items: ChatItem[]; hasMore: boolean }> => {
    const known = projection.items.get(blockId) ?? [];
    const page = (items: readonly ChatItem[], refreshed: ChatItem[] = []) => ({
      items: [...refreshed, ...items.slice(offset, offset + TIMELINE_PAGE)],
      hasMore: offset + TIMELINE_PAGE < items.length,
    });
    const agentId = projection.agents.get(blockId);
    const block = projection.blocks.find((b) => b.id === blockId);
    const getSubagentMessages = deps.adapter.getSubagentMessages?.bind(deps.adapter);
    if (!agentId || !block || !getSubagentMessages) return page(known);
    const key = `${sessionId}\n${agentId}`;
    const signature = `${block.status}:${block.endedAt ?? ''}:${block.toolCount}`;
    let reader = readers.get(key);
    if (reader) readers.delete(key);
    else
      reader = {
        signature,
        normalizer: new Normalizer({ turnEnds: true }),
        items: [],
        index: new Map(),
        read: 0,
        done: false,
        checkedAt: 0,
        grewAt: deps.now(),
        failed: false,
        finished: false,
        chars: 0,
        queue: Promise.resolve(),
      };
    readers.set(key, reader);
    for (const [k, r] of readers) {
      if ((readers.size <= DETAIL_READERS && detailChars <= DETAIL_CHARS) || k === key) break;
      detailChars -= r.chars;
      readers.delete(k);
    }
    const now = deps.now();
    if (reader.signature !== signature) {
      // It changed since: its transcript may have grown.
      reader.signature = signature;
      reader.done = false;
    } else if (
      reader.done &&
      (mayChange(block) || reader.failed) &&
      now - reader.checkedAt >= DETAIL_RECHECK_MS
    ) {
      // Still running (steps that do not stream into the chat, a background agent's or a
      // text-only one, change nothing above), or the last read failed: look again now and then.
      reader.done = false;
    }
    const r = reader;
    const run = async () => {
      const refreshed = new Map<string, ChatItem>();
      const upsert = (item: ChatItem): void => {
        const at = r.index.get(item.id);
        if (at === undefined) {
          r.index.set(item.id, r.items.length);
          r.items.push(item);
          settle(key, r, deps.itemChars(item));
        } else {
          r.items[at] = item;
          if (at < offset) refreshed.set(item.id, item);
        }
      };
      try {
        while (r.items.length <= offset + TIMELINE_PAGE && !r.done) {
          const messages = await getSubagentMessages(sessionId, agentId, {
            ...deps.historyOf(sessionId),
            limit: SUBAGENT_PAGE,
            offset: r.read,
          });
          r.read += messages.length;
          r.failed = false;
          if (messages.length > 0) r.grewAt = now;
          if (messages.length < SUBAGENT_PAGE) {
            r.done = true;
            r.checkedAt = now;
          }
          for (const m of messages) for (const item of r.normalizer.push(m).items) upsert(item);
        }
        // Its last turn's footer once it is known to have ended, or, with no known end
        // (it may run on outside Threadgarden), once nothing happened for a long while.
        if (
          r.done &&
          !r.finished &&
          (!mayChange(block) || (block.status !== 'running' && now - r.grewAt >= QUIET_AS_DONE_MS))
        ) {
          r.finished = true;
          for (const item of r.normalizer.finish().items) upsert(item);
        }
      } catch (err) {
        // One unreadable agent (a deleted child thread, a missing transcript) must not
        // break the details panel: show what is known, and try again in a while, not
        // on every request.
        deps.onError(err, `timeline detail for ${sessionId}/${agentId}`);
        r.done = true;
        r.failed = true;
        r.checkedAt = now;
      }
      // No saved transcript (yet): what the chat itself shows of the agent.
      const answer = r.items.length === 0 ? page(known) : page(r.items, [...refreshed.values()]);
      // The budget holds after the read too, by letting the others go. Never this one:
      // its next page would read the transcript from the start again (it is freed when
      // its Timeline closes or another agent's details are read).
      for (const [k, other] of readers) {
        if (detailChars <= DETAIL_CHARS) break;
        if (k === key) continue;
        detailChars -= other.chars;
        readers.delete(k);
      }
      return answer;
    };
    const result = r.queue.then(run, run);
    r.queue = result.catch(() => undefined);
    return result;
  };

  return {
    touch,
    shown,
    withAgentActivity,
    detail,
    /** The chat was released (moved, ended): its paged details go. */
    forget: dropReaders,
    /**
     * The user left `sessionId`'s Timeline (`chat.timelineClose`): its waiting reads
     * are dropped at once and its paged details freed. Cached activity stays.
     */
    close: (sessionId: string): void => {
      leases.delete(sessionId);
      cancel(sessionId);
      dropReaders(sessionId);
    },
  };
};
