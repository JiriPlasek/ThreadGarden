import type { SessionStore, SessionMessage } from './adapter.js';

/**
 * From this size on, a transcript is streamed: that takes about half the memory
 * of the SDK's whole read, and what is kept of it is bounded (`BLOCK_CHARS`).
 */
export const LARGE_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
/** Transcript bytes that may be read at the same time; a larger read runs alone. */
export const READ_BUDGET_BYTES = 128 * 1024 * 1024;
/**
 * The recent part is kept in blocks of about this many characters, the newest
 * two: the newest 128 to 256 million characters, so a transcript under 256 MB is
 * kept whole. A transcript only grows at its end, so the blocks start at the
 * same entries in every read, and so does the part kept, until the next block
 * begins. Measured on 1 GB with no compaction in it: 1.1 GB of memory at most.
 */
const BLOCK_CHARS = 128 * 1024 * 1024;
/** What one read of an earlier part covers: 112 to 128 million characters (`EarlierReader`). */
const EARLIER_BLOCK_CHARS = 16 * 1024 * 1024;
const EARLIER_BLOCKS = 8;

/** Roughly the length of `value` as JSON, without building it. */
const sizeOf = (value: unknown): number => {
  if (typeof value === 'string') return value.length + 2;
  if (typeof value !== 'object' || value === null) return 6;
  let n = 2;
  if (Array.isArray(value)) for (const v of value) n += sizeOf(v) + 1;
  else for (const [k, v] of Object.entries(value)) n += k.length + 4 + sizeOf(v);
  return n;
};

const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type Entries = Parameters<SessionStore['append']>[1];

/** The newest entries of a transcript, whatever its length. */
export class RecentEntries {
  private blocks: Entries[] = [[]];
  private chars = 0;
  /** Older entries were let go. */
  dropped = false;
  /** About how many characters they were. */
  droppedChars = 0;
  private readonly sizes: number[] = [];
  /** The block the last compaction seen starts (`compacted`); 0 or less: none that matters. */
  private previous = 0;

  constructor(
    private readonly blockChars = BLOCK_CHARS,
    private readonly most = 2,
  ) {}

  add(entries: Entries): void {
    for (const entry of entries) {
      const size = sizeOf(entry);
      if (this.chars > 0 && this.chars + size > this.blockChars) {
        this.blocks.push([]);
        this.sizes.push(this.chars);
        this.chars = 0;
        while (this.blocks.length > this.most) {
          this.shift();
          this.previous--;
        }
      }
      this.blocks.at(-1)!.push(entry);
      this.chars += size;
    }
  }

  /**
   * A compaction follows. The SDK answers from the last one on, and what Claude Code
   * carries over it comes from just before: what is before the previous compaction
   * can go. (Rewound to before it, the chat shows less at first, never wrongly:
   * `readEarlier` goes on from there.)
   */
  compacted(): void {
    while (this.previous-- > 0) this.shift();
    this.blocks.push([]);
    this.sizes.push(this.chars);
    this.chars = 0;
    this.previous = this.blocks.length - 1;
  }

  private shift(): void {
    this.blocks.shift();
    this.dropped = true;
    this.droppedChars += this.sizes.shift() ?? 0;
  }

  entries(): Entries {
    return this.blocks.flat();
  }
}

type Entry = Entries[number];
const field = (entry: Entry | undefined, name: string): string | undefined => {
  const v = entry?.[name];
  return typeof v === 'string' && v !== '' ? v : undefined;
};

/** The entry the conversation came from: across a compaction, the last one before it. */
const parentOf = (entry: Entry | undefined): string | undefined =>
  field(entry, 'parentUuid') ?? field(entry, 'logicalParentUuid');

const isSummary = (m: SessionMessage): boolean =>
  (m as { isCompactSummary?: boolean }).isCompactSummary === true;

/** The history goes on from a compaction, whose earlier part the SDK leaves out. */
export const followsCompaction = (messages: readonly SessionMessage[]): boolean =>
  messages.some(isSummary);

