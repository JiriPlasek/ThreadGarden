import type { SessionStore, SessionMessage } from './adapter.js';

/** From this size on, a transcript is streamed and only its recent part is kept. */
export const LARGE_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
/** Transcript bytes that may be read at the same time; a larger read runs alone. */
export const READ_BUDGET_BYTES = 128 * 1024 * 1024;
/**
 * The recent part is kept in blocks of about this many characters, the newest
 * two: 32 to 64 million characters. A transcript only grows at its end, so the
 * blocks start at the same entries in every read, and so does the part kept,
 * until the next block begins.
 */
const BLOCK_CHARS = 32 * 1024 * 1024;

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

  constructor(private readonly blockChars = BLOCK_CHARS) {}

  add(entries: Entries): void {
    for (const entry of entries) {
      const size = sizeOf(entry);
      if (this.chars > 0 && this.chars + size > this.blockChars) {
        this.blocks.push([]);
        this.chars = 0;
        if (this.blocks.length > 2) {
          this.blocks.shift();
          this.dropped = true;
        }
      }
      this.blocks.at(-1)!.push(entry);
      this.chars += size;
    }
  }

  entries(): Entries {
    return this.blocks.flat();
  }
}

/** Streams a transcript (`read` fills the store) and keeps its recent part. */
export const readRecent = async (
  read: (store: SessionStore) => Promise<void>,
  blockChars?: number,
): Promise<{ store: SessionStore; dropped: boolean }> => {
  const recent = new RecentEntries(blockChars);
  await read({
    append: async (_key, entries) => {
      recent.add(entries);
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
/** Marks a history whose older messages were left out because it is too long. */
export const markPartial = (messages: readonly SessionMessage[]): void => {
  partial.add(messages);
};
export const isPartial = (messages: readonly SessionMessage[]): boolean => partial.has(messages);
