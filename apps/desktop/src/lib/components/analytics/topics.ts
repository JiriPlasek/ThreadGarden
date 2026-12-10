/** Analytics by topic: what the card says about the sorting. */
import type { AnalyticsTopics, TopicsPaused } from '@threadgarden/protocol';
import { formatHoldUntil } from '#lib/format/hold.js';
import { full } from './format';

export const sortedText = (t: AnalyticsTopics): string => {
  if (t.sorted < t.total) {
    const progress = `Sorted ${full(t.sorted)} of ${full(t.total)} chats`;
    if (t.working) return progress;
    return t.paused ? `${progress}.` : `${progress}. The rest are tried again later.`;
  }
  const done = t.total === 0 ? 'No chats to sort yet.' : `All ${full(t.total)} chats are sorted.`;
  return t.paused ? done : `${done} New ones are sorted as they come.`;
};

/** Why no chat is sorted now, and what changes that. */
export const pausedText = (p: TopicsPaused, now: number): string => {
  const at = p.until !== undefined && p.until > now ? formatHoldUntil(p.until, now) : null;
  switch (p.reason) {
    case 'noClaude':
      return "Claude Code can't run on this machine, so chats can't be sorted here.";
    case 'signedOut':
      return "Claude isn't signed in on this machine. Chats can be sorted once you sign in.";
    case 'settings':
      return `Chats can't be sorted with your Claude settings${p.detail ? ` (${p.detail})` : ''}: Threadgarden's own requests wouldn't follow them.`;
    case 'limit':
      return `Your usage limit is reached. Sorting goes on after it resets${at ? ` (${at})` : ''}.`;
    case 'failed':
      return `The last try didn't work. The next one is ${at ?? 'soon'}.`;
  }
};
