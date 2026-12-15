import type { UsageWindow } from '@threadgarden/protocol';
import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import ChatUsage from '../../src/lib/components/analytics/ChatUsage.svelte';
import PlanLimits from '../../src/lib/components/analytics/PlanLimits.svelte';
import {
  chatSignals,
  limitForecast,
  typicalCost,
} from '../../src/lib/components/analytics/insights';
import type { MachineAnalyticsChat } from '../../src/lib/state/analytics.svelte';
import { LOCAL, M1, setup, setupTwoMachines } from '../layout/harness';

const HOUR = 3600000;
const reading = (now: number, overrides: Partial<UsageWindow> = {}): UsageWindow => ({
  key: 'five_hour',
  utilization: 50,
  resetsAt: now + 4 * HOUR,
  observedAt: now,
  source: 'usage',
  ...overrides,
});

const chat = (
  sessionId: string,
  costUsd: number | null,
  over: Partial<MachineAnalyticsChat> = {},
): MachineAnalyticsChat => ({
  sessionId,
  costUsd,
  machineId: LOCAL,
  machineName: 'This PC',
  projectId: 'alpha',
  projectName: 'Alpha',
  runtime: 'claude',
  title: 'Review ' + sessionId,
  tokens: 100,
  outputTokens: 10,
  messages: 10,
  userMessages: 2,
  assistantMessages: 8,
  toolCalls: 2,
  activeDays: 1,
  lastAt: null,
  ...over,
});
const chats = [
  chat('one', 2),
  chat('two', 1),
  chat('three', 9),
  chat('four', 0.02),
  chat('five', 2),
  chat('one', null, {
    machineId: M1,
    machineName: 'Runner',
    runtime: 'codex',
    title: 'Inspect the build',
    topTool: { name: 'Bash', calls: 20 },
    toolCalls: 25,
    tokens: 250,
  }),
];

describe('chat usage signals', () => {
  it('uses the priced median, with no baseline for small or truncated samples', () => {
    expect(typicalCost(chats, false)).toBe(2);
    expect(typicalCost([...chats, chat('six', 1)], false)).toBe(1.5);
    expect(typicalCost(chats.slice(0, 4), false)).toBeNull();
    expect(typicalCost(chats, true)).toBeNull();
    expect(chatSignals(chats[2]!, 2).highCost).toBe(true);
    expect(chatSignals(chats[2]!, null).highCost).toBe(false);
    expect(chatSignals(chat('tiny', 0.1), 0.01).highCost).toBe(false);
  });
  it('requires concentrated activity and ignores token-only rows', () => {
    const row = chats.at(-1)!;
    expect(chatSignals(row, 2)).toEqual({ repeated: true, highCost: false });
    for (const over of [
      { messages: 0 },
      { toolCalls: 26 },
      { userMessages: 4 },
      { topTool: { name: 'Read', calls: 19 } },
    ])
      expect(chatSignals({ ...row, ...over }, null).repeated).toBe(false);
  });
  it('filters, sorts, shows the reason for a flag and opens the correct machine', async () => {
    const { app, context } = await setup();
    render(ChatUsage, { props: { chats, truncated: false }, context });
    const card = within(screen.getByRole('region', { name: 'Usage by chat' }));
    expect(card.getAllByRole('row')[1]?.textContent).toContain('Review three');
    expect(card.getByText('High cost')).toBeTruthy();
    await userEvent.selectOptions(card.getByRole('combobox'), 'tokens');
    expect(card.getAllByRole('row')[1]?.textContent).toContain('Inspect the build');
    await userEvent.click(card.getByRole('button', { name: /Flagged only/ }));
    expect(card.getAllByRole('row')).toHaveLength(3);
    await userEvent.type(card.getByRole('searchbox'), 'Bash');
    expect(card.getAllByRole('row')).toHaveLength(2);
    expect(card.getByText(/Possible loop · 20 Bash calls/)).toBeTruthy();
    await userEvent.click(card.getByRole('button', { name: 'Inspect the build' }));
    expect(app.tabs.active).toBe(M1 + '/one');
  });
});

describe('account limit forecasts', () => {
  const now = 1700000000000;
  it('projects from the observed pace up to the reset for known windows', () => {
    expect(limitForecast(reading(now), now)).toBe(now + HOUR);
    expect(limitForecast(reading(now), now + 5 * 60000)).toBe(now + HOUR);
    expect(limitForecast(reading(now, { utilization: 12 }), now)).toBe('within');
    expect(limitForecast(reading(now, { key: 'seven_day', resetsAt: now + 144 * HOUR }), now)).toBe(
      now + 24 * HOUR,
    );
  });
  it('withholds estimates for early, lapsed, missing, refused or stale readings', () => {
    expect(limitForecast(reading(now), now + HOUR)).toBeUndefined();
    for (const over of [
      { key: 'current' },
      { utilization: 0 },
      { utilization: 100 },
      { resetsAt: now },
      { resetsAt: now + 5 * HOUR - 60000 },
      { status: 'rejected' as const },
    ])
      expect(limitForecast(reading(now, over), now)).toBeUndefined();
  });
  it('deduplicates accounts across machines and scopes readings to successful contributors', async () => {
    const at = Date.now();
    const account = { kind: 'login', email: 'shared@example.test' };
    const { context } = await setupTwoMachines({
      configure: (s) => {
        s.handlers['usage.get'] = () => ({
          account,
          windows: [reading(at - 1000, { utilization: 10 })],
          refused: [],
        });
      },
      configureRemote: (s) => {
        s.handlers['usage.get'] = () => ({
          account,
          windows: [reading(at)],
          refused: [],
          providers: {
            codex: {
              account,
              windows: [
                reading(at, { utilization: 100, status: 'rejected' }),
                reading(at, { key: 'seven_day', utilization: 30, status: 'rejected' }),
              ],
              refused: [],
            },
          },
        });
      },
    });
    const view = render(PlanLimits, { context, props: { machineIds: [LOCAL, M1] } });
    await screen.findByText('50% left');
    expect(screen.getAllByText('Claude')).toHaveLength(1);
    expect(screen.getAllByText('Codex')).toHaveLength(1);
    expect(screen.getAllByText('Limit reached')).toHaveLength(1);
    expect(screen.getByText('Usage blocked')).toBeTruthy();
    expect(screen.getAllByText(/May run out/).length).toBeGreaterThan(0);
    await view.rerender({ machineIds: [LOCAL] });
    await waitFor(() => expect(screen.getByText('90% left')).toBeTruthy());
    expect(screen.queryByText('Codex')).toBeNull();
    expect(screen.getByText(/On pace to last/)).toBeTruthy();
  });
});
