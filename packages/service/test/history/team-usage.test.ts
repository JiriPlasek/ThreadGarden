import { describe, expect, it } from 'vitest';
import { Catalog } from '../../src/history/catalog.js';
import { type Db, openDb } from '../../src/history/db.js';
import { STATS_VERSION, type SessionStats } from '../../src/history/stats.js';

const M = 1_000_000;
/** One day of `model` replies: `input` input tokens and nothing else. */
const stats = (model: string, input: number): SessionStats => ({
  firstAt: null,
  lastAt: null,
  days: [
    {
      day: '2026-12-17',
      model,
      userMessages: 1,
      assistantMessages: 1,
      inputTokens: input,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  ],
  hours: [],
  tools: [],
  agents: [],
});
const chat = (db: Db, id: string, model: string, input: number, version = STATS_VERSION) => {
  db.upsertSession({ sessionId: id, summary: id, lastModified: 1, fileSize: 1 }, 'p');
  db.replaceStats(id, stats(model, input), version);
};

describe("a team chat's usage", () => {
  it('sums both agents for its row and header, and keeps each agent its own', () => {
    const db = openDb(':memory:');
    try {
      // Sonnet 5.5 input: $2/M; Opus 5.5 input: $4/M.
      chat(db, 'lead', 'claude-sonnet-5-5', 3 * M);
      chat(db, 'codex-other', 'claude-opus-5-5', 1 * M);
      db.createAgentPair('lead', 'codex-other');
      const catalog = new Catalog({ db });

      const row = catalog.list({ kind: 'active' }, undefined, 50).items;
      expect(row.map((s) => [s.sessionId, s.totalTokens, s.teamUsage?.totalTokens])).toEqual([
        ['lead', 3 * M, 4 * M],
      ]);

      const lead = catalog.withCost(catalog.summary('lead')!);
      expect(lead.totalTokens).toBe(3 * M);
      expect(lead.estimatedCost?.usd).toBeCloseTo(6, 10);
      expect(lead.teamUsage?.totalTokens).toBe(4 * M);
      expect(lead.teamUsage?.estimatedCost?.usd).toBeCloseTo(10, 10);

      const other = catalog.withCost(catalog.summary('codex-other')!);
      expect(other.estimatedCost?.usd).toBeCloseTo(4, 10);
      expect(other.teamUsage?.estimatedCost?.usd).toBeCloseTo(10, 10);
    } finally {
      db.close();
    }
  });

  it('has no combined cost until both agents are counted, and nothing extra without a team', () => {
    const db = openDb(':memory:');
    try {
      chat(db, 'lead', 'claude-sonnet-5-5', M);
      chat(db, 'codex-other', 'claude-opus-5-5', M, STATS_VERSION - 1);
      chat(db, 'solo', 'claude-sonnet-5-5', M);
      db.createAgentPair('lead', 'codex-other');
      const catalog = new Catalog({ db });
      const lead = catalog.withCost(catalog.summary('lead')!);
      expect(lead.estimatedCost?.usd).toBeCloseTo(2, 10);
      expect(lead.teamUsage).toEqual({ totalTokens: 2 * M });
      expect(catalog.withCost(catalog.summary('solo')!)).not.toHaveProperty('teamUsage');
    } finally {
      db.close();
    }
  });
});
