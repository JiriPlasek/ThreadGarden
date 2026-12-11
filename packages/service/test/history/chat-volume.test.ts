import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Catalog, type LiveChat } from '../../src/history/catalog.js';
import { Db, openDb } from '../../src/history/db.js';
import { Indexer } from '../../src/history/indexer.js';
import { ensureSidebarOrder, ensureStatsTotals, migrate } from '../../src/history/migrations.js';
import type { SessionStats } from '../../src/history/stats.js';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';

/**
 * An assistant reply as the SDK's `getSessionMessages` returns it: the main
 * chain only, so `parent_tool_use_id` is always null and no subagent (sidechain)
 * reply is ever among them (those live in separate transcripts).
 */
let entries = 0;
const reply = (id: string, usage?: Record<string, number>, content: unknown[] = []) =>
  ({
    uuid: `${id}-${entries++}`,
    type: 'assistant',
    session_id: 's',
    parent_tool_use_id: null,
    parent_agent_id: null,
    timestamp: '2026-11-23T10:00:00Z',
    message: { id, role: 'assistant', model: 'test-model', content, usage },
  }) as unknown as SessionMessage;

const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
});

it('carries indexed token totals through history, project and live summaries without rereading history', async () => {
  const db = openDb(':memory:');
  try {
    const adapter = new FakeAdapter();
    adapter.sessions.set('s', {
      info: {
        sessionId: 's',
        summary: 'Chat',
        cwd: '/work',
        lastModified: Date.now(),
        fileSize: 1,
      },
      messages: [
        // Two entries of one streamed API message: the later, complete usage counts once.
        reply('main', { output_tokens: 5 }),
        reply('main', usage(100, 20, 300, 40), [
          { type: 'tool_use', id: 'agent', name: 'Agent', input: { prompt: 'look' } },
        ]),
        // The parent's turn after the subagent, whose own replies are in its transcript.
        reply('after', usage(10, 20, 30, 40)),
      ],
    });
    const read = vi.spyOn(adapter, 'getSessionMessages');
    const indexer = new Indexer(adapter, db, () => {}, {
      platform: 'linux',
      gitCommonDir: () => null,
    });
    await indexer.fullSync();
    let live: LiveChat[] = [];
    const catalog = new Catalog({ db, live: { list: () => live } });
    expect(catalog.summary('s')?.totalTokens).toBe(560);
    expect(catalog.list({ kind: 'active' }, undefined, 50).items[0]?.totalTokens).toBe(560);
    const projectId = catalog.summary('s')!.projectId;
    expect(catalog.list({ kind: 'project', projectId }, undefined, 50).items[0]?.totalTokens).toBe(
      560,
    );
    expect(catalog.list({ kind: 'active' }, 'Chat', 50).items[0]?.totalTokens).toBe(560);
    live = [{ sessionId: 's', cwd: '/work', status: 'working', live: true }];
    expect(catalog.summaries(['s'])[0]?.totalTokens).toBe(560);
    expect(catalog.list({ kind: 'running' }, undefined, 50).items[0]?.totalTokens).toBe(560);
    expect(read).toHaveBeenCalledTimes(1);
    const session = adapter.sessions.get('s')!;
    session.messages.push(reply('next', { input_tokens: 10, output_tokens: 10 }));
    session.info.lastModified++;
    await indexer.refresh(['s']);
    expect(catalog.summary('s')?.totalTokens).toBe(580);
  } finally {
    db.close();
  }
});

it('leaves token volume absent when history has no reported usage', async () => {
  const db = openDb(':memory:');
  try {
    const adapter = new FakeAdapter();
    adapter.sessions.set('s', {
      info: { sessionId: 's', summary: 'Chat', cwd: '/work', lastModified: Date.now() },
      messages: [reply('no-usage')],
    });
    await new Indexer(adapter, db, () => {}).fullSync();
    expect(new Catalog({ db }).summary('s')).not.toHaveProperty('totalTokens');
  } finally {
    db.close();
  }
});

