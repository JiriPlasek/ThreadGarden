import { describe, expect, it } from 'vitest';
import { queryAnalytics, topicWords } from '../../src/history/analytics.js';
import { TOPICS_VERSION, type TopicsSnapshot } from '../../src/chat/topics.js';
import { openDb, type Db } from '../../src/history/db.js';
import { STATS_VERSION, type SessionStats } from '../../src/history/stats.js';
import type { SDKSessionInfo } from '../../src/sdk/adapter.js';

/** Local times, so the tests hold in every time zone. */
const at = (month: number, day: number, hour = 10): number =>
  new Date(2026, month - 1, day, hour).getTime();
const NOW = at(10, 31, 18); // Saturday 31 October 2026

const row = (day: string, model: string, o: Partial<SessionStats['days'][number]> = {}) => ({
  day,
  model,
  userMessages: 0,
  assistantMessages: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  ...o,
});

type Fixture = {
  id: string;
  project: string;
  title?: string;
  stats: Partial<SessionStats> & { firstAt: number };
};

const seed = (fixtures: Fixture[], projects: Record<string, string> = {}): Db => {
  const db = openDb(':memory:');
  for (const f of fixtures) {
    const info: SDKSessionInfo = {
      sessionId: f.id,
      lastModified: f.stats.lastAt ?? f.stats.firstAt,
      fileSize: 1,
      cwd: f.project,
      summary: f.title ?? '',
    };
    db.upsertSession(info, f.project);
    db.markIndexed(info);
    db.replaceStats(
      f.id,
      {
        lastAt: f.stats.firstAt,
        days: [],
        hours: [],
        tools: [],
        agents: [],
        ...f.stats,
      },
      STATS_VERSION,
    );
  }
  for (const [projectId, displayName] of Object.entries(projects)) {
    db.upsertProject({ projectId, path: projectId, displayName });
  }
  return db;
};

const fixtures: Fixture[] = [
  {
    id: 'a',
    project: '/w/alpha',
    title: 'Fix the indexer backfill',
    stats: {
      firstAt: at(10, 30, 9),
      days: [
        row('2026-10-30', '', { userMessages: 2 }),
        row('2026-10-30', 'claude-sonnet-4-6', {
          assistantMessages: 2,
          inputTokens: 100,
          outputTokens: 1000,
          cacheReadTokens: 5000,
          cacheCreationTokens: 50,
        }),
        row('2026-10-31', '', { userMessages: 1 }),
        row('2026-10-31', 'claude-opus-5-5', { assistantMessages: 1, outputTokens: 500 }),
      ],
      hours: [
        { day: '2026-10-30', hour: 9, messages: 4 }, // Friday
        { day: '2026-10-31', hour: 14, messages: 2 }, // Saturday
      ],
      tools: [
        { day: '2026-10-30', name: 'Read', calls: 5 },
        { day: '2026-10-31', name: 'Bash', calls: 2 },
      ],
      agents: [{ day: '2026-10-30', type: 'Explore', calls: 2 }],
    },
  },
  {
    id: 'b',
    project: '/w/beta',
    title: 'Indexer progress in settings',
    stats: {
      firstAt: at(10, 26, 11),
      days: [
        row('2026-10-26', '', { userMessages: 1 }),
        row('2026-10-26', 'claude-sonnet-4-6', { assistantMessages: 1, outputTokens: 200 }),
      ],
      hours: [{ day: '2026-10-26', hour: 11, messages: 2 }], // Monday
      tools: [{ day: '2026-10-26', name: 'Read', calls: 1 }],
      agents: [{ day: '2026-10-26', type: 'Plan', calls: 1 }],
    },
  },
  {
    // Outside 7 days and 30 days; inside 90 days.
    id: 'c',
    project: '/w/alpha',
    title: 'Old work on the release',
    stats: {
      firstAt: at(8, 20),
      days: [row('2026-08-20', '', { userMessages: 3 })],
      hours: [{ day: '2026-08-20', hour: 10, messages: 3 }],
      tools: [{ day: '2026-08-20', name: 'Grep', calls: 9 }],
    },
  },
];

