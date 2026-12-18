import { render, screen, waitFor, within } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import ChatList from '../../src/lib/components/layout/ChatList.svelte';
import { setup, summary } from './harness';

it('shows compact volume before the unchanged relative time and hides missing totals', async () => {
  const { context } = await setup((server) => {
    server.handlers['sessions.list'] = () => ({
      items: [
        summary('small', { totalTokens: 4700, runningTasks: 2 }),
        summary('large', { totalTokens: 1_200_000 }),
        summary('middle', { totalTokens: 565_000 }),
        summary('unknown'),
        summary('zero', { totalTokens: 0 }),
      ],
    });
  });
  render(ChatList, { context });
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(5));
  const rows = screen.getAllByRole('option');
  const runningRow = rows.find((r) => r.dataset.sessionId === 'small')!;
  const running = runningRow.querySelector('[title="2 agents or processes running"]')!;
  expect(running.textContent?.trim()).toBe('2 running');
  expect(
    running.compareDocumentPosition(runningRow.querySelector('[data-chat-volume]')!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);
  for (const [id, volume] of [
    ['small', '4.7K'],
    ['large', '1.2M'],
    ['middle', '565K'],
  ]) {
    const row = rows.find((r) => r.dataset.sessionId === id)!;
    const count = row.querySelector('[data-chat-volume]')!;
    expect(count.textContent?.trim()).toBe(volume);
    expect(count.parentElement?.textContent?.replace(/\s+/g, ' ').trim()).toBe(`${volume} · 1m`);
    expect(row.querySelector('time')?.getAttribute('title')).toBeTruthy();
  }
  // Every digit and what it counts in the tooltip; a short name for screen readers.
  const large = rows.find((r) => r.dataset.sessionId === 'large')!;
  expect(large.querySelector('[data-chat-volume]')?.getAttribute('title')).toBe(
    '1,200,000 tokens processed, including cache reads and subagents. Updated after each turn.',
  );
  expect(within(large).getByRole('img', { name: '1.2M tokens' }).textContent).toBe('1.2M');
  for (const id of ['unknown', 'zero']) {
    const row = rows.find((r) => r.dataset.sessionId === id)!;
    expect(row.querySelector('[data-chat-volume]')).toBeNull();
    expect(row.querySelector('time')?.textContent).toBe('1m');
  }
});

it("shows a team's tokens for both agents together", async () => {
  const { context } = await setup((server) => {
    server.handlers['sessions.list'] = () => ({
      items: [summary('team', { totalTokens: 4_000_000, teamUsage: { totalTokens: 20_600_000 } })],
    });
  });
  render(ChatList, { context });
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
  const count = screen.getByRole('option').querySelector('[data-chat-volume]')!;
  expect(count.textContent?.trim()).toBe('20.6M');
});
