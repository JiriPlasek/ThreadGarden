import type { Analytics, AnalyticsTopics } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AnalyticsView from '../../src/lib/components/analytics/AnalyticsView.svelte';
import { pausedText, sortedText } from '../../src/lib/components/analytics/topics';
import { PAUSED_REFRESH_MS, PENDING_REFRESH_MS } from '../../src/lib/state/analytics.svelte';
import { setup } from '../layout/harness';
import { RpcFail } from '../service/fake-ws';

const base: Analytics = {
  range: '30d',
  from: '2026-10-02',
  to: '2026-10-31',
  bucket: 'day',
  kpis: {
    chats: 12,
    messages: 340,
    outputTokens: 100,
    tokens: 1_250_000,
    estimatedCostUsd: 47.5,
    unpricedModels: [],
    activeDays: 5,
    busiestProject: null,
  },
  activity: [],
  tokens: { models: [], days: [], costDays: [], totals: [] },
  projects: [],
  tools: [],
  agents: [],
  heatmap: Array.from({ length: 7 }, () => Array<number>(24).fill(0)),
  topics: [{ word: 'indexer', chats: 4 }],
  pending: 0,
};
const off: AnalyticsTopics = {
  enabled: false,
  working: false,
  sorted: 0,
  total: 0,
  rows: [],
  waiting: 0,
  codex: 0,
};
const on: AnalyticsTopics = {
  enabled: true,
  working: true,
  sorted: 120,
  total: 480,
  rows: [
    { topic: 'feature', name: 'New features', chats: 6, tokens: 1_000_000, costUsd: 40 },
    { topic: 'bug', name: 'Bug fixes', chats: 3, tokens: 200_000, costUsd: 7.5 },
    { topic: 'docs', name: 'Docs and writing', chats: 1, tokens: 40_000, costUsd: null },
    { topic: null, name: '', chats: 2, tokens: 10_000, costUsd: null },
  ],
  waiting: 1,
  codex: 1,
};
const CARD = 'Estimated cost by topic';

