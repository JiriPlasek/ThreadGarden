import { describe, expect, it } from 'vitest';
import type { TimelineBlock } from '@threadgarden/protocol';
import { PEER_BLOCK, peerBlockId, teamTimeline } from '../../src/lib/state/team-timeline';

const T = Date.parse('2026-12-17T09:00:00Z');
const turn = (id: string, startedAt: number): TimelineBlock => ({
  id,
  kind: 'turn',
  title: id,
  outcome: '',
  status: 'completed',
  startedAt,
  endedAt: startedAt + 60_000,
  toolCount: 0,
  agentCount: 0,
});

describe('team timeline', () => {
  it('shows both agents, each block tagged with its provider and peer ids kept apart', () => {
    const merged = teamTimeline(
      { sessionId: 'claude-1', blocks: [turn('turn:u1', T)] },
      // Both sessions can hold a block of the same id: the peer's gets a prefix.
      { sessionId: 'codex-1', blocks: [turn('turn:u1', T + 120_000)] },
    );
    expect(merged.blocks.map((b) => [b.id, b.provider])).toEqual([
      ['turn:u1', 'claude'],
      [`${PEER_BLOCK}turn:u1`, 'codex'],
    ]);
    expect(merged.pending).toBeUndefined();
  });

  it('tags the providers by session, whichever agent is active', () => {
    const merged = teamTimeline(
      { sessionId: 'codex-1', blocks: [turn('turn:a', T)] },
      { sessionId: 'claude-1', blocks: [turn('turn:b', T)] },
    );
    expect(merged.blocks.map((b) => b.provider)).toEqual(['codex', 'claude']);
  });

  it('is pending while either agent still reads its subagents', () => {
    const a = { sessionId: 'claude-1', blocks: [] };
    const b = { sessionId: 'codex-1', blocks: [] };
    expect(teamTimeline(a, { ...b, pending: true }).pending).toBe(true);
    expect(teamTimeline({ ...a, pending: true }, b).pending).toBe(true);
  });

  it('routes a peer block back to its own id, and leaves the active one alone', () => {
    expect(peerBlockId(`${PEER_BLOCK}agent:x`)).toBe('agent:x');
    expect(peerBlockId('agent:x')).toBeUndefined();
  });
});