describe('the stored token total', () => {
  const day = (d: string, tokens: number): SessionStats['days'][number] => ({
    day: d,
    model: 'm',
    userMessages: 1,
    assistantMessages: 1,
    inputTokens: tokens,
    outputTokens: 1,
    cacheReadTokens: 2,
    cacheCreationTokens: 3,
  });
  const stats = (...days: SessionStats['days']): SessionStats => ({
    firstAt: null,
    lastAt: null,
    days,
    hours: [],
    tools: [],
    agents: [],
  });
  const addSession = (db: Db, id: string) =>
    db.upsertSession({ sessionId: id, summary: id, lastModified: 1, fileSize: 1 }, 'p');
  const totalOf = (db: Db, id: string) =>
    db.listSessions({ ids: [id] }, 1, undefined).items[0]?.totalTokens;
  /** How many schema steps there are: what a fresh database records. */
  const latest = (): number => {
    const raw = new DatabaseSync(':memory:');
    migrate(raw);
    const v = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    raw.close();
    return v;
  };
  const hasColumn = (raw: DatabaseSync) =>
    raw
      .prepare("PRAGMA table_info('stats_sessions')")
      .all()
      .some((c) => c.name === 'total_tokens');
  /** The schema steps before the one that adds the column (later steps may follow it). */
  const beforeTotals = (): number => {
    let n = 0;
    for (;;) {
      const raw = new DatabaseSync(':memory:');
      migrate(raw, n + 1);
      const added = hasColumn(raw);
      raw.close();
      if (added) return n;
      n++;
    }
  };
  /**
   * A database of the build before the totals. `sidebar_order`, which the Db's
   * writes need, is ensured at every open whatever the schema step.
   */
  const olderDb = (raw: DatabaseSync): void => {
    migrate(raw, beforeTotals());
    ensureSidebarOrder(raw);
  };

  it('is replaced with the statistics and left out of full reads that never show it', () => {
    const db = openDb(':memory:');
    try {
      addSession(db, 'a');
      db.replaceStats('a', stats(day('2026-11-01', 100), day('2026-11-02', 10)), 1);
      expect(totalOf(db, 'a')).toBe(122);
      expect(db.getSession('a')?.totalTokens).toBe(122);
      db.replaceStats('a', stats(day('2026-11-03', 4)), 1);
      expect(totalOf(db, 'a')).toBe(10);
      expect(db.listSessions({}, 10, undefined, { tokens: false }).items[0]).not.toHaveProperty(
        'totalTokens',
      );
      db.replaceStats('a', stats(), 1);
      expect(db.getSession('a')).not.toHaveProperty('totalTokens');
    } finally {
      db.close();
    }
  });

  it('is summed from the existing statistics when an older database is upgraded', () => {
    const raw = new DatabaseSync(':memory:');
    olderDb(raw);
    expect(hasColumn(raw)).toBe(false);
    const old = new Db(raw);
    addSession(old, 'a');
    addSession(old, 'b');
    // Written as the previous version did, without the total.
    raw.exec(`INSERT INTO stats_sessions (session_id, version, messages) VALUES ('a', 1, 2)`);
    raw.exec(`INSERT INTO stats_days (session_id, day, model, input_tokens, output_tokens,
      cache_read_tokens, cache_creation_tokens) VALUES
      ('a', '2026-11-01', 'm', 100, 20, 300, 40), ('a', '2026-11-02', 'm', 1, 2, 3, 4)`);
    raw.exec(`INSERT INTO stats_sessions (session_id, version, messages) VALUES ('b', 1, 0)`);
    migrate(raw);
    const db = new Db(raw);
    expect(totalOf(db, 'a')).toBe(470);
    expect(totalOf(db, 'b')).toBeUndefined();
    db.close();
  });

  it('is added together with its backfill or not at all', () => {
    const raw = new DatabaseSync(':memory:');
    olderDb(raw);
    new Db(raw).upsertSession({ sessionId: 'a', summary: 'a', lastModified: 1 }, 'p');
    raw.exec(`INSERT INTO stats_sessions (session_id, version, messages) VALUES ('a', 1, 2)`);
    // The backfill fails after the column was added (here: its source is gone).
    raw.exec('ALTER TABLE stats_days RENAME TO stats_days_away');
    expect(() => ensureStatsTotals(raw)).toThrow();
    expect(hasColumn(raw)).toBe(false);
    // So the next open adds it again and fills it.
    raw.exec('ALTER TABLE stats_days_away RENAME TO stats_days');
    raw.exec(`INSERT INTO stats_days (session_id, day, model, input_tokens) VALUES
      ('a', '2026-11-01', 'm', 7)`);
    ensureStatsTotals(raw);
    expect(totalOf(new Db(raw), 'a')).toBe(7);
    raw.close();
  });

  it("is added at open when another branch's step took this one's place, and never twice", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'threadgarden-totals-'));
    try {
      const path = join(dir, 'threadgarden.db');
      // A database whose user_version already counts every step, without the column.
      const raw = new DatabaseSync(path);
      olderDb(raw);
      raw.exec(`PRAGMA user_version = ${latest()}`);
      new Db(raw).upsertSession({ sessionId: 'a', summary: 'a', lastModified: 1 }, 'p');
      raw.exec(`INSERT INTO stats_sessions (session_id, version, messages) VALUES ('a', 1, 2)`);
      raw.exec(`INSERT INTO stats_days (session_id, day, model, input_tokens) VALUES
        ('a', '2026-11-01', 'm', 7)`);
      raw.close();
      const db = openDb(path);
      expect(hasColumn(db.raw)).toBe(true);
      expect(totalOf(db, 'a')).toBe(7);
      // One that has the column but an older user_version (it ran this step at an
      // earlier index on another branch) runs the step again without failing.
      db.raw.exec(`PRAGMA user_version = ${beforeTotals()}`);
      db.close();
      const again = openDb(path);
      expect(totalOf(again, 'a')).toBe(7);
      again.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
