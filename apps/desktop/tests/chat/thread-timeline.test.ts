import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import type { ChatThread, TimelineBlock } from '@threadgarden/protocol';
import TimelineView from '../../src/lib/components/chat/TimelineView.svelte';
import { layoutTimeline } from '../../src/lib/components/chat/timeline-layout';
import type { Api } from '../../src/lib/state/api';
import { ThreadTimelines } from '../../src/lib/state/thread-timelines.svelte';

const turn: TimelineBlock = {
  id: 'turn:t',
  kind: 'turn',
  startedAt: 60_000,
  endedAt: 120_000,
  title: 'Check the parser',
  outcome: 'Done',
  status: 'completed',
  toolCount: 2,
  agentCount: 1,
};
const child: ChatThread = {
  sessionId: 'parser',
  coordinatorId: 'parent',
  title: 'Parser',
  state: 'done',
  agent: 'codex',
  base: '',
  branch: 'threads/parser',
  position: 0,
  worktree: 'present',
  hasChat: true,
};

it('places all turns of a thread in its own lane, keeping the main column, waits and agent lanes', () => {
  const thread = { title: 'Parser', sessionId: 'parser', blockId: turn.id };
  const entry = { ...turn, id: 'first', thread, provider: 'codex' as const };
  const l = layoutTimeline(
    [
      turn,
      { ...turn, id: 'last', startedAt: 300_000, endedAt: 360_000 },
      entry,
      { ...entry, id: 'second', startedAt: 150_000, endedAt: 180_000 },
      { ...entry, id: 'docs', thread: { ...thread, sessionId: 'writer' } },
      { ...turn, id: 'a', kind: 'agent' },
    ],
    0,
  );
  expect(l.columns).toEqual([undefined]);
  expect(l.lanes).toBe(3);
  const lane = (id: string) => l.placed.find((p) => p.block.id === id)!.lane;
  expect(['turn:t', 'first', 'second', 'docs', 'a'].map(lane)).toEqual([-1, 0, 0, 1, 2]);
  expect(l.waits.map((w) => w.duration)).toEqual([180_000]);
});

it('inspects each turn in its source chat, including paging, and opens a thread from either place', async () => {
  const request = vi.fn(async (method: string, params: { offset?: number }) =>
    method === 'chat.timeline'
      ? { blocks: [turn, { ...turn, kind: 'agent', id: 'old-service' }] }
      : {
          items: [{ id: 'answer', kind: 'assistantText', markdown: 'Report', streaming: false }],
          hasMore: !params.offset,
        },
  );
  const open = vi.fn();
  const detail = vi.fn(async () => ({ items: [], hasMore: false }));
  const threads = [
    child,
    { ...child, sessionId: 'review', title: 'Review', agent: 'claude' as const },
  ];
  const view = render(TimelineView, {
    sessionId: 'parent',
    threads,
    threadApi: { request } as unknown as Api,
    onOpenThread: open,
    load: async () => ({ blocks: [turn] }),
    detail,
  });
  const button = await screen.findByRole('button', { name: /Thread Parser \(Codex\): Check/ });
  await screen.findByRole('button', { name: /Thread Review \(Claude\): Check/ });
  expect(screen.queryByText('Agent lane 1')).toBeNull();
  expect(document.querySelectorAll('[data-block-id]')).toHaveLength(3);
  await fireEvent.click(button);
  await fireEvent.click(await screen.findByRole('button', { name: 'Load more messages' }));
  expect(detail).not.toHaveBeenCalled();
  expect(request.mock.calls.slice(-2)).toEqual(
    [0, 1].map((offset) => [
      'chat.timelineDetail',
      { sessionId: 'parser', blockId: turn.id, offset },
    ]),
  );
  await fireEvent.click(screen.getByRole('button', { name: 'Open thread' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Close timeline details' }));
  await fireEvent.click(screen.getByRole('button', { name: /Open thread · Review/ }));
  expect(open.mock.calls).toEqual([['parser'], ['review']]);
  await fireEvent.click(screen.getByRole('button', { name: /Turn: Check/ }));
  expect(detail).toHaveBeenCalledWith(turn.id, 0);
  await view.rerender({ threads: [] });
  expect(document.querySelectorAll('[data-thread-turn]')).toHaveLength(0);
});

it('reads only existing chats, caches settled threads and refreshes running ones until they finish', async () => {
  const request = vi.fn(async () => ({ blocks: [turn] }));
  const list = new ThreadTimelines({ request } as unknown as Api, 'parent');
  const working = { ...child, sessionId: 'docs', state: 'working' as const };
  list.update([
    child,
    working,
    { ...child, sessionId: 'queued', state: 'queued', hasChat: false },
    { ...child, sessionId: 'elsewhere', coordinatorId: 'another' },
    { ...child, sessionId: 'archived', archived: true },
  ]);
  await waitFor(() => expect(list.blocks).toHaveLength(2));
  const first = list.blocks;
  list.update([child, working]);
  expect(list.blocks).toBe(first);
  list.update([{ ...child, title: 'Edited' }, working]);
  expect(list.blocks[0]?.thread?.title).toBe('Edited');
  list.refresh();
  await waitFor(() => expect(list.loading).toBe(false));
  expect(list.blocks[1]).not.toBe(first[1]);
  expect(list.live).toBe(true);
  list.update([child, { ...working, state: 'ready' }]);
  await waitFor(() => expect(list.loading).toBe(false));
  list.refresh();
  expect(list.live).toBe(false);
  expect(request.mock.calls).toEqual(
    ['parser', 'docs', 'docs', 'docs'].map((sessionId) => [
      'chat.timeline',
      { sessionId, turnsOnly: true },
    ]),
  );
});

it('limits simultaneous reads, ignores late results and drops queued requests on close', async () => {
  const release: (() => void)[] = [];
  const request = vi.fn(
    () => new Promise((resolve) => release.push(() => resolve({ blocks: [turn] }))),
  );
  const list = new ThreadTimelines({ request } as unknown as Api, 'parent');
  list.update(Array.from({ length: 10 }, (_, i) => ({ ...child, sessionId: String(i) })));
  expect(request).toHaveBeenCalledTimes(2);
  release[1]!();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  list.close();
  release[0]!();
  release[2]!();
  await Promise.resolve();
  expect(request).toHaveBeenCalledTimes(3);
  expect(list.blocks).toHaveLength(1);
});

it('keeps the main Timeline when a thread fails to load and lets the user retry it', async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValue({ blocks: [turn] });
  render(TimelineView, {
    sessionId: 'parent',
    threads: [child],
    threadApi: { request } as unknown as Api,
    load: async () => ({ blocks: [turn] }),
    detail: vi.fn(),
  });
  await screen.findByRole('button', { name: /Turn: Check/ });
  await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  await screen.findByRole('button', { name: /Thread Parser/ });
  expect(screen.queryByRole('alert')).toBeNull();
});
