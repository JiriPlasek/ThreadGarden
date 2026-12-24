import type { Analytics, AnalyticsDetails } from '@threadgarden/protocol';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { tick } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import AnalyticsView from '../../src/lib/components/analytics/AnalyticsView.svelte';
import { mergeAnalytics } from '../../src/lib/state/analytics-merge';
import { CHANGE_REFRESH_MS } from '../../src/lib/state/analytics.svelte';
import { LOCAL, M1, setupTwoMachines } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';

// Two distinct machines deliberately share the same project and session IDs.
const usage = (
  runtime: 'claude' | 'codex',
  day = '2026-10-25',
): Analytics & { details: AnalyticsDetails } => {
  const costUsd = runtime === 'claude' ? 1 : null;
  const counts = { messages: 2, tokens: 11, outputTokens: 10, costUsd };
  const project = { projectId: 'p1', name: 'alpha', chats: 1, messages: 2 };
  const tools = [{ name: 'Read', calls: 3 }];
  const agents = [{ type: 'Explore', calls: 1 }];
  const topics = [{ word: 'login', chats: 1 }];
  return {
    range: '30d',
    from: day,
    to: day,
    bucket: 'day',
    activity: [{ day, messages: 2, chatsStarted: 1 }],
    kpis: {
      chats: 1,
      messages: 2,
      activeDays: 1,
      busiestProject: project,
      outputTokens: 10,
      tokens: 11,
      estimatedCostUsd: costUsd ?? 0,
      unpricedModels: costUsd === null ? [runtime] : [],
    },
    tokens: {
      models: [runtime],
      days: [{ day, values: [10] }],
      costDays: [{ day, values: [costUsd] }],
      totals: [{ model: runtime, input: 1, output: 10, cacheRead: 0, cacheCreation: 0, costUsd }],
    },
    projects: [project],
    agents,
    tools,
    topics,
    pending: 0,
    heatmap: Array.from({ length: 7 }, (_, i) =>
      Array.from({ length: 24 }, (_, h) => (i === 6 && h === 2 ? 2 : 0)),
    ),
    byTopic: {
      enabled: false,
      working: false,
      sorted: 0,
      total: 0,
      waiting: 0,
      codex: 0,
      rows: [],
    },
    details: {
      runtimes: [{ runtime, chats: 1, ...counts }],
      projects: [{ ...project, ...counts }],
      activeDays: [day],
      modelDays: [{ day, model: runtime, output: 10, costUsd }],
      chats: [
        {
          runtime,
          ...counts,
          title: 'Login',
          projectId: 'p1',
          projectName: 'alpha',
          sessionId: 's1',
          userMessages: 1,
          assistantMessages: 1,
          toolCalls: 3,
          activeDays: 1,
          lastAt: null,
        },
      ],
      agents,
      tools,
      topics,
      titles: 1,
      chatsTruncated: false,
      truncated: false,
    },
  };
};

const combined = (here: Analytics, remote: Analytics) =>
  mergeAnalytics([
    { machineId: LOCAL, machineName: 'This PC', local: true, data: here },
    { machineId: M1, machineName: 'Ubuntu PC', local: false, data: remote },
  ])!;

