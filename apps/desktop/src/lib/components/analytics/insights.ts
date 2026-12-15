import type { AnalyticsChat, UsageWindow } from '@threadgarden/protocol';
import { windowSpan } from '#lib/state/usage.svelte.js';

/** Only use a known reset and duration. Elapsed time stops at the observation,
 * so leaving the window open never changes the rate behind the estimate. */
export const limitForecast = (w: UsageWindow, now: number): number | 'within' | undefined => {
  const duration = windowSpan(w.key);
  const used = w.utilization;
  if (
    !duration ||
    !w.resetsAt ||
    w.resetsAt <= now ||
    used === undefined ||
    used <= 0 ||
    used >= 100 ||
    w.status === 'rejected'
  )
    return;
  const elapsed = duration - (w.resetsAt - w.observedAt);
  const hour = 3_600_000;
  // Suppress noisy window starts, clock skew and stale estimates.
  if (
    elapsed < Math.min(duration / 20, hour) ||
    now < w.observedAt ||
    now - w.observedAt > Math.min(duration / 20, 2 * hour)
  )
    return;
  const at = w.observedAt + (elapsed * (100 - used)) / used;
  if (at <= now) return;
  return at < w.resetsAt ? Math.round(at) : 'within';
};

/** Compare a chat with the priced chats in the selected range. A capped
 * list overrepresents costly chats, so it cannot supply a fair baseline. */
export const typicalCost = (chats: readonly AnalyticsChat[], partial: boolean): number | null => {
  if (partial) return null;
  const prices = chats.flatMap((c) => (c.costUsd !== null && c.costUsd > 0 ? [c.costUsd] : []));
  if (prices.length < 5) return null;
  prices.sort((a, b) => a - b);
  return (
    (prices[Math.floor((prices.length - 1) / 2)]! + prices[Math.floor(prices.length / 2)]!) / 2
  );
};

export const chatSignals = (c: AnalyticsChat, median: number | null) => {
  const highCost = median !== null && c.costUsd !== null && c.costUsd >= Math.max(1, 4 * median);
  const calls = c.topTool?.calls ?? 0;
  // Aggregate counts have no arguments or sequence. This is a reason to
  // inspect a conversation, never evidence to stop a turn automatically.
  const repeated =
    c.messages > 0 &&
    calls >= 20 &&
    calls >= c.toolCalls * 0.8 &&
    calls >= 10 * Math.max(c.userMessages, 1);
  return { highCost, repeated };
};
