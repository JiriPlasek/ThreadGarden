import { describe, expect, it, vi } from 'vitest';
import type { SessionMessage, SessionStore, SDKSessionInfo } from '../../src/sdk/adapter.js';
import { ReadBudget, isPartial } from '../../src/sdk/history-reads.js';
import { RealAdapter, type SdkApi } from '../../src/sdk/real-adapter.js';

const entry = (n: number) => ({ type: 'user', uuid: `u${n}`, text: 'x'.repeat(100) });

/** An SDK over made-up transcripts: whole reads are counted, streams come in batches of 10. */
const setup = (count: number, limits: ConstructorParameters<typeof RealAdapter>[1]) => {
  let entries = Array.from({ length: count }, (_, n) => entry(n));
  let running = 0;
  const seen = { most: 0, whole: 0, streamed: 0 };
  const during = async <T>(fn: () => Promise<T>): Promise<T> => {
    seen.most = Math.max(seen.most, ++running);
    await new Promise((r) => setTimeout(r, 5));
    try {
      return await fn();
    } finally {
      running--;
    }
  };
  const sdk = {
    getSessionInfo: vi.fn(
      async (id: string) =>
        ({
          sessionId: id,
          summary: '',
          lastModified: entries.length,
          fileSize: entries.length * 100,
        }) as SDKSessionInfo,
    ),
    getSessionMessages: vi.fn(async (_id: string, o?: { sessionStore?: SessionStore }) => {
      if (o?.sessionStore)
        return (await o.sessionStore.load({ projectKey: '', sessionId: _id })) as unknown;
      seen.whole++;
      return during(async () => [...entries]);
    }),
    importSessionToStore: vi.fn((id: string, store: SessionStore) =>
      during(async () => {
        seen.streamed++;
        for (let i = 0; i < entries.length; i += 10)
          await store.append({ projectKey: '', sessionId: id }, entries.slice(i, i + 10));
      }),
    ),
  } as unknown as SdkApi;
  return {
    adapter: new RealAdapter(sdk, limits),
    sdk,
    seen,
    grow: (n: number) => {
      entries = [...entries, ...Array.from({ length: n }, (_, i) => entry(entries.length + i))];
    },
  };
};
const ids = (messages: SessionMessage[]) => messages.map((m) => m.uuid);

describe('reading long histories', () => {
  it('keeps only the recent part of a large transcript and says so', async () => {
    const { adapter, seen } = setup(1000, { largeBytes: 5000, blockChars: 2000 });
    const messages = await adapter.getSessionMessages('big');
    expect(seen).toMatchObject({ whole: 0, streamed: 1 });
    expect(messages.length).toBeGreaterThan(10);
    expect(messages.length).toBeLessThan(40);
    expect(messages.at(-1)!.uuid).toBe('u999');
    expect(isPartial(messages)).toBe(true);
  });

  it('starts at the same message after the chat grew a little', async () => {
    const { adapter, grow } = setup(1000, { largeBytes: 5000, blockChars: 20_000 });
    const before = await adapter.getSessionMessages('big');
    grow(3);
    const after = await adapter.getSessionMessages('big');
    expect(after[0]!.uuid).toBe(before[0]!.uuid);
    expect(after.at(-1)!.uuid).toBe('u1002');
  });

  it('reads a normal transcript whole, unmarked', async () => {
    const { adapter, seen } = setup(20, { largeBytes: 5000 });
    const messages = await adapter.getSessionMessages('small');
    expect(ids(messages)).toHaveLength(20);
    expect(isPartial(messages)).toBe(false);
    expect(seen).toMatchObject({ whole: 1, streamed: 0 });
  });

  it('does not mark a large transcript that was kept whole', async () => {
    const { adapter } = setup(60, { largeBytes: 5000, blockChars: 1_000_000 });
    const messages = await adapter.getSessionMessages('big');
    expect(messages).toHaveLength(60);
    expect(isPartial(messages)).toBe(false);
  });

  it('shares one read of the same state, and reads again once the chat grew', async () => {
    const { adapter, seen, grow } = setup(20, {});
    const same = [1, 2, 3].map(() => adapter.getSessionMessages('a'));
    await new Promise((r) => setTimeout(r, 1)); // the first read is under way
    grow(1);
    const later = adapter.getSessionMessages('a');
    await Promise.all(same);
    expect(await later).toHaveLength(21);
    expect(seen.whole).toBe(2);
    await adapter.getSessionMessages('a'); // nothing is kept afterwards
    expect(seen.whole).toBe(3);
  });

  it('reads large transcripts one at a time', async () => {
    const { adapter, seen } = setup(1000, { largeBytes: 5000, budgetBytes: 6000 });
    await Promise.all(['a', 'b', 'c'].map((id) => adapter.getSessionMessages(id)));
    expect(seen).toMatchObject({ streamed: 3, most: 1 });
  });

  it('gives the budget back when a read fails', async () => {
    const budget = new ReadBudget(10);
    await expect(budget.run(100, () => Promise.reject(new Error('gone')))).rejects.toThrow('gone');
    expect(await budget.run(100, () => Promise.resolve('next'))).toBe('next');
  });
});
