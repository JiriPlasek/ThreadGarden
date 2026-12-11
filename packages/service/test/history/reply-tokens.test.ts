/**
 * Every reply's tokens count: subagents' and those from before a compaction
 * too, once per chat by message id, without reading an unchanged subagent
 * transcript again.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryAnalytics } from '../../src/history/analytics.js';
import { Catalog } from '../../src/history/catalog.js';
import { openDb, type Db } from '../../src/history/db.js';
import { Indexer, SUBAGENT_REREAD_MS, type IndexerOptions } from '../../src/history/indexer.js';
import { ensureReplyStats } from '../../src/history/migrations.js';
import { STATS_VERSION } from '../../src/history/stats.js';
import { subagentRevisions } from '../../src/history/subagent-files.js';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';

/** Local times, so the tests hold in every time zone. */
const at = (day: number, hour = 10): number => new Date(2026, 10, day, hour).getTime();
const NOW = at(30, 18);
const MODEL = 'claude-opus-5-5'; // $4 in, $20 out, $5 / $8 cache write (5 min / 1 h) per million
const M = 1_000_000;

const entry = (
  type: 'user' | 'assistant',
  t: number,
  message: Record<string, unknown>,
  uuid = `${type}-${String(message.id ?? t)}`,
) => ({ type, uuid, session_id: 's', timestamp: new Date(t).toISOString(), message });

const reply = (id: string, t: number, output: number, o: Record<string, unknown> = {}) =>
  entry('assistant', t, {
    id,
    role: 'assistant',
    model: MODEL,
    content: [{ type: 'text', text: id }],
    usage: { output_tokens: output },
    ...o,
  });
const prompt = (t: number, text = 'go') => entry('user', t, { role: 'user', content: text });

const asMessages = (entries: unknown[]) => entries as SessionMessage[];
const asEntries = (entries: unknown[]) => entries as SessionStoreEntry[];

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const setup = (o: Partial<IndexerOptions> = {}) => {
  const adapter = new FakeAdapter();
  const db = openDb(':memory:');
  dbs.push(db);
  /** Subagent transcripts' states, as the service reads them from the disk. */
  const revisions = new Map<string, string>();
  const t = { now: NOW };
  const changed: string[][] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const errors: unknown[] = [];
  const indexer = new Indexer(
    adapter,
    db,
    (e) => {
      if (e.event === 'sessions.changed')
        changed.push((e.data as { sessionIds: string[] }).sessionIds);
    },
    {
      platform: 'linux',
      gitCommonDir: () => null,
      now: () => t.now,
      timers: {
        setTimeout: (fn, ms) => timers.push({ fn, ms }),
        clearTimeout: () => {},
      },
      subagentRevisions: async () => new Map(revisions),
      onError: (e) => errors.push(e),
      ...o,
    },
  );
  const chat = (messages: unknown[], id = 's') =>
    adapter.sessions.set(id, {
      info: { sessionId: id, summary: 'Chat', cwd: '/work', lastModified: at(20), fileSize: 1 },
      messages: asMessages(messages),
    });
  const agent = (agentId: string, entries: unknown[], folder = 'subagents') => {
    const all = adapter.subagents.get('s') ?? [];
    const subpath = `${folder}/agent-${agentId}`;
    adapter.subagents.set('s', [
      ...all.filter((a) => a.subpath !== subpath),
      { subpath, entries: asEntries(entries) },
    ]);
    revisions.set(agentId, String(entries.length));
  };
  /** The chat's transcript changed: what the watcher or a turn's end asks for, and the background after it. */
  const refresh = async () => {
    const s = adapter.sessions.get('s')!;
    s.info = { ...s.info, lastModified: s.info.lastModified + 1 };
    await indexer.refresh(['s']);
    await indexer.backfillStats();
  };
  const sync = async () => {
    await indexer.fullSync();
    await indexer.backfillStats();
  };
  const total = (id = 's') => new Catalog({ db }).summary(id)?.totalTokens;
  const analytics = () => queryAnalytics(db, { range: '30d', now: NOW });
  return {
    ...{ adapter, db, indexer, chat, agent, refresh, sync, total, analytics },
    ...{ t, changed, timers, errors, revisions },
  };
};