describe('detailed analytics', () => {
  const codex = 'codex-12345678-1234-1234-1234-123456789012';

  it('sums only in-range days per runtime, project and chat, with tool and user counts', () => {
    const db = seed(
      [
        ...fixtures,
        {
          id: codex,
          project: '/w/alpha',
          title: 'Review the indexer',
          stats: {
            firstAt: at(9, 1),
            lastAt: at(10, 31),
            days: [
              row('2026-09-01', 'gpt-6-sol', { assistantMessages: 20, inputTokens: 100000 }),
              row('2026-10-30', '', { userMessages: 1 }),
              row('2026-10-30', 'gpt-6-sol', {
                assistantMessages: 6,
                inputTokens: 100,
                outputTokens: 500,
                cacheReadTokens: 200,
                cacheCreationTokens: 20,
              }),
              row('2026-10-31', 'custom-model', { assistantMessages: 2, outputTokens: 150 }),
            ],
            tools: [
              { day: '2026-09-01', name: 'Old', calls: 999 },
              { day: '2026-10-30', name: 'Read', calls: 12 },
              { day: '2026-10-30', name: 'Edit', calls: 15 },
              { day: '2026-10-31', name: 'Read', calls: 5 },
            ],
          },
        },
      ],
      { '/w/alpha': 'Alpha' },
    );
    const q = { range: '7d' as const, now: NOW, projectId: '/w/alpha' };
    const { details, ...summary } = queryAnalytics(db, { ...q, detailed: true });
    expect(summary).toEqual(queryAnalytics(db, q));
    const price = (100 * 2 + 500 * 10 + 200 * 0.2 + 20 * 2.5) / 1e6;
    const chat = details!.chats.find((c) => c.sessionId === codex);
    expect(chat).toEqual({
      sessionId: codex,
      projectId: '/w/alpha',
      projectName: 'Alpha',
      runtime: 'codex',
      title: 'Review the indexer',
      messages: 9,
      userMessages: 1,
      assistantMessages: 8,
      tokens: 970,
      outputTokens: 650,
      costUsd: price,
      activeDays: 2,
      lastAt: at(10, 31),
      toolCalls: 32,
      topTool: { name: 'Read', calls: 17 },
    });
    expect(details!.chats).toHaveLength(2);
    expect(details!.runtimes).toEqual([
      {
        runtime: 'claude',
        chats: 1,
        messages: 6,
        tokens: 6650,
        outputTokens: 1500,
        costUsd: details!.chats[0]!.costUsd,
      },
      { runtime: 'codex', chats: 1, messages: 9, tokens: 970, outputTokens: 650, costUsd: price },
    ]);
    expect(details!.projects).toMatchObject([
      { projectId: '/w/alpha', name: 'Alpha', chats: 2, messages: 15, tokens: 7620 },
    ]);
    expect(details!.projects[0]!.costUsd).toBeCloseTo(summary.kpis.estimatedCostUsd!, 12);
    expect(details!.activeDays).toEqual(['2026-10-30', '2026-10-31']);
    expect(details!.modelDays).toContainEqual({
      day: '2026-10-31',
      model: 'custom-model',
      output: 150,
      costUsd: null,
    });
    expect(details!.topics).toContainEqual({ word: 'indexer', chats: 2 });
    expect(details!.titles).toBe(2);
    db.close();
  });

  it('keeps exact active dates over weeks and accounts for tokens without a main-chat message', () => {
    const db = seed([
      fixtures[0]!,
      {
        id: codex,
        project: '/w/other',
        title: 'Unread',
        stats: {
          firstAt: at(1, 3),
          days: [row('2026-01-03', 'unpriced', { outputTokens: 77 })],
        },
      },
    ]);
    const all = queryAnalytics(db, { range: 'all', detailed: true, now: NOW });
    expect(all.bucket).toBe('week');
    expect(all.kpis.chats).toBe(1);
    expect(all.details!.activeDays).toEqual(['2026-10-30', '2026-10-31']);
    expect(all.details!.modelDays).toContainEqual({
      day: '2026-01-03',
      model: 'unpriced',
      output: 77,
      costUsd: null,
    });
    expect(all.details!.runtimes[1]).toMatchObject({
      runtime: 'codex',
      tokens: 77,
      chats: 0,
      costUsd: null,
    });
    expect(all.details!.chats[1]).toMatchObject({
      activeDays: 0,
      lastAt: null,
      messages: 0,
      costUsd: null,
    });
    db.close();
  });

  it('keeps individual model, title and ranking rows outside the local chart leaders', () => {
    const db = seed(
      Array.from({ length: 11 }, (_, i) => ({
        id: 's-' + i,
        project: '/w/p-' + i,
        title: 'Release project' + i,
        stats: {
          firstAt: at(10, 31),
          days: [
            row('2026-10-31', 'model-' + i, { assistantMessages: 11 - i, outputTokens: i + 1 }),
          ],
          tools: [{ day: '2026-10-31', name: 'Tool' + i, calls: i + 1 }],
          agents: [{ day: '2026-10-31', type: 'Agent' + i, calls: i + 1 }],
        },
      })),
    );
    const r = queryAnalytics(db, { range: '7d', detailed: true, now: NOW });
    expect(r.tokens.models).toContain('Other');
    expect(r.details!.modelDays).toHaveLength(11);
    expect(r.details!.projects[0]).toMatchObject({ projectId: '/w/p-10', tokens: 11 });
    for (const key of ['tools', 'agents', 'projects'] as const) {
      expect(r[key]).toHaveLength(10);
      expect(r.details![key]).toHaveLength(11);
    }
    expect(r.topics).toEqual([]);
    expect(r.details!.topics).toContainEqual({ word: 'release', chats: 11 });
    expect(r.details!.topics).toContainEqual({ word: 'project10', chats: 1 });
    db.close();
  });

  it('counts moved history only on the owning machine, across rankings, charts and filters', () => {
    const db = seed(fixtures);
    const owner = seed(fixtures.slice(1));
    const move = (state: 'here' | 'away') =>
      db.setMovedChat({
        sessionId: 'a',
        state,
        peerMachineId: 'another',
        peerName: 'Laptop',
        at: NOW,
      });
    move('away');
    for (const projectId of [undefined, '/w/alpha']) {
      for (const detailed of [false, true]) {
        const q = { range: 'all' as const, now: NOW, projectId, detailed };
        expect(queryAnalytics(db, q)).toEqual(queryAnalytics(owner, q));
      }
    }
    move('here');
    expect(queryAnalytics(db, { range: 'all', now: NOW }).kpis.chats).toBe(3);
    db.close();
    owner.close();
  });

  it('bounds displayed chats without losing unpriced token or repetitive tool outliers or rollup totals', () => {
    const db = seed(
      Array.from({ length: 510 }, (_, i) => ({
        id: 'chat-' + i,
        project: '/w/project',
        stats: {
          firstAt: at(10, 31),
          days: [
            row('2026-10-31', '', { userMessages: 1 }),
            row('2026-10-31', i < 508 ? 'gpt-6-sol' : 'custom', {
              assistantMessages: 1,
              outputTokens: i === 508 ? 100000 : i === 509 ? 1 : 100,
            }),
          ],
          tools: i === 509 ? [{ day: '2026-10-31', name: 'Repeat', calls: 500 }] : [],
        },
      })),
    );
    const { details, kpis } = queryAnalytics(db, { range: 'all', detailed: true, now: NOW });
    expect(details!.chats).toHaveLength(500);
    expect(details!.chatsTruncated).toBe(true);
    expect(details!.truncated).toBe(false);
    expect(details!.chats.map((c) => c.sessionId)).toEqual(
      expect.arrayContaining(['chat-508', 'chat-509']),
    );
    expect(details!.projects[0]).toMatchObject({ chats: 510, tokens: kpis.tokens });
    expect(details!.runtimes[0]).toMatchObject({ chats: 510, tokens: kpis.tokens });
    db.close();
  });
});

