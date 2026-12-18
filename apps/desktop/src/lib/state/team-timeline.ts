import type { TimelineBlock } from '@threadgarden/protocol';
import { runtimeOfChat, type Runtime } from '../runtime';

/** A Timeline block, and in a team chat the agent whose session it comes from. */
export type TeamTimelineBlock = TimelineBlock & { provider?: Runtime };

/** What a session's `chat.timeline` answered. */
type SessionTimeline = { sessionId: string; blocks: readonly TimelineBlock[]; pending?: true };

/**
 * The peer's blocks carry this prefix: both sessions can hold a block of the same id
 * (`turn:<item id>`), and a detail read goes to the session the block came from.
 */
export const PEER_BLOCK = 'peer:';

/** The peer session's own id for a block shown in a team chat's Timeline, or undefined. */
export const peerBlockId = (blockId: string): string | undefined =>
  blockId.startsWith(PEER_BLOCK) ? blockId.slice(PEER_BLOCK.length) : undefined;

/**
 * A paired chat's Timeline: both agents' sessions, as the Chat view merges their
 * conversations (`agentTurns`). Each block is tagged with its provider.
 */
export const teamTimeline = (
  active: SessionTimeline,
  peer: SessionTimeline,
): { blocks: TeamTimelineBlock[]; pending?: true } => {
  const tag = (s: SessionTimeline, prefix: string): TeamTimelineBlock[] =>
    s.blocks.map((b) => ({ ...b, id: prefix + b.id, provider: runtimeOfChat(s.sessionId) }));
  return {
    blocks: [...tag(active, ''), ...tag(peer, PEER_BLOCK)],
    ...(active.pending || peer.pending ? { pending: true as const } : {}),
  };
};