describe('subagent replies', () => {
  it('count for tokens and cost on their own day and model, never as messages or activity', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), 100)]);
    c.agent('a', [
      prompt(at(21, 3), 'the task'),
      reply('a1', at(21, 3), 1000, { model: 'claude-sonnet-5-5' }),
    ]);
    // A subagent of a subagent beside it, and a workflow's agent in a folder of its own.
    c.agent('nested', [reply('n1', at(21, 4), 10)]);
    c.agent('w', [reply('w1', at(22, 5), 1)], 'subagents/workflows/wf_1');
    await c.sync();
    expect(c.errors).toEqual([]);
    expect(c.total()).toBe(1111);
    const r = c.analytics();
    expect(r.pending).toBe(0);
    expect(r.kpis).toMatchObject({ tokens: 1111, outputTokens: 1111, messages: 2, activeDays: 1 });
    expect(r.kpis.estimatedCostUsd).toBeCloseTo((111 * 20 + 1000 * 10) / M, 10);
    const sonnet = r.tokens.models.indexOf('claude-sonnet-5-5');
    expect(r.tokens.days.find((d) => d.day === '2026-11-21')?.values[sonnet]).toBe(1000);
    expect(r.heatmap.flat().reduce((n, x) => n + x, 0)).toBe(2);
    expect(c.db.getSession('s')?.sortAt).toBe(at(20));
  });

  it('count once when a transcript repeats a reply of the chat', async () => {
    const c = setup();
    const shared = reply('m1', at(20), 100);
    c.chat([prompt(at(20)), shared]);
    c.agent('fork', [shared, reply('f1', at(20), 10)]);
    c.agent('fork2', [shared, reply('f1', at(20), 10), reply('f2', at(20), 1)]);
    await c.sync();
    expect(c.total()).toBe(111);
  });

  it('are added in the background after a turn, reading only the transcripts that changed', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), 100)]);
    c.agent('a', [reply('a1', at(20), 10)]);
    c.agent('b', [reply('b1', at(20), 1)]);
    await c.sync();
    const read = vi.spyOn(c.adapter, 'getSubagentMessages');
    const imported = c.adapter.imports.length;

    // Nothing of theirs changed: the turn adds its own reply, and no transcript is read.
    c.adapter.sessions.get('s')!.messages.push(...asMessages([reply('m2', at(20), 1000)]));
    await c.refresh();
    expect(c.total()).toBe(1111);
    expect(read).not.toHaveBeenCalled();

    c.t.now += SUBAGENT_REREAD_MS;
    c.agent('b', [reply('b1', at(20), 1), reply('b2', at(20), 5)]);
    c.agent('new', [reply('c1', at(20), 20_000)]);
    c.changed.length = 0;
    await c.refresh();
    expect(read.mock.calls.map(([, agentId]) => agentId).sort()).toEqual(['b', 'new']);
    expect(c.total()).toBe(21_116);
    expect(c.analytics().kpis.tokens).toBe(21_116);
    // Once for the chat's own turn, once more for what its subagents added.
    expect(c.changed).toEqual([['s'], ['s']]);

    read.mockClear();
    await c.refresh();
    expect(read).not.toHaveBeenCalled();
    // The chat's transcripts were read whole once, when it was new.
    expect(c.adapter.imports.filter((i) => i.options.includeSubagents)).toHaveLength(1);
    expect(imported).toBe(1);
  });

  it('read a growing transcript again at most once a minute', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), 100)]);
    await c.sync();
    c.agent('a', [reply('a1', at(20), 1)]);
    await c.refresh();
    expect(c.total()).toBe(101);
    const read = vi.spyOn(c.adapter, 'getSubagentMessages');
    c.agent('a', [reply('a1', at(20), 1), reply('a2', at(20), 10)]);
    await c.refresh();
    await c.refresh();
    expect(read).not.toHaveBeenCalled();
    const waiting = c.timers.filter((x) => x.ms === SUBAGENT_REREAD_MS);
    expect(waiting).toHaveLength(1);
    c.t.now += SUBAGENT_REREAD_MS;
    waiting[0]!.fn();
    await c.indexer.backfillStats();
    expect(read).toHaveBeenCalledTimes(1);
    expect(c.total()).toBe(111);
  });

  it('wait while the chat runs somewhere else', async () => {
    let running = false;
    const c = setup({ running: () => running });
    c.chat([prompt(at(20)), reply('m1', at(20), 100)]);
    await c.sync();
    running = true;
    const list = vi.spyOn(c.adapter, 'listSubagents');
    c.agent('a', [reply('a1', at(20), 1)]);
    await c.refresh();
    expect(list).not.toHaveBeenCalled();
    running = false;
    c.timers.find((x) => x.ms === SUBAGENT_REREAD_MS)!.fn();
    await c.indexer.backfillStats();
    expect(c.total()).toBe(101);
  });

  it('an unreadable one leaves the rest counted and is tried again', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), 100)]);
    await c.sync();
    const real = c.adapter.getSubagentMessages.bind(c.adapter);
    let broken = true;
    c.adapter.getSubagentMessages = async (id, agentId, o) => {
      if (broken && agentId === 'bad') throw new Error('unreadable');
      return real(id, agentId, o);
    };
    c.agent('bad', [reply('x1', at(20), 1)]);
    c.agent('good', [reply('g1', at(20), 10)]);
    await c.refresh();
    expect(c.total()).toBe(110);
    expect(c.errors).toHaveLength(1);
    broken = false;
    await c.refresh();
    expect(c.total()).toBe(111);
  });
});