describe('queryAnalytics', () => {
  it('aggregates the last 7 days', () => {
    const db = seed(fixtures, { '/w/alpha': 'alpha', '/w/beta': 'beta' });
    const r = queryAnalytics(db, { range: '7d', now: NOW });
    expect(r).toMatchObject({ range: '7d', from: '2026-10-25', to: '2026-10-31', bucket: 'day' });
    // Sonnet 4.6 at $3 / $15 / $0.30 read / $3.75 write, Opus 5.5 at $4 / $20 per million.
    const sonnet30 = (100 * 3 + 1000 * 15 + 5000 * 0.3 + 50 * 3.75) / 1e6;
    const sonnet26 = (200 * 15) / 1e6;
    const opus31 = (500 * 20) / 1e6;
    const { estimatedCostUsd, ...kpis } = r.kpis;
    expect(kpis).toEqual({
      chats: 2,
      messages: 8,
      outputTokens: 1700,
      tokens: 100 + 1000 + 5000 + 50 + 500 + 200,
      unpricedModels: [],
      activeDays: 3,
      busiestProject: { projectId: '/w/alpha', name: 'alpha', messages: 6 },
    });
    expect(estimatedCostUsd).toBeCloseTo(sonnet30 + sonnet26 + opus31, 12);
    expect(r.tokens.totals[0]!.costUsd).toBeCloseTo(sonnet30 + sonnet26, 12);
    expect(r.tokens.totals[1]!.costUsd).toBeCloseTo(opus31, 12);
    const costOn = (day: string) => r.tokens.costDays!.find((d) => d.day === day)?.values;
    expect(costOn('2026-10-30')?.[0]).toBeCloseTo(sonnet30, 12);
    expect(costOn('2026-10-30')?.[1]).toBe(0);
    expect(costOn('2026-10-31')?.[1]).toBeCloseTo(opus31, 12);
    expect(r.tokens.costDays!).toHaveLength(7);
    expect(r.activity).toHaveLength(7);
    expect(r.activity[0]).toEqual({ day: '2026-10-25', messages: 0, chatsStarted: 0 });
    expect(r.activity.find((d) => d.day === '2026-10-30')).toEqual({
      day: '2026-10-30',
      messages: 4,
      chatsStarted: 1,
    });
    expect(r.activity.find((d) => d.day === '2026-10-26')?.chatsStarted).toBe(1);
    expect(r.tokens.models).toEqual(['claude-sonnet-4-6', 'claude-opus-5-5']);
    expect(r.tokens.days.find((d) => d.day === '2026-10-30')?.values).toEqual([1000, 0]);
    expect(r.tokens.days.find((d) => d.day === '2026-10-31')?.values).toEqual([0, 500]);
    expect(r.tokens.totals[0]).toMatchObject({
      model: 'claude-sonnet-4-6',
      input: 100,
      output: 1200,
      cacheRead: 5000,
      cacheCreation: 50,
    });
    expect(r.projects).toEqual([
      { projectId: '/w/alpha', name: 'alpha', messages: 6, chats: 1 },
      { projectId: '/w/beta', name: 'beta', messages: 2, chats: 1 },
    ]);
    expect(r.tools).toEqual([
      { name: 'Read', calls: 6 },
      { name: 'Bash', calls: 2 },
    ]);
    expect(r.agents).toEqual([
      { type: 'Explore', calls: 2 },
      { type: 'Plan', calls: 1 },
    ]);
    expect(r.heatmap).toHaveLength(7);
    expect(r.heatmap.every((h) => h.length === 24)).toBe(true);
    expect(r.heatmap[4]![9]).toBe(4); // Friday 09:00
    expect(r.heatmap[5]![14]).toBe(2); // Saturday 14:00
    expect(r.heatmap[0]![11]).toBe(2); // Monday 11:00
    expect(r.heatmap.flat().reduce((a, b) => a + b, 0)).toBe(8);
    expect(r.topics[0]).toEqual({ word: 'indexer', chats: 2 });
    expect(r.pending).toBe(0);
  });

  it('filters to one project', () => {
    const db = seed(fixtures, { '/w/alpha': 'alpha', '/w/beta': 'beta' });
    const r = queryAnalytics(db, { range: '90d', projectId: '/w/alpha', now: NOW });
    expect(r.projectId).toBe('/w/alpha');
    expect(r.kpis.chats).toBe(2);
    expect(r.kpis.messages).toBe(9);
    expect(r.projects.map((p) => p.projectId)).toEqual(['/w/alpha']);
    expect(r.tools.map((t) => t.name)).toEqual(['Grep', 'Read', 'Bash']);
    expect(r.agents).toEqual([{ type: 'Explore', calls: 2 }]);
    expect(r.activity).toHaveLength(90);
  });

  it('"all" starts at the first day with statistics; long spans are bucketed by week', () => {
    const db = seed(fixtures);
    const all = queryAnalytics(db, { range: 'all', now: NOW });
    expect(all.from).toBe('2026-08-20');
    expect(all.bucket).toBe('day');
    expect(all.kpis.messages).toBe(11);
    expect(all.projects[0]?.name).toBe('alpha'); // no project row yet: the folder's name

    const long = seed([
      ...fixtures,
      {
        id: 'old',
        project: '/w/alpha',
        stats: { firstAt: at(1, 7), days: [row('2026-01-07', '', { userMessages: 1 })] },
      },
    ]);
    const weeks = queryAnalytics(long, { range: 'all', now: NOW });
    expect(weeks.bucket).toBe('week');
    expect(weeks.from).toBe('2026-01-05'); // the Monday of that week
    expect(weeks.activity[0]).toEqual({ day: '2026-01-05', messages: 1, chatsStarted: 1 });
    expect(weeks.activity.at(-1)?.day).toBe('2026-10-26');
    expect(weeks.activity.at(-1)?.messages).toBe(8);
    expect(weeks.activity.reduce((n, w) => n + w.messages, 0)).toBe(12);
    expect(weeks.tokens.days).toHaveLength(weeks.activity.length);
  });

  it('folds models after the fourth into Other', () => {
    const models = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    const db = seed([
      {
        id: 'x',
        project: '/w/x',
        stats: {
          firstAt: at(10, 31),
          days: models.map((m, i) => row('2026-10-31', m, { outputTokens: 600 - i * 100 })),
        },
      },
    ]);
    const r = queryAnalytics(db, { range: '7d', now: NOW });
    expect(r.tokens.models).toEqual(['m1', 'm2', 'm3', 'm4', 'Other']);
    expect(r.tokens.days.at(-1)?.values).toEqual([600, 500, 400, 300, 300]);
    expect(r.tokens.totals).toHaveLength(6);
  });

  it("Other's cost", () => {
    const models = [
      'claude-opus-5-5',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-haiku-5-5',
    ];
    const db = seed([
      {
        id: 'x',
        project: '/w/x',
        stats: {
          firstAt: at(10, 31),
          days: models.map((m, i) => row('2026-10-31', m, { outputTokens: 600 - i * 100 })),
        },
      },
    ]);
    const r = queryAnalytics(db, { range: '7d', now: NOW });
    expect(r.tokens.models.at(-1)).toBe('Other');
    // Sonnet 5 writes 200 at $10, Haiku 5.5 writes 100 at $0.50 per million.
    const other = (200 * 10 + 100 * 0.5) / 1e6;
    expect(r.tokens.costDays!.at(-1)?.values[4]).toBeCloseTo(other, 12);
    expect(r.tokens.costDays!.at(-1)?.values[0]).toBeCloseTo((600 * 20) / 1e6, 12);
  });

  it('unpriced models', () => {
    const db = seed([
      {
        id: 'x',
        project: '/w/x',
        stats: {
          firstAt: at(10, 31),
          days: [
            row('2026-10-31', 'claude-opus-5-5', { outputTokens: 1000 }),
            row('2026-10-31', 'unknown', { outputTokens: 50, inputTokens: 5 }),
            row('2026-10-31', 'claude-3-5-sonnet-20241022', { cacheReadTokens: 70 }),
          ],
        },
      },
    ]);
    const r = queryAnalytics(db, { range: '7d', now: NOW });
    expect(r.kpis.unpricedModels).toEqual(['claude-3-5-sonnet-20241022', 'unknown']);
    expect(r.kpis.tokens).toBe(1000 + 50 + 5 + 70);
    expect(r.kpis.estimatedCostUsd).toBeCloseTo((1000 * 20) / 1e6, 12);
    const cost = Object.fromEntries(r.tokens.totals.map((t) => [t.model, t.costUsd]));
    expect(cost).toEqual({
      'claude-opus-5-5': expect.closeTo((1000 * 20) / 1e6, 12),
      unknown: null,
      'claude-3-5-sonnet-20241022': null,
    });
    // An unpriced model's slot is null in every bucket, never a $0 to chart.
    const slots = r.tokens.models;
    for (const d of r.tokens.costDays!) {
      expect(d.values[slots.indexOf('unknown')]).toBeNull();
      expect(d.values[slots.indexOf('claude-3-5-sonnet-20241022')]).toBeNull();
      expect(d.values[slots.indexOf('claude-opus-5-5')]).not.toBeNull();
    }
  });

  it('an empty range has zeros everywhere and no busiest project', () => {
    const db = seed([]);
    const r = queryAnalytics(db, { range: '30d', now: NOW });
    expect(r.kpis).toEqual({
      chats: 0,
      messages: 0,
      outputTokens: 0,
      tokens: 0,
      estimatedCostUsd: 0,
      unpricedModels: [],
      activeDays: 0,
      busiestProject: null,
    });
    expect(r.tokens.costDays!).toHaveLength(30);
    expect(r.tokens.costDays!.every((d) => d.values.length === 0)).toBe(true);
    expect(r.activity).toHaveLength(30);
    expect(r.tokens.models).toEqual([]);
    expect(r.projects).toEqual([]);
    expect(r.topics).toEqual([]);
    const all = queryAnalytics(db, { range: 'all', now: NOW });
    expect(all.from).toBe('2026-10-31');
    expect(all.activity).toHaveLength(1);
  });

  it('keeps the all-projects sums equal to the per-session rows through replace and delete', () => {
    const db = seed(fixtures, { '/w/alpha': 'alpha', '/w/beta': 'beta' });
    const sums = () =>
      db.raw
        .prepare(
          `SELECT
             (SELECT COALESCE(SUM(messages), 0) FROM stats_all_days) AS m,
             (SELECT COALESCE(SUM(user_messages + assistant_messages), 0) FROM stats_days) AS m2,
             (SELECT COALESCE(SUM(output_tokens), 0) FROM stats_all_days) AS o,
             (SELECT COALESCE(SUM(output_tokens), 0) FROM stats_days) AS o2,
             (SELECT COALESCE(SUM(calls), 0) FROM stats_all_tools) AS t,
             (SELECT COALESCE(SUM(calls), 0) FROM stats_tools) AS t2,
             (SELECT COALESCE(SUM(calls), 0) FROM stats_all_agents) AS a,
             (SELECT COALESCE(SUM(calls), 0) FROM stats_agents) AS a2,
             (SELECT COALESCE(SUM(messages), 0) FROM stats_all_hours) AS h,
             (SELECT COALESCE(SUM(messages), 0) FROM stats_hours) AS h2`,
        )
        .get() as Record<string, number>;
    const same = () => {
      const s = sums();
      expect([s.m, s.o, s.t, s.a, s.h]).toEqual([s.m2, s.o2, s.t2, s.a2, s.h2]);
      return s;
    };
    expect(same().m).toBe(11);
    // Re-indexing a: fewer messages and another tool.
    db.replaceStats(
      'a',
      {
        firstAt: at(10, 30, 9),
        lastAt: at(10, 30, 9),
        days: [row('2026-10-30', '', { userMessages: 1 })],
        hours: [{ day: '2026-10-30', hour: 9, messages: 1 }],
        tools: [{ day: '2026-10-30', name: 'Edit', calls: 1 }],
        agents: [],
      },
      STATS_VERSION,
    );
    expect(same().m).toBe(6);
    db.deleteSession('b');
    expect(same().m).toBe(4);
    const r = queryAnalytics(db, { range: '7d', now: NOW });
    expect(r.tools).toEqual([{ name: 'Edit', calls: 1 }]);
    expect(r.agents).toEqual([]);
    expect(r.kpis.messages).toBe(1);
  });

  it('counts indexed chats whose statistics are still pending', () => {
    const db = seed(fixtures);
    const info = { sessionId: 'later', summary: '', lastModified: NOW, fileSize: 1 };
    db.upsertSession(info, '/w/alpha');
    db.markIndexed(info);
    expect(queryAnalytics(db, { range: '7d', now: NOW }).pending).toBe(1);
  });

  it('uses the titles the app shows: a custom title wins', () => {
    const db = seed(fixtures);
    db.setCustomTitle('b', 'Rename the parser');
    const r = queryAnalytics(db, { range: '7d', now: NOW });
    const words = r.topics.map((t) => t.word);
    expect(words).toContain('parser');
    expect(words).not.toContain('settings');
  });
});

