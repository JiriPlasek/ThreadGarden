import type { ChatSummary } from '@threadgarden/protocol';
import { screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { estimateText } from '../../src/lib/components/chat/format';
import { summary } from '../layout/harness';
import { renderChat } from './mcp-harness';

// A whole chat through the harness is slow on the Windows runner (docs/ci-flakes.md).
vi.setConfig({ testTimeout: 15_000 });

type Estimate = ChatSummary['estimatedCost'];

const open = async (estimatedCost: Estimate, header: Record<string, unknown> = {}) => {
  let current = estimatedCost;
  const chat = () =>
    summary('s1', {
      status: 'idle',
      live: true,
      ...(current ? { estimatedCost: current } : {}),
    });
  const env = await renderChat({
    configure: (server) => {
      server.handlers['chat.open'] = () => ({
        summary: chat(),
        header,
        items: [],
        hasMore: false,
        seq: 1,
      });
      server.handlers['sessions.summaries'] = () => ({ items: [chat()] });
    },
  });
  return { ...env, change: (next: Estimate) => (current = next) };
};

const SUBSCRIPTION = { auth: { kind: 'subscription', label: 'Max subscription' } };

describe('the estimated cost in the chat header', () => {
  it('shows on a subscription, says what it is, and follows the chat after a turn', async () => {
    const env = await open({ usd: 1.234 }, { ...SUBSCRIPTION, costUsd: 740.71 });
    const cost = await screen.findByText('≈ $1.23');
    expect(cost.getAttribute('title')).toBe(
      'Estimated at API list prices, subagents included. Not what your plan costs.',
    );
    expect(document.body.textContent).not.toContain('740');
    env.change({ usd: 5.5, unpricedModels: ['mystery-1', 'mystery-2'] });
    env.server.push('sessions.changed', { sessionIds: ['s1'] });
    const next = await screen.findByText('≈ $5.50');
    expect(next.getAttribute('title')).toContain('Not priced: mystery-1, mystery-2');
  });

  it('shows what both agents of a team cost together, and says so', async () => {
    await renderChat({
      configure: (server) => {
        server.handlers['chat.open'] = () => ({
          summary: summary('s1', {
            status: 'idle',
            live: true,
            estimatedCost: { usd: 1.234 },
            teamUsage: { totalTokens: 9, estimatedCost: { usd: 42.5 } },
          }),
          header: SUBSCRIPTION,
          items: [],
          hasMore: false,
          seq: 1,
        });
      },
    });
    const cost = await screen.findByText(estimateText(42.5));
    expect(cost.getAttribute('title')).toBe(
      'Claude and Codex together. Estimated at API list prices, subagents included. Not what your plan costs.',
    );
    expect(screen.queryByText(estimateText(1.234))).toBeNull();
  });

  it('shows in a chat nothing runs', async () => {
    await open({ usd: 1.234 });
    expect(await screen.findByText('≈ $1.23')).toBeTruthy();
  });

  it('leaves a chat on an API key to the figure Claude Code reports', async () => {
    await open({ usd: 1.234 }, { auth: { kind: 'apiKey', label: 'API key' }, costUsd: 0.42 });
    expect(await screen.findByText('$0.4200')).toBeTruthy();
    expect(document.body.textContent).not.toContain('≈');
  });

  it('shows nothing without an estimate (none yet, no priced model, an older service)', async () => {
    await open(undefined, SUBSCRIPTION);
    expect(await screen.findByText('Max subscription')).toBeTruthy();
    expect(document.body.textContent).not.toContain('$');
  });

  it('never reads as more exact than it is', () => {
    expect(estimateText(0.004)).toBe('< $0.01');
    expect(estimateText(0.4)).toBe('≈ $0.40');
    expect(estimateText(42.4)).toBe('≈ $42');
    expect(estimateText(1234)).toBe('≈ $1.2K');
  });
});
