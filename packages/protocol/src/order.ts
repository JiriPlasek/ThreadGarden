import type { ChatStatus, ChatSummary } from './chat.js';

/** Display order of a status: needs you → working → idle/paused/failed → everything else (history). */
export const statusRank = (s: ChatStatus): number => {
  switch (s) {
    case 'needsYou':
      return 0;
    case 'working':
    case 'unknown':
      return 1;
    case 'idle':
    case 'paused':
    case 'failed':
      return 2;
    default:
      return 3;
  }
};

/**
 * The time a chat or project sorts by: its `sortAt` (the last user message or
 * handoff, which streamed output never moves), else, from a service that
 * predates it, its last activity.
 */
export const sidebarTime = (value: { lastActivity: number; sortAt?: number }): number =>
  value.sortAt ?? value.lastActivity;

/**
 * `sessions.list` with `order: 'stable'`: most recent `sidebarTime` first,
 * then by session id, whatever the status. Live and history chats share one
 * keyset, so every page follows it; the UI merges several machines' pages with it.
 */
export const STABLE_ORDER = 'stable';

export const compareChats = (
  a: Pick<ChatSummary, 'lastActivity' | 'sortAt' | 'sessionId'>,
  b: Pick<ChatSummary, 'lastActivity' | 'sortAt' | 'sessionId'>,
): number => sidebarTime(b) - sidebarTime(a) || a.sessionId.localeCompare(b.sessionId);

/**
 * The order `sessions.list` keeps for a caller that does not ask for
 * `STABLE_ORDER` (desktops that predate it, which merge pages with it): by
 * status (`statusRank`), then most recent activity, then session id. The live
 * and external chats all come on the first page.
 */
export const compareChatsByStatus = (
  a: Pick<ChatSummary, 'status' | 'lastActivity' | 'sessionId'>,
  b: Pick<ChatSummary, 'status' | 'lastActivity' | 'sessionId'>,
): number =>
  statusRank(a.status) - statusRank(b.status) ||
  b.lastActivity - a.lastActivity ||
  a.sessionId.localeCompare(b.sessionId);
