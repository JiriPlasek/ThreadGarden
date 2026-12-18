import { expect, it } from 'vitest';
import type { TimelineBlock } from '@threadgarden/protocol';
import { here, setup, summary } from '../layout/harness';

const T = Date.parse('2026-12-17T09:00:00Z');
const CODEX = 'codex-11111111-1111-4111-8111-111111111111';
const turn = (id: string): TimelineBlock => ({
  id,
  kind: 'turn',
  title: id,
  outcome: '',
  status: 'completed',
  startedAt: T,
  endedAt: T + 60_000,
  toolCount: 0,
  agentCount: 0,
});
const view = (sessionId: string, peerId: string) => ({
  summary: summary(sessionId, {
    live: true,
    status: 'idle',
    agentPair: { peerId, activeId: 'a', firstId: 'a' },
  }),
  header: {},
  items: [],
  seq: 0,
  hasMore: false,
  tasks: [],
});

it("reads a team chat's Timeline from both sessions and each block's details from its own", async () => {
  const { app, server } = await setup((s) => {
    s.handlers['chat.open'] = (params) => {
      const id = (params as { sessionId: string }).sessionId;
      return view(id, id === 'a' ? CODEX : 'a');
    };
    s.handlers['chat.timeline'] = (params) => {
      const id = (params as { sessionId: string }).sessionId;
      return { blocks: [turn(id === 'a' ? 'turn:claude' : 'turn:codex')] };
    };
    s.handlers['chat.timelineDetail'] = () => ({ items: [], hasMore: false });
    s.handlers['chat.timelineClose'] = () => ({});
  });
  await app.chats.open('a');
  app.tabs.openTab(here('a'));
  await expect.poll(() => app.chats.get('a')?.peer?.sessionId).toBe(CODEX);

  const timeline = await app.chats.timeline('a');
  expect(timeline.blocks.map((b) => [b.id, b.provider])).toEqual([
    ['turn:claude', 'claude'],
    ['peer:turn:codex', 'codex'],
  ]);

  await app.chats.timelineDetail('a', 'peer:turn:codex');
  await app.chats.timelineDetail('a', 'turn:claude');
  expect(server.calls('chat.timelineDetail').map((c) => c.params)).toEqual([
    { sessionId: CODEX, blockId: 'turn:codex', offset: 0 },
    { sessionId: 'a', blockId: 'turn:claude', offset: 0 },
  ]);

  app.chats.timelineClose('a');
  await expect
    .poll(() =>
      server.calls('chat.timelineClose').map((c) => (c.params as { sessionId: string }).sessionId),
    )
    .toEqual(['a', CODEX]);
});