/** A prompt: where a turn starts. Tool results and compaction summaries are user messages too. */
const isPrompt = (m: SessionMessage): boolean => {
  if (m.type !== 'user' || isSummary(m)) return false;
  const content = (m.message as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return true;
  return (
    Array.isArray(content) &&
    !content.some((b) => (b as { type?: unknown } | null)?.type === 'tool_result')
  );
};

/**
 * `messages` without the end of a turn whose start was let go: that turn is read
 * whole with the part before. One turn longer than the part stays as it is.
 */
export const fromPrompt = (messages: SessionMessage[]): SessionMessage[] => {
  const first = messages[0];
  if (!first || isPrompt(first) || isSummary(first)) return messages;
  const at = messages.findIndex(isPrompt);
  return at > 0 ? messages.slice(at) : messages;
};

/** A stretch of a chat's history from before what is shown, oldest first. */
export type EarlierPart = {
  messages: SessionMessage[];
  /** There is more before it. */
  more: boolean;
  /** About how much of the transcript, in bytes, comes before it. */
  leftBytes: number;
};

/** Ends a stream early: the rest of the transcript is not needed. */
class Reached extends Error {}

/**
 * The part of a chat before the message `before`, across its compactions.
 *
 * `getSessionMessages` answers only from the last compaction on, so this hands
 * it the transcript as it was at each point: cut after the entry the conversation
 * went on from, it answers with the stretch before that. What the user rewound
 * away from comes after such an entry, and is left out as it should be.
 *
 * Undefined when the chat has no such message.
 *
 * `stream` gives the transcript to a store in order, `messagesOf` is the SDK's
 * reading of the entries it is handed.
 */
export const readEarlier = async (
  stream: (store: SessionStore) => Promise<void>,
  messagesOf: (store: SessionStore) => Promise<SessionMessage[]>,
  before: string,
  limits: { blockChars?: number | undefined; blocks?: number | undefined } = {},
): Promise<EarlierPart | undefined> => {
  const recent = new RecentEntries(
    limits.blockChars ?? EARLIER_BLOCK_CHARS,
    limits.blocks ?? EARLIER_BLOCKS,
  );
  let reached: Entry | undefined;
  try {
    await stream({
      append: async (_key, entries) => {
        const at = entries.findIndex((e) => e.uuid === before);
        recent.add(at < 0 ? entries : entries.slice(0, at));
        if (at >= 0) {
          reached = entries[at];
          throw new Reached('reached');
        }
        await yieldLoop();
      },
      load: () => Promise.resolve(null),
    });
  } catch (err) {
    if (!reached) throw err; // the SDK may wrap ours, so it is told by what was found
  }
  if (!reached) return undefined;

  const entries = recent.entries();
  const at = new Map<string, number>();
  const compactions: number[] = [];
  entries.forEach((e, i) => {
    if (typeof e.uuid === 'string') at.set(e.uuid, i);
    if (e.subtype === 'compact_boundary') compactions.push(i);
  });
  const parts: SessionMessage[][] = [];
  const seen = new Set<string>([before]);
  let next = parentOf(reached);
  // Not among what was kept: the entry right before is the best there is.
  let end = next === undefined ? -1 : (at.get(next) ?? entries.length - 1);
  while (end >= 0) {
    // The answer starts at the last compaction before `end`. What Claude Code carried
    // over it comes from just before, so the one before that is far enough back.
    const near = compactions.filter((i) => i < end).at(-2) ?? 0;
    const upTo = entries.slice(near, end + 1);
    const messages = await messagesOf({
      append: () => Promise.resolve(),
      load: () => Promise.resolve(upTo),
    });
    const first = messages[0];
    if (!first) break;
    // What Claude Code carried over a compaction is in both stretches: the older one keeps it.
    parts.push(messages);
    const start = at.get(first.uuid);
    next = start === undefined ? undefined : parentOf(entries[start]);
    const from = next === undefined ? undefined : at.get(next);
    if (from === undefined || from >= end) break;
    end = from;
  }
  const messages: SessionMessage[] = [];
  for (const part of parts.reverse())
    for (const m of part) {
      if (seen.has(m.uuid)) continue;
      seen.add(m.uuid);
      messages.push(m);
    }
  const more = recent.dropped && messages.length > 0 && next !== undefined;
  return {
    messages: more ? fromPrompt(messages) : messages,
    more,
    leftBytes: more ? recent.droppedChars : 0,
  };
};

/** Streams a transcript (`read` fills the store) and keeps its recent part. */
export const readRecent = async (
  read: (store: SessionStore) => Promise<void>,
  blockChars?: number,
): Promise<{ store: SessionStore; dropped: boolean }> => {
  const recent = new RecentEntries(blockChars);
  await read({
    append: async (_key, entries) => {
      for (const entry of entries) {
        if (entry.subtype === 'compact_boundary') recent.compacted();
        recent.add([entry]);
      }
      await yieldLoop(); // other requests are answered between batches
    },
    load: () => Promise.resolve(null),
  });
  const kept = recent.entries();
  return {
    store: { append: () => Promise.resolve(), load: () => Promise.resolve(kept) },
    dropped: recent.dropped,
  };
};

/**
 * Lets reads run together while their sizes fit the budget, in the order they
 * came: one that does not fit waits, and everything after it.
 */
export class ReadBudget {
  private used = 0;
  private readonly waiting: { cost: number; go: () => void }[] = [];

  constructor(private readonly budget = READ_BUDGET_BYTES) {}

  async run<T>(bytes: number, read: () => Promise<T>): Promise<T> {
    const cost = Math.min(Math.max(bytes, 1), this.budget);
    await new Promise<void>((go) => {
      this.waiting.push({ cost, go });
      this.next();
    });
    try {
      return await read();
    } finally {
      this.used -= cost;
      this.next();
    }
  }

  private next(): void {
    for (let w = this.waiting[0]; w && this.used + w.cost <= this.budget; w = this.waiting[0]) {
      this.waiting.shift();
      this.used += w.cost;
      w.go();
    }
  }
}

const partial = new WeakSet<readonly SessionMessage[]>();
/** Marks a history whose older messages were left out because it is too long: `readEarlier` has them. */
export const markPartial = (messages: readonly SessionMessage[]): void => {
  partial.add(messages);
};
export const isPartial = (messages: readonly SessionMessage[]): boolean => partial.has(messages);
