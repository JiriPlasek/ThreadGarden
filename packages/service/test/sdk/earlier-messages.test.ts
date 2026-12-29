import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionMessage, SessionStore } from '../../src/sdk/adapter.js';
import { isPartial } from '../../src/sdk/history-reads.js';
import { RealAdapter } from '../../src/sdk/real-adapter.js';

/**
 * The real SDK over made-up transcripts in a home of this test's own: what
 * `getSessionMessages` leaves out, and which entries a conversation went through,
 * is the SDK's doing, so a stand-in would prove nothing.
 */
let home: string;
const saved = process.env.CLAUDE_CONFIG_DIR;
beforeAll(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'tg-earlier-'));
  process.env.CLAUDE_CONFIG_DIR = home;
});
afterAll(() => {
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved;
  rmSync(home, { recursive: true, force: true });
});

const transcript = () => {
  const id = randomUUID();
  const entries: Record<string, unknown>[] = [];
  let parent: string | null = null;
  const add = (o: Record<string, unknown>): string => {
    const uuid = randomUUID();
    entries.push({
      parentUuid: parent,
      isSidechain: false,
      userType: 'external',
      cwd: home,
      sessionId: id,
      version: '2.1.0',
      timestamp: new Date(Date.UTC(2026, 0, 1) + entries.length * 1000).toISOString(),
      ...o,
      uuid,
    });
    return (parent = uuid);
  };
  return {
    id,
    entries,
    turn: (n: number | string, pad = 0): string => {
      add({ type: 'user', message: { role: 'user', content: `Q${n}` } });
      return add({
        type: 'assistant',
        message: {
          id: `m${n}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-6',
          content: [{ type: 'text', text: `A${n}${' '.repeat(pad)}` }],
        },
      });
    },
    compact: (n: number): void => {
      const last = parent;
      parent = null;
      add({
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        logicalParentUuid: last,
        compactMetadata: { trigger: 'auto', preTokens: 1 },
      });
      add({ type: 'user', isCompactSummary: true, message: { role: 'user', content: `S${n}` } });
    },
    rewindTo: (uuid: string): void => {
      parent = uuid;
    },
    save: (): void => {
      const dir = path.join(home, 'projects', home.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, `${id}.jsonl`),
        entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
    },
  };
};

const texts = (messages: SessionMessage[]): string[] =>
  messages.map((m) => {
    const c = (m.message as { content: string | { text: string }[] }).content;
    return (typeof c === 'string' ? c : c[0]!.text).trim();
  });

/** Every part back to the first message, oldest first. */
const readBack = async (adapter: RealAdapter, id: string, sessionStore?: SessionStore) => {
  const o = sessionStore ? { sessionStore, dir: home } : undefined;
  let messages = await adapter.getSessionMessages(id, o);
  const recent = messages;
  const parts: string[][] = [];
  for (let more = true; more;) {
    const part = await adapter.getEarlierMessages(id, messages[0]!.uuid, o);
    if (!part) throw new Error('not found');
    parts.unshift(texts(part.messages));
    messages = part.messages;
    more = part.more;
    if (parts.length > 100) throw new Error('never ends');
  }
  return { recent, parts };
};

const T = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => [`Q${from + i}`, `A${from + i}`]).flat();

describe('getEarlierMessages', () => {
  it('reads back across compactions, without what was rewound', async () => {
    const t = transcript();
    t.turn(0);
    const kept = t.turn(1);
    t.turn('rewound');
    t.rewindTo(kept);
    t.turn(2);
    t.compact(1);
    t.turn(3);
    t.compact(2);
    t.turn(4);
    t.save();
    const { recent, parts } = await readBack(new RealAdapter(), t.id);
    // What Threadgarden showed before: only what follows the last compaction.
    expect(texts(recent)).toEqual(['S2', ...T(4, 4)]);
    expect(parts).toEqual([[...T(0, 2), 'S1', ...T(3, 3)]]);
  });

  it('reads a very long chat back part by part, each starting at a prompt, nothing missing', async () => {
    const t = transcript();
    for (let n = 0; n < 60; n++) {
      if (n === 20 || n === 45) t.compact(n);
      t.turn(n, 1000);
    }
    t.save();
    const adapter = new RealAdapter(undefined, {
      largeBytes: 1,
      blockChars: 4000,
      earlierBlockChars: 4000,
      earlierBlocks: 3,
    });
    const { recent, parts } = await readBack(adapter, t.id);
    expect(isPartial(recent)).toBe(true);
    expect(parts.length).toBeGreaterThan(3);
    for (const part of [texts(recent), ...parts]) expect(part[0]).toMatch(/^[QS]/);
    expect([...parts.flat(), ...texts(recent)]).toEqual([
      ...T(0, 19),
      'S20',
      ...T(20, 44),
      'S45',
      ...T(45, 59),
    ]);
  });

  it('opens a long, often compacted chat without holding what is before its last compactions', async () => {
    const t = transcript();
    for (let n = 0; n < 40; n++) {
      if (n > 0 && n % 10 === 0) t.compact(n);
      t.turn(n, 1000);
    }
    t.save();
    const { recent, parts } = await readBack(new RealAdapter(undefined, { largeBytes: 1 }), t.id);
    expect(texts(recent)).toEqual(['S30', ...T(30, 39)]);
    expect(parts.flat()).toEqual(
      ['', 'S10', 'S20'].flatMap((s, i) => [...(s ? [s] : []), ...T(i * 10, i * 10 + 9)]),
    );
  });

  it('a chat rewound to before its last compaction can still be read back', async () => {
    const t = transcript();
    t.turn(0);
    t.compact(1);
    const kept = t.turn(1);
    t.compact(2);
    t.turn('rewound');
    t.compact(3);
    t.turn('rewound too');
    t.rewindTo(kept);
    t.turn(2);
    t.save();
    const { recent, parts } = await readBack(new RealAdapter(undefined, { largeBytes: 1 }), t.id);
    expect([...parts.flat(), ...texts(recent)].filter((x) => !x.startsWith('S'))).toEqual(T(0, 2));
  });

  it('says how much is left before a part', async () => {
    const t = transcript();
    for (let n = 0; n < 60; n++) t.turn(n, 1000);
    t.save();
    const adapter = new RealAdapter(undefined, { earlierBlockChars: 4000, earlierBlocks: 3 });
    const size = t.entries.reduce((n, e) => n + JSON.stringify(e).length, 0);
    const half = t.entries[60]!.uuid as string;
    const part = (await adapter.getEarlierMessages(t.id, half))!;
    expect(part.more).toBe(true);
    expect(part.leftBytes).toBeGreaterThan(size * 0.3);
    expect(part.leftBytes).toBeLessThan(size * 0.5);
  });

  it('reads a chat in a store of its own the same way', async () => {
    const t = transcript();
    t.turn(0);
    t.compact(1);
    t.turn(1);
    const store: SessionStore = {
      append: () => Promise.resolve(),
      load: () => Promise.resolve(t.entries as { type: string }[]),
    };
    const { parts } = await readBack(new RealAdapter(), t.id, store);
    expect(parts).toEqual([T(0, 0)]);
  });

  it('shares one read, and answers nothing for a message the chat does not have', async () => {
    const t = transcript();
    t.turn(0);
    t.compact(1);
    t.turn(1);
    t.save();
    const adapter = new RealAdapter();
    const before = t.entries[3]!.uuid as string;
    const [a, b] = await Promise.all([
      adapter.getEarlierMessages(t.id, before),
      adapter.getEarlierMessages(t.id, before),
    ]);
    expect(a).toBe(b);
    expect(await adapter.getEarlierMessages(t.id, randomUUID())).toBeUndefined();
  });
});