describe('Merging analytics', () => {
  it('unions local calendar days and keeps costs, model slots and output aligned across time zones', () => {
    const data = combined(usage('claude'), usage('codex', '2026-10-26'));
    expect(data.kpis).toMatchObject({
      chats: 2,
      messages: 4,
      outputTokens: 20,
      tokens: 22,
      activeDays: 2,
      estimatedCostUsd: 1,
      unpricedModels: ['codex'],
    });
    expect(data.from).toBe('2026-10-25');
    expect(data.to).toBe('2026-10-26');
    expect(data.tokens.models).toEqual(['claude', 'codex']);
    expect(data.tokens.days.map((d) => d.values)).toEqual([
      [10, 0],
      [0, 10],
    ]);
    expect(data.tokens.costDays?.map((d) => d.values)).toEqual([
      [1, null],
      [0, null],
    ]);
    expect(data.projectTokens.map((p) => p.machineId)).toEqual([LOCAL, M1]);
    expect(data.heatmap[6]![2]).toBe(4);
    expect(data.tools).toEqual([{ name: 'Read', calls: 6 }]);
    expect(data.agents).toEqual([{ type: 'Explore', calls: 2 }]);
    expect(data.topics).toEqual([{ word: 'login', chats: 2 }]);
  });

  it('rebuckets a daily answer into Monday weeks without losing overlapping active dates', () => {
    const weekly = usage('claude');
    weekly.bucket = 'week';
    weekly.from =
      weekly.activity[0]!.day =
      weekly.tokens.days[0]!.day =
      weekly.tokens.costDays![0]!.day =
        '2026-10-19';
    const data = combined(weekly, usage('claude'));
    expect(data.bucket).toBe('week');
    expect(data.kpis.activeDays).toBe(1);
    expect(data.activeDaysKnown).toBe(true);
    expect(data.activity).toEqual([{ day: weekly.from, messages: 4, chatsStarted: 2 }]);
    expect(data.tokens.days).toEqual([{ day: weekly.from, values: [20] }]);
    expect(data.tokens.costDays).toEqual([{ day: weekly.from, values: [2] }]);
    expect(data.runtimes).toEqual([
      { runtime: 'claude', chats: 2, messages: 4, tokens: 22, outputTokens: 20, costUsd: 2 },
    ]);

    // Older services send only a weekly graph. Distinct dates would be a guess.
    const older: Analytics = { ...weekly };
    delete older.details;
    delete older.kpis.tokens;
    const mixed = combined(older, usage('claude'));
    expect(mixed.activeDaysKnown).toBe(false);
    expect(mixed.kpis.tokens).toBe(22);
    expect(mixed.tokens.days).toEqual(data.tokens.days);
  });

  it('ranks the combined models, including a model hidden inside a machine’s Other bucket', () => {
    const local = usage('claude');
    const other = usage('codex');
    const day = local.from;
    const models = ['a', 'b', 'c', 'd'];
    const totals = models.map((model) => ({ ...local.tokens.totals[0]!, model, output: 11 }));
    local.tokens = {
      models: [...models, 'Other'],
      totals: [...totals, ...other.tokens.totals],
      days: [{ day, values: [11, 11, 11, 11, 10] }],
      costDays: [{ day, values: [1, 1, 1, 1, null] }],
    };
    local.details.modelDays = local.tokens.totals.map(({ model, output, costUsd }) => ({
      day,
      model,
      output,
      costUsd: costUsd ?? null,
    }));
    const merged = combined(local, other);
    expect(merged.tokens.models).toEqual(['codex', 'a', 'b', 'c', 'Other']);
    expect(merged.tokens.days[0]!.values).toEqual([20, 11, 11, 11, 11]);
    expect(merged.tokens.costDays![0]!.values).toEqual([null, 1, 1, 1, 1]);
    // A limited response is still lossless in aggregate, even though its tail cannot be split.
    local.details.truncated = true;
    expect(combined(local, other).tokens.days).toEqual(merged.tokens.days);
    local.details.modelDaysTruncated = true;
    local.details.modelDays = [];
    expect(combined(local, other).tokens.days[0]!.values).toEqual([11, 11, 11, 11, 20]);
  });

  it('applies title word cutoffs to the combined corpus and uses the wider tool ranking', () => {
    const a = usage('claude'),
      b = usage('codex');
    for (const data of [a, b]) {
      data.details.titles = 5;
      data.details.topics = [
        { word: 'common', chats: 5 },
        { word: 'login', chats: 1 },
      ];
      data.details.tools = [...data.tools, { name: 'Glob', calls: 9 }];
    }
    b.details.topics.push({ word: 'rare', chats: 1 });
    const merged = combined(a, b);
    expect(merged.topics).toEqual([{ word: 'login', chats: 2 }]);
    expect(merged.tools[0]).toEqual({ name: 'Glob', calls: 18 });
  });
});

