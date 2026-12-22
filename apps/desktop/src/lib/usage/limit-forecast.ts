/**
 * The next thing that happens to a limit of any signed-in account (the bottom
 * bar's Limit forecast): a used-up one resets, or one runs out before it
 * resets, whichever comes first; with neither ahead, where the one heading
 * highest ends. Pure; the clock is passed in.
 */
import type { UsageWindow } from '@threadgarden/protocol';
import type { UsageTone } from '../format/machine-usage';
import { atTimeText, clockTime, dayTimeText, percentText } from '../format/usage';
import { hasReset, windowLabel, windowSpan } from '../state/usage.svelte';
import { chipWindows, type UsageEntry } from './accounts';
import { shortLabel, usedUp } from './chips';
import { project, projectionText, weeklyForecast, type Projection } from './pace';

/** In the 5-hour window's first minutes a little use would extrapolate to an alarm. */
const SESSION_UNKNOWN_MS = 30 * 60_000;

export type LimitForecast = {
  /** The account (`UsageEntry.key`). */
  key: string;
  codex: boolean;
  window: UsageWindow;
  says: { kind: 'resets' | 'runsOut'; at: number } | { kind: 'ends'; utilization: number };
};

/**
 * Where the 5-hour window's average use takes it by its reset, as the week
 * pace does for the weekly one (`weeklyForecast`): not known in its first 30
 * minutes, and none for other windows, once it is used up or has reset.
 */
export const sessionPace = (w: UsageWindow, now: number): Projection | undefined => {
  const span = windowSpan(w.key);
  if (w.key !== 'five_hour' || span === undefined) return undefined;
  if (w.resetsAt === undefined || w.utilization === undefined) return undefined;
  if (hasReset(w, now) || usedUp(w, now)) return undefined;
  const elapsed = now - (w.resetsAt - span);
  return elapsed < SESSION_UNKNOWN_MS
    ? { kind: 'unknown' }
    : project(w.utilization, w.utilization / elapsed, now, w.resetsAt);
};

const isCodex = (e: UsageEntry): boolean => e.account?.runtime === 'codex';

/**
 * The account's limits with a known length, as its chip shows them: the
 * 5-hour one and the weekly ones, per model too.
 *
 * Codex's service marks every window as refusing once one of them does. With
 * one of them full, that is the one: the others aren't used up.
 */
const limitsOf = (e: UsageEntry, now: number): UsageWindow[] => {
  const full = (w: UsageWindow): boolean => !hasReset(w, now) && (w.utilization ?? 0) >= 100;
  const oneIsFull = isCodex(e) && e.windows.some(full);
  return chipWindows(e)
    .filter((w) => windowSpan(w.key) !== undefined)
    .map((w) => (oneIsFull && !full(w) ? { ...w, status: undefined } : w));
};

/**
 * The accounts whose limits are looked at: signed in (an API key has none),
 * with a machine that is on (else their figures are old) and a limit it told
 * of. With several of them the item shows whose limit it means.
 */
export const forecastAccounts = (entries: readonly UsageEntry[]): UsageEntry[] =>
  entries.filter(
    (e) =>
      (!e.account || e.account.kind === 'login') &&
      e.machines.some((m) => m.connected) &&
      chipWindows(e).some((w) => windowSpan(w.key) !== undefined),
  );

/** What happens to one limit next; null: not known, or nothing (no use). */
const saysOf = (w: UsageWindow, now: number): LimitForecast['says'] | null => {
  if (usedUp(w, now)) return w.resetsAt === undefined ? null : { kind: 'resets', at: w.resetsAt };
  const p = sessionPace(w, now) ?? weeklyForecast(w, now)?.week;
  if (p?.kind === 'limit') return { kind: 'runsOut', at: p.at };
  return p?.kind === 'ends' ? p : null;
};

/** What the item says; null: no forecast is known. */
export const limitForecast = (
  entries: readonly UsageEntry[],
  now: number,
): LimitForecast | null => {
  let first: { at: number; f: LimitForecast } | null = null;
  let highest: { utilization: number; f: LimitForecast } | null = null;
  for (const e of forecastAccounts(entries)) {
    for (const window of limitsOf(e, now)) {
      const says = saysOf(window, now);
      if (!says) continue;
      const f: LimitForecast = { key: e.key, codex: isCodex(e), window, says };
      if (says.kind !== 'ends') {
        if (!first || says.at < first.at) first = { at: says.at, f };
      } else if (!highest || says.utilization > highest.utilization) {
        highest = { utilization: says.utilization, f };
      }
    }
  }
  return (first ?? highest)?.f ?? null;
};

/** "15:00" today, else with the day: "Sat 14:00". */
const shortTime = (at: number, now: number): string =>
  new Date(at).toDateString() === new Date(now).toDateString() ? clockTime(at) : dayTimeText(at);

/** "5h resets" + "15:00", "Week runs out" + "Sat 14:00", "Week ends" + "≈ 71%"; the figure may stand alone. */
export const forecastWords = (
  { window, says }: LimitForecast,
  now: number = Date.now(),
): { words: string; figure: string; tone: UsageTone } => {
  const name = shortLabel(window);
  switch (says.kind) {
    case 'resets':
      return { words: `${name} resets`, figure: shortTime(says.at, now), tone: 'red' };
    case 'runsOut':
      return { words: `${name} runs out`, figure: shortTime(says.at, now), tone: 'amber' };
    case 'ends':
      return {
        words: `${name} ends`,
        figure: `≈ ${percentText(says.utilization)}`,
        tone: 'neutral',
      };
  }
};

/** A prediction after its label, worded as the item does. */
const paceText = (label: string, p: Projection, now: number): string =>
  p.kind === 'limit'
    ? `${label}: runs out ${atTimeText(p.at, now)}`
    : projectionText(label, p, now);

/** "Weekly limit: ends ≈ 71% (last 3 h: runs out Sat 14:00)". */
const line = (w: UsageWindow, now: number): string => {
  const label = windowLabel(w);
  if (hasReset(w, now)) return `${label}: has reset`;
  if (usedUp(w, now)) {
    const resets = w.resetsAt === undefined ? '' : `, resets ${atTimeText(w.resetsAt, now)}`;
    return `${label}: used up${resets}`;
  }
  const weekly = weeklyForecast(w, now);
  const text = paceText(label, sessionPace(w, now) ?? weekly?.week ?? { kind: 'unknown' }, now);
  const recent = weekly?.recent;
  return recent && recent.kind !== 'unknown'
    ? `${text} (${paceText('last 3 h', recent, now)})`
    : text;
};

/** The hover: a line for each limit, naming the provider when there are several accounts. */
export const forecastLines = (entries: readonly UsageEntry[], now: number): string[] => {
  const accounts = forecastAccounts(entries);
  return accounts.flatMap((e) => {
    const whose = accounts.length > 1 ? `${isCodex(e) ? 'Codex' : 'Claude'} · ` : '';
    return limitsOf(e, now).map((w) => `${whose}${line(w, now)}`);
  });
};