describe('replies from before a compaction', () => {
  /** The SDK gives the conversation from the last compaction on; the transcript has it all. */
  const compacted = (c: ReturnType<typeof setup>, all: unknown[], shown: unknown[]) => {
    c.chat(all);
    const real = c.adapter.getSessionMessages.bind(c.adapter);
    c.adapter.getSessionMessages = async (id, o) => {
      if (o?.sessionStore) return real(id, o);
      return asMessages(shown);
    };
  };

  it('count for tokens', async () => {
    const c = setup();
    const summary = prompt(at(21), 'Continue from this summary');
    const after = reply('m2', at(21), 10);
    compacted(c, [prompt(at(20)), reply('m1', at(20), 100), summary, after], [summary, after]);
    await c.sync();
    expect(c.total()).toBe(110);
    // "All time" starts with them, though the first message shown came later.
    const projectId = c.db.getSession('s')!.projectId;
    for (const o of [{}, { projectId }]) {
      const all = queryAnalytics(c.db, { range: 'all', now: NOW, ...o });
      expect(all.from).toBe('2026-11-20');
      expect(all.kpis.tokens).toBe(110);
    }
  });

  it('are read once more after a compaction, without the subagents', async () => {
    const c = setup();
    const all: unknown[] = [prompt(at(20)), reply('m1', at(20), 100)];
    const shown = [...all];
    compacted(c, all, shown);
    c.adapter.sessions.get('s')!.messages = asMessages(all);
    await c.sync();
    await c.refresh();
    const before = c.adapter.imports.length;
    await c.refresh();
    expect(c.adapter.imports).toHaveLength(before);

    // One turn: a reply, a compaction, another reply. The SDK shows the last one only.
    const summary = prompt(at(22), 'Continue from this summary');
    all.push(reply('lost', at(21), 1000), summary, reply('m3', at(22), 1));
    shown.splice(0, shown.length, ...all.slice(-2));
    await c.refresh();
    expect(c.total()).toBe(1101);
    expect(c.adapter.imports.slice(before).map((i) => i.options.includeSubagents)).toEqual([false]);
    await c.refresh();
    expect(c.adapter.imports).toHaveLength(before + 1);
  });
});

describe('a chat that moved here', () => {
  it('is read from its store, subagents included', async () => {
    const entries = new Map<string, unknown[]>([
      ['', [prompt(at(20)), reply('m1', at(20), 100)]],
      ['subagents/agent-a', [reply('a1', at(20), 10)]],
    ]);
    const sessionStore = {
      append: async () => {},
      load: async (key: { subpath?: string }) => asEntries(entries.get(key.subpath ?? '') ?? []),
      listSubkeys: async () => [...entries.keys()].filter(Boolean),
    };
    const c = setup({
      historyOf: () => ({ dir: '/work', sessionStore }),
      storeBacked: () => ['s'],
    });
    await c.sync();
    expect(c.errors).toEqual([]);
    expect(c.adapter.imports).toEqual([]);
    expect(c.total()).toBe(110);
  });
});

describe('cache writes', () => {
  const written = { cache_creation_input_tokens: 3 * M };
  const usage = { ...written, cache_creation: { ephemeral_1h_input_tokens: 2 * M } };

  it('kept for an hour are priced as such', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), 0, { usage })]);
    await c.sync();
    const all = c.analytics();
    expect(all.kpis.tokens).toBe(3 * M);
    expect(all.kpis.estimatedCostUsd).toBeCloseTo(1 * 5 + 2 * 8, 10);
    const projectId = c.db.getSession('s')!.projectId;
    const one = queryAnalytics(c.db, { range: '30d', now: NOW, projectId });
    expect(one.kpis.estimatedCostUsd).toBeCloseTo(21, 10);
    c.db.deleteSession('s');
    expect(c.analytics().kpis.estimatedCostUsd).toBe(0);
    for (const t of ['stats_replies', 'stats_subagents', 'stats_days']) {
      expect(c.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
    }
  });

  it('stay right when an older version rewrote the chat in between', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), 0, { usage })]);
    await c.sync();
    // What the version before did: it knows neither the column nor the replies.
    c.db.raw.exec(`
      UPDATE stats_all_days SET cache_creation_tokens = cache_creation_tokens - ${3 * M};
      DELETE FROM stats_days WHERE session_id = 's';
      INSERT INTO stats_days (session_id, day, model, assistant_messages, cache_creation_tokens)
        VALUES ('s', '2026-11-20', '${MODEL}', 1, ${3 * M});
      UPDATE stats_all_days SET cache_creation_tokens = cache_creation_tokens + ${3 * M}
        WHERE model = '${MODEL}';
      UPDATE stats_sessions SET version = 1;
    `);
    expect(c.analytics().pending).toBe(1);
    await c.indexer.backfillStats();
    expect(c.analytics().kpis.estimatedCostUsd).toBeCloseTo(21, 10);
  });
});