describe('Analytics across machines', () => {
  const setup = (m1Status: 'on' | 'refused' = 'on') =>
    setupTwoMachines({
      m1Status,
      configure: (server) => {
        server.handlers['analytics.get'] = () => usage('claude');
        server.handlers['analytics.setTopics'] = () => ({});
      },
      configureRemote: (remote) => {
        remote.handlers['analytics.get'] = () => usage('codex');
      },
    });

  it('combines all machines by default and sends a project filter only to its owner', async () => {
    const { app, context, remote, server } = await setup();
    render(AnalyticsView, { context });
    const { analytics } = app;
    await waitFor(() => expect(analytics.machineIds).toEqual([LOCAL, M1]));
    expect(analytics.chats.map((c) => [c.machineId, c.sessionId])).toEqual([
      [LOCAL, 's1'],
      [M1, 's1'],
    ]);
    expect(analytics.data?.kpis.messages).toBe(4);
    expect(analytics.data?.kpis.activeDays).toBe(1);
    expect(
      screen.getByRole('option', { name: 'All connected machines', selected: true }),
    ).toBeTruthy();
    const runtimes = screen.getByRole('figure', { name: 'Usage by runtime' });
    expect(within(runtimes).getByText('Claude')).toBeTruthy();
    expect(within(runtimes).getByText('Codex')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'alpha · This PC' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'alpha · Ubuntu PC' })).toBeTruthy();
    const projects = screen.getByRole('figure', { name: 'Tokens by project' });
    await userEvent.click(within(projects).getByRole('button', { name: /alpha · Ubuntu PC/ }));
    await waitFor(() =>
      expect(remote.calls('analytics.get').at(-1)?.params).toEqual({
        range: '30d',
        detailed: true,
        projectId: 'p1',
      }),
    );
    expect(server.calls('analytics.get')).toHaveLength(1);
    expect(analytics.projectMachineId).toBe(M1);
    expect(analytics.chats.map((c) => c.machineId)).toEqual([M1]);
    expect(analytics.data?.byTopic).toBeUndefined();
    await fireEvent.change(screen.getByRole('combobox', { name: 'Machine' }), {
      target: { value: LOCAL },
    });
    await waitFor(() => expect(analytics.machineIds).toEqual([LOCAL]));
    expect(analytics.projectId).toBeNull();
    expect(server.calls('analytics.get').at(-1)?.params).toEqual({ range: '30d', detailed: true });
    expect(remote.calls('analytics.get')).toHaveLength(2);
  });

  it('clears rows from the previous project and range until the same machine answers', async () => {
    const { app, remote } = await setup();
    const { analytics } = app;
    const replies: ((data: Analytics) => void)[] = [];
    remote.handlers['analytics.get'] = () => new Promise<Analytics>((r) => replies.push(r));
    analytics.setProject('p1', M1);
    await waitFor(() => expect(replies).toHaveLength(1));
    replies[0]!({ ...usage('codex'), projectId: 'p1' });
    await waitFor(() => expect(analytics.chats[0]?.projectId).toBe('p1'));

    analytics.setProject('p2', M1);
    await waitFor(() => expect(replies).toHaveLength(2));
    expect(analytics.data).toBeNull();
    expect(analytics.chats).toEqual([]);
    const next = usage('codex');
    next.projectId = 'p2';
    next.details.chats[0]!.projectId = 'p2';
    replies[1]!(next);
    await waitFor(() => expect(analytics.chats[0]?.projectId).toBe('p2'));

    analytics.setRange('7d');
    await waitFor(() => expect(replies).toHaveLength(3));
    expect(analytics.data).toBeNull();
    expect(analytics.chats).toEqual([]);
    replies[2]!({ ...next, range: '7d' });
    await waitFor(() => expect(analytics.data?.range).toBe('7d'));
    const refresh = analytics.load();
    await waitFor(() => expect(replies).toHaveLength(4));
    expect(analytics.chats[0]?.projectId).toBe('p2');
    replies[3]!({ ...next, range: '7d' });
    await refresh;
  });

  it('keeps topic grouping local even when a remote service returns a topic card', async () => {
    const { app, context, server, remote } = await setup();
    render(AnalyticsView, { context });
    await screen.findByText(/Topic grouping covers This PC only/);
    await userEvent.click(screen.getByRole('button', { name: 'Group by topic' }));
    expect(server.calls('analytics.setTopics')).toHaveLength(1);
    app.analytics.setMachine(M1);
    await waitFor(() => expect(app.analytics.machineIds).toEqual([M1]));
    expect(screen.queryByRole('button', { name: 'Group by topic' })).toBeNull();
    await app.analytics.setTopics(true);
    expect(remote.calls('analytics.setTopics')).toHaveLength(0);
    expect(server.calls('analytics.setTopics')).toHaveLength(1);
  });

  it('notes disconnected machines and never asks their cached copy for usage', async () => {
    const { app, context, remote } = await setup('refused');
    render(AnalyticsView, { context });
    await waitFor(() => expect(app.analytics.machineIds).toEqual([LOCAL]));
    expect(screen.getByText(/Disconnected machines excluded · Ubuntu PC/)).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Ubuntu PC' })).toBeNull();
    expect(remote.calls('analytics.get')).toHaveLength(0);
  });

  it('keeps successful answers on a partial error and a retry recovers', async () => {
    const { app, context, remote } = await setup();
    remote.handlers['analytics.get'] = () => {
      throw new RpcFail('INTERNAL');
    };
    render(AnalyticsView, { context });
    expect((await screen.findByRole('alert')).textContent).toContain('Ubuntu PC');
    expect(app.analytics.machineIds).toEqual([LOCAL]);
    remote.handlers['analytics.get'] = () => usage('codex');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(app.analytics.machineIds).toEqual([LOCAL, M1]));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops stale relay data, follows machine changes and clears orphaned filters', async () => {
    const { app, server, remote, context } = await setup();
    const { analytics } = app;
    let reply!: (data: Analytics) => void;
    remote.handlers['analytics.get'] = () =>
      new Promise<Analytics>((r) => {
        reply = r;
      });
    render(AnalyticsView, { context });
    await waitFor(() => expect(analytics.machineIds).toEqual([LOCAL]));
    expect(analytics.loading).toBe(true);
    app.machines.get(M1)!.status = 'off';
    await waitFor(() => expect(analytics.loading).toBe(false));
    reply(usage('codex'));
    await Promise.resolve();
    expect(analytics.machineIds).toEqual([LOCAL]);
    remote.handlers['analytics.get'] = () => usage('codex');
    app.machines.get(M1)!.status = 'on';
    await waitFor(() => expect(analytics.machineIds).toEqual([LOCAL, M1]));
    analytics.setProject('p1', M1);
    await waitFor(() => expect(analytics.machineIds).toEqual([M1]));
    server.push('machines.changed', []);
    await waitFor(() => expect(analytics.machineIds).toEqual([LOCAL]));
    expect(analytics.projectId).toBeNull();
  });

  it('asks nobody again when the machines are only put in another order', async () => {
    const { app, server, remote, context } = await setup();
    render(AnalyticsView, { context });
    await waitFor(() => expect(app.analytics.machineIds).toEqual([LOCAL, M1]));
    await waitFor(() => expect(app.analytics.loading).toBe(false));
    const choices = () =>
      within(screen.getByRole('combobox', { name: 'Machine' }))
        .getAllByRole('option')
        .map((o) => o.textContent?.trim());
    expect(choices()).toEqual(['All connected machines', 'This PC', 'Ubuntu PC']);
    const asked = () => [server, remote].map((s) => s.calls('analytics.get').length);
    expect(asked()).toEqual([1, 1]);
    // A step of a drag, then it is let go.
    app.machines.order.try(M1, LOCAL);
    await tick();
    expect(app.analytics.loading).toBe(false);
    expect(choices()).toEqual(['All connected machines', 'Ubuntu PC', 'This PC']);
    app.machines.order.keep();
    await tick();
    expect(asked()).toEqual([1, 1]);
  });

  it('coalesces remote changes behind a slow relay and stops refreshing on close', async () => {
    const { app, remote } = await setup();
    let reply!: (data: Analytics) => void;
    remote.handlers['analytics.get'] = () =>
      new Promise<Analytics>((r) => {
        reply = r;
      });
    const stop = app.analytics.watch();
    await waitFor(() => expect(app.analytics.machineIds).toEqual([LOCAL]));
    vi.useFakeTimers();
    try {
      remote.push('sessions.changed', { sessionIds: ['s1'] });
      await vi.advanceTimersByTimeAsync(CHANGE_REFRESH_MS);
      expect(remote.calls('analytics.get')).toHaveLength(1);
      remote.handlers['analytics.get'] = () => usage('codex');
      reply(usage('codex'));
      await vi.advanceTimersByTimeAsync(0);
      expect(app.analytics.machineIds).toEqual([LOCAL, M1]);
      await vi.advanceTimersByTimeAsync(CHANGE_REFRESH_MS);
      expect(remote.calls('analytics.get')).toHaveLength(2);
      stop();
      remote.push('sessions.changed', { sessionIds: ['s1'] });
      await vi.advanceTimersByTimeAsync(CHANGE_REFRESH_MS);
      expect(remote.calls('analytics.get')).toHaveLength(2);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });
});
