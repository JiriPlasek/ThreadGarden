/**
 * The usage chips' rules (usage-per-account design §4), shared by the bottom
 * strip's chips (`UsageMeter`) and the phone menu's Usage row: which accounts
 * get a chip, each figure's text and tone, and the hover and accessible text.
 * A chip is a login account with any figure a chip shows; a plan without a
 * 5-hour limit (Ultra) leads with its weekly figure.
 */
import type { UsageWindow } from '@threadgarden/protocol';
import { clockTime, percentText, resetText } from '../format/usage';
import { windowLabel, windowStatus } from '../state/usage.svelte';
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

const hasReset = (w: UsageWindow, now: number): boolean =>
  w.resetsAt !== undefined && w.resetsAt <= now;

const SHORT: Record<string, string> = {
  five_hour: '5h',
  current: '5h',
  seven_day: 'Week',
  seven_day_opus: 'Opus',
  seven_day_sonnet: 'Sonnet',
};
const shortLabel = (w: UsageWindow): string =>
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
  if (hasReset(w, now)) return `${label} ${resetText(w.resetsAt!, now)}`;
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
  if (hasReset(w, now)) return `${label}: ${resetText(w.resetsAt!, now)}`;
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
      ...e.windows.map((w) => line(w, now)),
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
