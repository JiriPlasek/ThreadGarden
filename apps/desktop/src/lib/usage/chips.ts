/**
 * The usage chips' rules (usage-per-account design §4), shared by the bottom
 * strip's chips (`UsageMeter`) and the phone menu's Usage row: which accounts
 * get a chip, each figure's text and tone, and the hover and accessible text.
 * A chip is a login account with any figure a chip shows; a plan without a
 * 5-hour limit (Ultra) leads with its weekly figure.
 */
import type { ChatSummary, ScheduledSend, UsageWindow } from '@threadgarden/protocol';
import { clockTime, percentText, resetText } from '../format/usage';
import { isCodexChat } from '../runtime';
import { hasReset, isListed, refusalHolds, windowLabel, windowStatus } from '../state/usage.svelte';
import { chipWindows, type UsageEntry } from './accounts';

export type UsageChip = {
  key: string;
  codex: boolean;
  /** The figures it shows, the first one leading. */
  windows: UsageWindow[];
  /** Every machine of the account is off: when its newest reading was seen (HH:MM). */
  asOf: string | undefined;
  /** The hover: provider and email, machines, one line per window, as of. */
  title: string;
  /** The accessible name: "Usage: " and the hover's lines. */
  label: string;
};

const SHORT: Record<string, string> = {
  five_hour: '5h',
  current: '5h',
  seven_day: 'Week',
  seven_day_opus: 'Opus',
  seven_day_sonnet: 'Sonnet',
};
/** A window's name where room is short: "5h", "Week", a model's own ("Opus"). */
export const shortLabel = (w: UsageWindow): string =>
  SHORT[w.key] ?? (w.key.startsWith('model:') ? (w.label ?? w.key.slice(6)) : w.key);

const isFiveHour = (w: UsageWindow): boolean => w.key === 'five_hour' || w.key === 'current';

/** One figure of a chip: "5h 42%", or just the label once its window has reset. */
export const chipFigure = (w: UsageWindow, now: number): string => {
  const label = shortLabel(w);
  if (windowStatus(w, now) === 'rejected' && isFiveHour(w)) return `${label} Limit reached`;
  if (hasReset(w, now) || w.utilization === undefined) return label;
  return `${label} ${percentText(w.utilization)}`;
};

/**
 * A figure in full words, for an accessible name: "5-hour limit 42%",
 * "5-hour limit reached", or "5-hour limit has reset".
 */
export const chipSpoken = (w: UsageWindow, now: number): string => {
  const label = windowLabel(w);
  if (windowStatus(w, now) === 'rejected' && isFiveHour(w)) return `${label} reached`;
  if (hasReset(w, now)) return `${label} has reset`;
  if (w.utilization === undefined) return label;
  return `${label} ${percentText(w.utilization)}`;
};

/** A figure's colour: red while the limit refuses, amber at a warning. */
export const chipTone = (w: UsageWindow, now: number): string => {
  const status = windowStatus(w, now);
  return status === 'rejected'
    ? 'text-danger-700 dark:text-danger-400'
    : status === 'allowed_warning'
      ? 'text-needs-you-700 dark:text-needs-you-400'
      : '';
};

/** One hover line: "5-hour limit: 42%, resets in 2 h, at 14:00". */
const line = (w: UsageWindow, now: number): string => {
  const label = windowLabel(w);
  if (hasReset(w, now)) return `${label}: has reset`;
  const detail: string[] = [];
  if (w.utilization !== undefined) detail.push(percentText(w.utilization));
  if (w.resetsAt !== undefined) detail.push(resetText(w.resetsAt, now));
  return detail.length > 0 ? `${label}: ${detail.join(', ')}` : label;
};