const view = async (byTopic: AnalyticsTopics | undefined) => {
  const answer = { current: byTopic };
  const ctx = await setup((server) => {
    server.handlers['analytics.get'] = () => ({
      ...base,
      ...(answer.current ? { byTopic: answer.current } : {}),
    });
    server.handlers['analytics.setTopics'] = (p) => {
      answer.current = (p as { enabled: boolean }).enabled ? on : off;
      return {};
    };
  });
  render(AnalyticsView, { context: ctx.context });
  await screen.findByText('340');
  return { ...ctx, answer };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('Analytics by topic', () => {
  it('an older service shows nothing new', async () => {
    await view(undefined);
    expect(screen.queryByRole('figure', { name: CARD })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Group by topic' })).toBeNull();
  });

  it('asks first: opening Analytics turns nothing on, the button does', async () => {
    const { server } = await view(off);
    const card = screen.getByRole('figure', { name: CARD });
    expect(card.textContent).toContain("uses a little of your plan's usage");
    expect(within(card).queryByRole('table')).toBeNull();
    expect(server.calls('analytics.setTopics')).toHaveLength(0);
    await userEvent.click(within(card).getByRole('button', { name: 'Group by topic' }));
    expect(server.calls('analytics.setTopics').map((c) => c.params)).toEqual([{ enabled: true }]);
    expect(await screen.findByText('Sorted 120 of 480 chats')).toBeTruthy();
  });

  it('lists cost, tokens and chats per topic, with the progress below', async () => {
    await view(on);
    const card = screen.getByRole('figure', { name: CARD });
    const table = within(card).getByRole('table', { name: 'Estimated cost by topic' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getByRole('rowheader').textContent?.trim())).toEqual([
      'New features',
      'Bug fixes',
      'Docs and writing',
      'Not sorted yet',
    ]);
    const cells = (r: HTMLElement) =>
      within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent?.trim());
    expect(cells(rows[0]!)).toEqual(['$40', '1M', '6']);
    expect(cells(rows[2]!)).toEqual(['—', '40K', '1']);
    const progress = within(card).getByRole('progressbar', { name: 'Sorting chats' });
    expect(progress.getAttribute('aria-valuenow')).toBe('120');
    expect(progress.getAttribute('aria-valuemax')).toBe('480');
    expect(card.textContent).toContain("Codex chats aren't sorted");
    // The data table has every digit.
    await userEvent.click(within(card).getByRole('button', { name: 'Show data' }));
    expect(within(card).getByRole('cell', { name: '1,000,000' })).toBeTruthy();
  });

  it('"Not sorted" when none of them is waiting', async () => {
    await view({ ...on, working: false, sorted: 480, waiting: 0 });
    const card = screen.getByRole('figure', { name: CARD });
    expect(within(card).getByRole('rowheader', { name: 'Not sorted' })).toBeTruthy();
    expect(within(card).queryByRole('progressbar')).toBeNull();
  });

  it('can be turned off again', async () => {
    const { server } = await view(on);
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    expect(server.calls('analytics.setTopics').at(-1)!.params).toEqual({ enabled: false });
    expect(await screen.findByRole('button', { name: 'Group by topic' })).toBeTruthy();
  });

  it('a range without chats still shows the progress and the way off', async () => {
    await view({ ...on, rows: [], waiting: 0, codex: 0 });
    expect(screen.getByText('No chats in this range.')).toBeTruthy();
    expect(screen.getByText('Sorted 120 of 480 chats')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeTruthy();
  });

  it('says plainly when Claude cannot be asked, before and after', async () => {
    await view({ ...off, paused: { reason: 'noClaude' } });
    const card = screen.getByRole('figure', { name: CARD });
    expect(card.textContent).toContain("Claude Code can't run on this machine");
    const button = within(card).getByRole<HTMLButtonElement>('button', { name: 'Group by topic' });
    expect(button.disabled).toBe(true);
  });

  it('says so when the switch did not reach the service', async () => {
    const { server } = await view(off);
    server.handlers['analytics.setTopics'] = () => {
      throw new RpcFail('INTERNAL');
    };
    await userEvent.click(screen.getByRole('button', { name: 'Group by topic' }));
    expect(await screen.findByText("That didn't work. Try again.")).toBeTruthy();
  });
});

describe('the words', () => {
  const now = new Date(2026, 9, 31, 12, 0).getTime();
  const at = new Date(2026, 9, 31, 14, 30).getTime();
  it('progress', () => {
    const text = (o: Partial<AnalyticsTopics>) => sortedText({ ...on, ...o });
    expect(text({})).toBe('Sorted 120 of 480 chats');
    expect(text({ working: false, sorted: 478 })).toBe(
      'Sorted 478 of 480 chats. The rest are tried again later.',
    );
    expect(text({ working: false, paused: { reason: 'limit' } })).toBe('Sorted 120 of 480 chats.');
    expect(text({ working: false, sorted: 1480, total: 1480 })).toBe(
      'All 1,480 chats are sorted. New ones are sorted as they come.',
    );
    expect(text({ working: false, sorted: 0, total: 0 })).toBe(
      'No chats to sort yet. New ones are sorted as they come.',
    );
  });
  it('why it waits', () => {
    expect(pausedText({ reason: 'limit', until: at }, now)).toBe(
      'Your usage limit is reached. Sorting goes on after it resets (today 14:30).',
    );
    expect(pausedText({ reason: 'failed', until: at }, now)).toBe(
      "The last try didn't work. The next one is today 14:30.",
    );
    expect(pausedText({ reason: 'signedOut' }, now)).toContain("Claude isn't signed in");
    expect(pausedText({ reason: 'settings', detail: '/h/settings.json sets env' }, now)).toContain(
      '/h/settings.json sets env',
    );
  });
});

describe('keeping up', () => {
  it('refreshes quietly while chats are sorted, seldom while it waits, not once done', async () => {
    const { server, app, answer } = await view(on);
    const asked = () => server.calls('analytics.get').length;
    await waitFor(() => expect(app.analytics.loading).toBe(false));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // Scheduled under the fake clock from here on.
    await app.analytics.load();
    let n = asked();
    answer.current = { ...on, working: false, paused: { reason: 'limit' } };
    await vi.advanceTimersByTimeAsync(PENDING_REFRESH_MS);
    expect(asked()).toBe(n + 1);
    // Nothing dims for a refresh nobody asked for.
    expect(app.analytics.loading).toBe(false);
    await vi.advanceTimersByTimeAsync(PAUSED_REFRESH_MS - 1);
    expect(asked()).toBe(n + 1);
    answer.current = { ...on, working: false, sorted: 480 };
    await vi.advanceTimersByTimeAsync(1);
    expect(asked()).toBe(n + 2);
    n = asked();
    await vi.advanceTimersByTimeAsync(PAUSED_REFRESH_MS * 3);
    expect(asked()).toBe(n);
  });
});