describe('topicWords', () => {
  it('ranks meaningful words by the number of titles they appear in', () => {
    const topics = topicWords([
      'Fix the flaky login test',
      'Login page: fix the layout',
      'Why is the login so slow?',
      'Untitled chat',
      'Refactor the parser — and the login',
    ]);
    expect(topics[0]).toEqual({ word: 'login', chats: 4 });
    expect(topics.find((t) => t.word === 'fix')?.chats).toBe(2);
    const words = topics.map((t) => t.word);
    for (const stop of ['the', 'why', 'is', 'so', 'and', 'untitled', 'chat']) {
      expect(words).not.toContain(stop);
    }
  });

  it('drops a word every title has, numbers and short tokens; keeps other scripts', () => {
    const topics = topicWords([
      'Summary 1: oprava přihlášení',
      'Summary 2: přihlášení v2',
      'Summary 3: ui of the app',
      'Summary 4: oprava',
      'Summary 5: přihlášení',
    ]);
    const words = topics.map((t) => t.word);
    expect(words).not.toContain('summary');
    expect(words).not.toContain('v2');
    expect(words).not.toContain('ui');
    expect(topics[0]).toEqual({ word: 'přihlášení', chats: 3 });
  });

  it('keeps at most `limit` words', () => {
    const titles = Array.from(
      { length: 50 },
      (_, i) => `topic${String.fromCharCode(97 + (i % 26))}word`,
    );
    expect(topicWords(titles, 5)).toHaveLength(5);
  });
});

