/**
 * Token totals in the chat lists: a page with totals stays within the
 * tab-switch budget (§8: ≤ 50 ms), and with statistics for every chat,
 * rebuilding the catalog's corpus (after every `sessions.changed`, i.e. every
 * finished turn, on the event loop) costs about what it costs without any.
 */
import { describe, expect, it } from 'vitest';
import { Catalog } from '../../src/history/catalog.js';
import { openDb } from '../../src/history/db.js';
import type { SessionStats } from '../../src/history/stats.js';
import { bestOf, slack } from './perf-helpers.js';

const opts = { platform: 'linux' as const, gitCommonDir: () => null };
const SESSIONS = 10_000;
const DAYS = 6;
const BASE = 1_700_000_000_000;

const statsOf = (i: number): SessionStats => ({
  firstAt: null,
  lastAt: null,
  days: Array.from({ length: DAYS }, (_, d) => ({
    day: `2026-10-${String(d + 1).padStart(2, '0')}`,
    model: d % 2 === 0 ? 'model-a' : 'model-b',
    userMessages: 3,
    assistantMessages: 5,
    inputTokens: 1000 + i,
    outputTokens: 2000,
    cacheReadTokens: 50_000,
    cacheCreationTokens: 4000,
  })),
  hours: [],
  tools: [],
  agents: [],
});

/** Ten thousand chats, with six stats days each when `stats`. */
const catalogOf = (stats: boolean) => {
  const db = openDb(':memory:');
  for (let i = 0; i < SESSIONS; i++) {
    const id = `session-${i}`;
    db.upsertSession(
      { sessionId: id, summary: `Chat ${i}`, cwd: `/work/proj-${i % 50}`, lastModified: BASE + i },
      `/work/proj-${i % 50}`,
    );
    if (stats) db.replaceStats(id, statsOf(i), 1);
  }
  const catalog = new Catalog({ db, live: { list: () => [] }, externals: () => [], ...opts });
  catalog.list({ kind: 'active' }, undefined, 50); // warm up
  return { db, catalog };
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

describe('chat token totals perf', () => {
  it(`pages over ${SESSIONS} chats × ${DAYS} stats days within budget`, async () => {
    const { db, catalog } = catalogOf(true);
    const times: Record<string, number> = {
      page: await bestOf(5, () => catalog.list({ kind: 'active' }, undefined, 50)),
      projectPage: await bestOf(5, () =>
        catalog.list({ kind: 'project', projectId: '/work/proj-7' }, undefined, 50),
      ),
      // A long project list, scrolled to its end in one page.
      wholeProject: await bestOf(5, () =>
        catalog.list({ kind: 'project', projectId: '/work/proj-7' }, undefined, 500),
      ),
    };
    console.info(
      `chat token totals over ${SESSIONS} sessions × ${DAYS} days: ` +
        Object.entries(times)
          .map(([k, v]) => `${k} ${v.toFixed(1)} ms`)
          .join(', '),
    );
    const page = catalog.list({ kind: 'active' }, undefined, 50).items;
    expect(page[0]?.totalTokens).toBe(DAYS * (1000 + SESSIONS - 1 + 56_000));
    for (const [k, v] of Object.entries(times)) expect(v, k).toBeLessThanOrEqual(50 * slack);
    db.close();
  });

  it('rebuilding the corpus costs about the same with statistics as without', () => {
    // No absolute budget: the full rebuild's cost predates the totals. What must not
    // come back is a per-chat sum over stats days in it (that made it ~3× slower).
    // Both catalogs are timed in turn, so a load spike hits both, and the medians
    // are compared.
    const withStats = catalogOf(true);
    const without = catalogOf(false);
    const rebuild = (c: Catalog): number => {
      const t0 = performance.now();
      c.invalidate();
      c.corpus();
      return performance.now() - t0;
    };
    const a: number[] = [];
    const b: number[] = [];
    for (let i = 0; i < 9; i++) {
      a.push(rebuild(withStats.catalog));
      b.push(rebuild(without.catalog));
    }
    const [statsMs, plainMs] = [median(a), median(b)];
    console.info(
      `corpus rebuild over ${SESSIONS} sessions (median of 9): ` +
        `${statsMs.toFixed(1)} ms with statistics, ${plainMs.toFixed(1)} ms without`,
    );
    expect(statsMs).toBeLessThanOrEqual(plainMs * 1.5 + 5);
    withStats.db.close();
    without.db.close();
  });
});