describe('an upgraded database', () => {
  it('gathers the existing chats again, without walking them or their text', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), 100)]);
    c.agent('a', [reply('a1', at(20), 10)]);
    await c.sync();
    // As the version before left it: the main conversation's figures only.
    c.db.raw.exec(`DELETE FROM stats_replies; DELETE FROM stats_subagents;
      UPDATE stats_sessions SET version = 1, total_tokens = 100;`);
    const walk = vi.spyOn(c.adapter, 'getSessionMessages');
    const messages = c.analytics().kpis.messages;
    await c.sync();
    expect(walk).not.toHaveBeenCalled();
    expect(c.total()).toBe(110);
    expect(c.analytics()).toMatchObject({ pending: 0, kpis: { messages, tokens: 110 } });
    expect(c.db.countSessionsNeedingStats(STATS_VERSION)).toBe(0);
  });

  it('gets the tables and columns at open, whatever its step count says, and never twice', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-replies-'));
    try {
      const path = join(dir, 'threadgarden.db');
      openDb(path).close();
      const raw = new DatabaseSync(path);
      raw.exec(`DROP TRIGGER stats_days_1h_insert; DROP TRIGGER stats_days_1h_delete;
        DROP TABLE stats_replies; DROP TABLE stats_subagents;
        ALTER TABLE stats_days DROP COLUMN cache_creation_1h_tokens;`);
      raw.close();
      const db = openDb(path);
      ensureReplyStats(db.raw);
      const names = db.raw
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'stats_%'")
        .all()
        .map((r) => r.name);
      for (const n of ['stats_replies', 'stats_subagents', 'stats_days_1h_insert']) {
        expect(names).toContain(n);
      }
      const columns = db.raw.prepare("PRAGMA table_info('stats_days')").all();
      expect(columns.filter((x) => x.name === 'cache_creation_1h_tokens')).toHaveLength(1);
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the estimated cost of a chat', () => {
  it('adds up the priced models and names the others', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), M)]);
    c.agent('a', [reply('a1', at(21), M, { model: 'mystery-1' }), reply('a2', at(21), M)]);
    await c.sync();
    const catalog = new Catalog({ db: c.db });
    expect(catalog.withCost(catalog.summary('s')!).estimatedCost).toEqual({
      usd: 40,
      unpricedModels: ['mystery-1'],
    });
    // Lists do not carry it.
    expect(catalog.list({ kind: 'active' }, undefined, 5).items[0]).not.toHaveProperty(
      'estimatedCost',
    );
  });

  it('is absent without a priced model', async () => {
    const c = setup();
    c.chat([prompt(at(20)), reply('m1', at(20), 5, { model: 'mystery-1' })]);
    await c.sync();
    const catalog = new Catalog({ db: c.db });
    expect(catalog.withCost(catalog.summary('s')!)).not.toHaveProperty('estimatedCost');
  });
});

describe('subagentRevisions', () => {
  it('tells each transcript’s state from its size and time, deeper folders included', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-agents-'));
    try {
      const agents = join(dir, 'project', 's', 'subagents');
      await mkdir(join(agents, 'workflows', 'wf_1'), { recursive: true });
      await mkdir(join(dir, 'other'), { recursive: true });
      await writeFile(join(agents, 'agent-a.jsonl'), 'x');
      await writeFile(join(agents, 'agent-a.meta.json'), '{}');
      await writeFile(join(agents, 'workflows', 'wf_1', 'agent-b.jsonl'), 'x');
      const first = await subagentRevisions(dir, 's');
      expect([...first.keys()].sort()).toEqual(['a', 'b']);
      await writeFile(join(agents, 'agent-a.jsonl'), 'xy');
      const second = await subagentRevisions(dir, 's');
      expect(second.get('a')).not.toBe(first.get('a'));
      expect(second.get('b')).toBe(first.get('b'));
      expect(await subagentRevisions(dir, 'none')).toEqual(new Map());
      expect(await subagentRevisions(join(dir, 'missing'), 's')).toEqual(new Map());
      expect(await subagentRevisions(dir, '../project/s')).toEqual(new Map());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