/** The chips of `entries`, in their order. */
export const usageChips = (entries: readonly UsageEntry[], now: number): UsageChip[] => {
  const out: UsageChip[] = [];
  for (const e of entries) {
    if (e.account && e.account.kind !== 'login') continue;
    const windows = chipWindows(e);
    if (windows.length === 0) continue;
    const asOf = e.asOf === undefined ? undefined : clockTime(e.asOf);
    const names = e.machines.map((m) => m.name).join(', ');
    const codex = e.account?.runtime === 'codex';
    const lines = [
      `${codex ? 'Codex' : 'Claude'} · ${e.account?.email ?? 'Account not known yet'}`,
      `Machines: ${names}`,
      ...e.windows.filter(isListed).map((w) => line(w, now)),
      ...(asOf ? [`As of ${asOf}`] : []),
    ];
    out.push({
      key: e.key,
      codex,
      windows,
      asOf,
      title: lines.join('\n'),
      label: `Usage: ${lines.join('; ')}`,
    });
  }
  return out;
};

/** A figure that stops new work: refused, or its window used up and not reset yet. */
export const usedUp = (w: UsageWindow, now: number): boolean =>
  windowStatus(w, now) === 'rejected' || (!hasReset(w, now) && (w.utilization ?? 0) >= 100);

/** A limit of one model only (weekly Opus, a Codex model's own): the others stay free. */
const oneModel = (key: string): boolean =>
  key === 'seven_day_opus' ||
  key === 'seven_day_sonnet' ||
  key.startsWith('model:') ||
  key.startsWith('codex:');

/**
 * The account can't take new work: one of its limits is used up (not paid
 * extra usage, not one model's own), or a chat of it was refused and that
 * still holds (`refusalHolds`, the chat's limit notice), unless one model's
 * used-up limit explains that refusal.
 */
const limited = (e: UsageEntry, now: number): boolean => {
  const windows = e.windows.filter((w) => isListed(w) && w.key !== 'extra_usage');
  if (windows.some((w) => !oneModel(w.key) && usedUp(w, now))) return true;
  if (windows.some((w) => oneModel(w.key) && usedUp(w, now))) return false;
  return e.machines.some((m) => m.state.refused.some((r) => refusalHolds(r, m.state.windows, now)));
};

/** What the nudge needs of an agent in the bottom strip. */
type StripAgent = Pick<ChatSummary, 'sessionId' | 'status' | 'backgroundAgents' | 'loop'> & {
  machineId: string;
};

/**
 * A message that goes out when a usage limit resets, still to go: the chat
 * continuing by itself after a limit (`auto`), or one the user sent "when the
 * limit resets".
 */
export const waitsForReset = (s: ScheduledSend): boolean =>
  s.state === 'pending' && (s.auto === true || s.afterLimitReset);

/** A chat whose message waits for a usage limit's reset (`waitsForReset`). */
type WaitingChat = { machineId: string; sessionId: string };

/**
 * "Nudge me to use unused agents": the chips (entry keys) whose account could
 * take work now. A machine of it answers, it isn't `limited`, and no chat of
 * it on those machines (Codex chats for a Codex account, the others for
 * Claude) is working, has background agents running, waits on its `/loop`, or
 * has a message waiting for the limit's reset (`waiting`; it goes out shortly
 * after the reset, or once other chats are done). A background shell or a `!`
 * command (a dev server) is no work for the account.
 */
export const idleChipKeys = (
  entries: readonly UsageEntry[],
  agents: readonly StripAgent[],
  now: number,
  waiting: readonly WaitingChat[] = [],
): Set<string> => {
  const idle = new Set<string>();
  for (const e of entries) {
    if (e.account && e.account.kind !== 'login') continue;
    if (chipWindows(e).length === 0 || limited(e, now)) continue;
    if (!e.machines.some((m) => m.connected)) continue;
    const codex = e.account?.runtime === 'codex';
    const on = new Set(e.machines.map((m) => m.machineId));
    const mine = (c: WaitingChat): boolean =>
      on.has(c.machineId) && isCodexChat(c.sessionId) === codex;
    const working =
      agents.some(
        (a) =>
          mine(a) && (a.status === 'working' || (a.backgroundAgents ?? 0) > 0 || a.loop === true),
      ) || waiting.some(mine);
    if (!working) idle.add(e.key);
  }
  return idle;
};