describe('analytics by topic', () => {
  const CODEX = 'codex-00000000-0000-0000-0000-000000000001';
  const days = (model: string, outputTokens: number, day = '2026-10-30') => ({
    firstAt: at(10, 30, 9),
    days: [
      row(day, '', { userMessages: 1 }),
      row(day, model, { assistantMessages: 1, outputTokens }),
    ],
  });
  const more: Fixture[] = [
    ...fixtures,
    { id: 'd', project: '/w/beta', stats: days('claude-opus-5-5', 70_000) },
    // Nobody knows its price.
    { id: 'e', project: '/w/beta', stats: days('mystery-1', 4_000) },
    { id: 'f', project: '/w/alpha', stats: days('mystery-1', 600) },
    { id: CODEX, project: '/w/alpha', stats: days('gpt-6-sol', 900) },
    { id: 'g', project: '/w/alpha', stats: days('claude-haiku-5-5', 333) },
  ];
  const sorting = (db: Db, topics: Record<string, string>, waiting: string[]): TopicsSnapshot => {
    const rows = Object.entries(topics).map(([sessionId, topic]) => ({ sessionId, topic }));
    db.setTopics(TOPICS_VERSION, rows);
    return {
      enabled: true,
      working: true,
      sorted: rows.length,
      total: rows.length + waiting.length,
      topics: db.topicsOf(TOPICS_VERSION),
      waiting: new Set(waiting),
    };
  };

  it('sums cost, tokens and chats per topic, dearest first, the rest last', () => {
    const db = seed(more);
    const topics = sorting(db, { a: 'bug', b: 'bug', c: 'docs', d: 'feature', e: 'other' }, ['g']);
    const r = queryAnalytics(db, { range: '7d', now: NOW, topics });
    expect(r.byTopic).toMatchObject({ enabled: true, working: true, sorted: 5, total: 6 });
    const [feature, bug, other, rest] = r.byTopic!.rows;
    // `c` (docs) has no message in these 7 days.
    expect(r.byTopic!.rows).toHaveLength(4);
    expect(feature).toMatchObject({ topic: 'feature', name: 'New features', chats: 1 });
    expect(feature).toMatchObject({ tokens: 70_000, costUsd: 1.4 });
    expect(bug).toMatchObject({ topic: 'bug', name: 'Bug fixes', chats: 2, tokens: 6_850 });
    expect(other).toEqual({
      topic: 'other',
      name: 'Other',
      chats: 1,
      tokens: 4_000,
      costUsd: null,
    });
    expect(rest).toMatchObject({ topic: null, name: '', chats: 3, tokens: 600 + 900 + 333 });
    expect(rest!.costUsd).toBeCloseTo((900 * 10 + 333 * 0.5) / 1e6, 12);
    expect(r.byTopic).toMatchObject({ waiting: 1, codex: 1 });
  });

  it.each(['7d', '30d', '90d', 'all'] as const)('adds up to the KPIs: %s', (range) => {
    const db = seed(more);
    // A topic this build does not know counts as none.
    const topics = sorting(db, { a: 'bug', c: 'docs', d: 'feature', e: 'other', g: 'zzz' }, ['b']);
    for (const projectId of [undefined, '/w/alpha', '/w/beta']) {
      const r = queryAnalytics(db, { range, projectId, now: NOW, topics });
      const sum = (k: 'chats' | 'tokens' | 'costUsd') =>
        r.byTopic!.rows.reduce((n, x) => n + (x[k] ?? 0), 0);
      expect(sum('chats')).toBe(r.kpis.chats);
      expect(sum('tokens')).toBe(r.kpis.tokens);
      expect(sum('costUsd')).toBeCloseTo(r.kpis.estimatedCostUsd!, 12);
    }
  });

  it('every chat sorted: no row for the rest; off: no rows; a service without it: nothing', () => {
    const db = seed(fixtures);
    const topics = sorting(db, { a: 'bug', b: 'bug', c: 'docs' }, []);
    const rows = (t?: TopicsSnapshot) =>
      queryAnalytics(db, { range: 'all', now: NOW, topics: t }).byTopic?.rows;
    expect(rows(topics)!.map((x) => x.topic)).toEqual(['bug', 'docs']);
    expect(rows({ ...topics, enabled: false })).toEqual([]);
    expect(rows()).toBeUndefined();
  });
});
