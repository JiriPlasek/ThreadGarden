/**
 * The account's plan usage (v1.3 B, spec §3). Sources, never scraped:
 * - `rate_limit_event`s streamed by every live session (`windowsFromEvent`);
 * - the SDK's experimental usage reading of a running session
 *   (`readingFromUsage`): on demand, after every turn and every few minutes
 *   while a chat runs (`autoRefresh`), at most once a minute, never by
 *   starting a process.
 *
 * Both are parsed leniently: unknown fields are ignored, missing ones
 * tolerated, and a reading that does not look like one is dropped. The latest
 * value per window is kept account-wide (every chat is the same account) and
 * persisted in `threadgarden.db` (`usage_limits`). The tracker also remembers which
 * chats a limit refused, until one of their later turns goes through, and for
 * each of them when the limit that refused it resets (`resumeAt`).
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  USAGE_HISTORY_HEARTBEAT_MS,
  USAGE_RESET_DROP,
  UsageAccountSchema,
  UsageWindowSchema,
  type RefusedChat,
  type UsageAccount,
  type UsageSample,
  type UsageState,
  type UsageWindow,
} from '@threadgarden/protocol';
import type { Timers } from '../chat/live-session.js';
import type { AccountInfo } from '../sdk/adapter.js';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const mainAssistant = (m: unknown): m is Rec =>
  isRec(m) &&
  m.type === 'assistant' &&
  !m.parent_tool_use_id &&
  !m.parent_agent_id &&
  m.isSidechain !== true;
const successfulReply = (m: unknown): boolean => {
  if (
    isRec(m) &&
    m.type === 'stream_event' &&
    !m.parent_tool_use_id &&
    !m.parent_agent_id &&
    m.isSidechain !== true &&
    isRec(m.event) &&
    m.event.type === 'message_start' &&
    isRec(m.event.message)
  ) {
    const model = m.event.message.model;
    return typeof model === 'string' && model !== '' && !model.startsWith('<');
  }
  if (!mainAssistant(m) || m.error || m.isSynthetic === true || !isRec(m.message)) return false;
  const message = m.message;
  if (typeof message.model === 'string' && message.model.startsWith('<')) return false;
  return (
    Array.isArray(message.content) &&
    message.content.some(
      (block: unknown) =>
        isRec(block) &&
        ((block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') ||
          (block.type === 'thinking' &&
            typeof block.thinking === 'string' &&
            block.thinking.trim() !== '') ||
          (block.type === 'tool_use' && typeof block.name === 'string')),
    )
  );
};
/**
 * Words of the CLI's usage, rate limit and billing errors ("Claude AI usage limit
 * reached", "You've hit your limit", "You're out of extra usage", "API Error: Rate
 * limit reached", "Credit balance is too low", a 429 or 402, Codex's quota errors);
 * its other synthetic replies ("No response requested.") have none of them. Broad
 * on purpose: a miss keeps a stale alert, while a false match only waits for the
 * chat's next reply.
 */
const LIMIT_ERROR_TEXT = new RegExp(
  [
    String.raw`(?:usage|rate|spend(?:ing)?|weekly|session|daily|monthly).?limit`,
    String.raw`\blimits?\b[^.\n]*\b(?:reached|exceeded|hit)\b`,
    String.raw`hit your (?:\S+ )?limit`,
    String.raw`out of (?:\S+ )?(?:usage|credits?)`,
    String.raw`extra usage`,
    String.raw`credit balance`,
    String.raw`insufficient.(?:credits?|funds|balance|quota)`,
    String.raw`billing`,
    String.raw`payment required`,
    String.raw`quota`,
    String.raw`\b(?:402|429)\b`,
  ].join('|'),
  'i',
);
/** A synthetic (CLI-made, no model) main-thread reply whose text is a usage or rate limit error. */
const syntheticLimitError = (m: Rec): boolean => {
  if (!isRec(m.message)) return false;
  const { model, content } = m.message;
  if (typeof model !== 'string' || !model.startsWith('<')) return false;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((b: unknown) => (isRec(b) && typeof b.text === 'string' ? b.text : ''))
            .join('\n')
        : '';
  return LIMIT_ERROR_TEXT.test(text);
};
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Below this a number is taken as seconds since the epoch (it is the year 5138 in seconds). */
const SECONDS_BELOW = 1e11;

/**
 * A reset time as epoch ms. The SDK types `resetsAt` as a bare number without
 * a unit; Claude Code 2.1.314 fills it in seconds (from the
 * `anthropic-ratelimit-unified-*-reset` headers), and the usage reading uses
 * ISO strings. Seconds, milliseconds, numeric strings and ISO dates are all
 * accepted, in case that changes.
 */
export const toEpochMs = (v: unknown): number | undefined => {
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return undefined;
    if (/^\d+(\.\d+)?$/.test(t)) return toEpochMs(Number(t));
    const parsed = Date.parse(t);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const n = num(v);
  if (n === undefined || n <= 0) return undefined;
  return Math.round(n < SECONDS_BELOW ? n * 1000 : n);
};

/**
 * Utilization as a percentage. The usage reading reports 0–100; the events'
 * `utilization` is a fraction (Claude Code 2.1.314 keeps it as one and
 * multiplies by 100 for its own usage answer), so it is scaled. Negative
 * values are dropped.
 */
const percent = (v: unknown, fraction: boolean): number | undefined => {
  const n = num(v);
  if (n === undefined || n < 0) return undefined;
  return fraction ? n * 100 : n;
};

const STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);
const status = (v: unknown): UsageWindow['status'] =>
  typeof v === 'string' && STATUSES.has(v) ? (v as UsageWindow['status']) : undefined;

/** The window a rate-limit event without `rateLimitType` reports on. */
export const CURRENT_WINDOW = 'current';

/**
 * The windows one `rate_limit_info` reports: its own (`rateLimitType`), and
 * the overage state when it carries one. Nothing when it is not an object.
 */
export const windowsFromEvent = (info: unknown, now: number): UsageWindow[] => {
  if (!isRec(info)) return [];
  const out: UsageWindow[] = [];
  const key = str(info.rateLimitType) ?? CURRENT_WINDOW;
  const own: UsageWindow = { key, observedAt: now, source: 'event' };
  const s = status(info.status);
  if (s) own.status = s;
  const u = percent(info.utilization, true);
  if (u !== undefined) own.utilization = u;
  const r = toEpochMs(info.resetsAt);
  if (r !== undefined) own.resetsAt = r;
  out.push(own);
  const overage = status(info.overageStatus);
  if (overage && key !== 'overage') {
    const w: UsageWindow = { key: 'overage', observedAt: now, source: 'event', status: overage };
    const or = toEpochMs(info.overageResetsAt);
    if (or !== undefined) w.resetsAt = or;
    out.push(w);
  }
  return out;
};

/**
 * Whether a `rate_limit_info` refuses the turn it arrived in: the limit is
 * `rejected` and overage does not carry the request instead.
 */
export const refusesTurn = (info: unknown): boolean => {
  if (!isRec(info) || info.status !== 'rejected') return false;
  return info.overageStatus !== 'allowed' && info.overageStatus !== 'allowed_warning';
};

export type UsageReading = {
  windows: UsageWindow[];
  subscriptionType?: string;
  rateLimitsAvailable?: boolean;
};

/**
 * The SDK's experimental usage answer (`SDKControlGetUsageResponse`) as
 * windows; undefined when it does not look like one (no `rate_limits` and no
 * `rate_limits_available`). Windows that are null or carry neither a
 * utilization nor a reset time are left out.
 */
export const readingFromUsage = (resp: unknown, now: number): UsageReading | undefined => {
  if (!isRec(resp)) return undefined;
  const available = bool(resp.rate_limits_available);
  const limits = isRec(resp.rate_limits) ? resp.rate_limits : undefined;
  if (available === undefined && !limits) return undefined;
  const reading: UsageReading = { windows: [] };
  if (available !== undefined) reading.rateLimitsAvailable = available;
  const plan = str(resp.subscription_type);
  if (plan) reading.subscriptionType = plan;
  const windowOf = (key: string, v: unknown, label?: string): UsageWindow | undefined => {
    if (!isRec(v)) return undefined;
    const u = percent(v.utilization, false);
    const r = toEpochMs(v.resets_at);
    if (u === undefined && r === undefined) return undefined;
    const w: UsageWindow = { key, observedAt: now, source: 'usage' };
    const reportedStatus = status(v.status);
    if (reportedStatus) w.status = reportedStatus;
    const reportedLabel = str(v.label);
    if (reportedLabel) w.label = reportedLabel;
    if (label) w.label = label;
    if (u !== undefined) w.utilization = u;
    if (r !== undefined) w.resetsAt = r;
    return w;
  };
  for (const [key, v] of Object.entries(limits ?? {})) {
    if (key === 'model_scoped') {
      for (const m of Array.isArray(v) ? v : []) {
        const label = isRec(m) ? str(m.display_name) : undefined;
        const w = label ? windowOf(`model:${label}`, m, label) : undefined;
        if (w) reading.windows.push(w);
      }
    } else if (key === 'extra_usage') {
      if (!isRec(v)) continue;
      const enabled = bool(v.is_enabled);
      const u = percent(v.utilization, false);
      if (enabled !== true && u === undefined) continue;
      const credits: NonNullable<UsageWindow['credits']> = {};
      if (enabled !== undefined) credits.enabled = enabled;
      const used = num(v.used_credits);
      if (used !== undefined) credits.used = used;
      const limit = num(v.monthly_limit);
      if (limit !== undefined) credits.limit = limit;
      const currency = str(v.currency);
      if (currency) credits.currency = currency;
      const w: UsageWindow = { key, observedAt: now, source: 'usage', credits };
      if (u !== undefined) w.utilization = u;
      reading.windows.push(w);
    } else {
      const w = windowOf(key, v);
      if (w) reading.windows.push(w);
    }
  }
  return reading;
};

/** Reset times this close are the same window (events round to seconds, readings may not). */
export const SAME_RESET_MS = 60_000;

/** Windows that limit one model only: they refuse a chat only when they say so for it. */
const modelWindow = (key: string): boolean =>
  key === 'seven_day_opus' || key === 'seven_day_sonnet' || key.startsWith('model:');

/** Windows whose readings are kept (`UsageWindow.history`): the weekly one, for its graph. */
const HISTORY_KEYS = new Set(['seven_day']);
/** At most this many readings per window, the newest. */
const HISTORY_MAX = 500;

/** Two observations are of the same window: their reset times agree, or one isn't known. */
const sameWindow = (prev: UsageWindow, next: UsageWindow): boolean =>
  prev.resetsAt === undefined ||
  next.resetsAt === undefined ||
  Math.abs(prev.resetsAt - next.resetsAt) < SAME_RESET_MS;

/** The use went down from `before` to `after`: the window was reset before its time. */
const wentDown = (before: number | undefined, after: number | undefined): boolean =>
  before !== undefined &&
  after !== undefined &&
  Math.round(before) - Math.round(after) >= USAGE_RESET_DROP;

/**
 * The readings a window keeps after `next`: the known ones while it is the same
 * window, plus `next`'s use in whole percent when that differs from the last,
 * or when the last is `USAGE_HISTORY_HEARTBEAT_MS` old (the app tells watched
 * hours from unwatched ones by it). A reading a little below the last counts as
 * the last: events and usage readings round apart (23.6 is 24 from one, 23 from
 * the other), and flipping between them would fill `HISTORY_MAX` in a day or two
 * and drop the week's start. One well below it (`wentDown`) is a reset before
 * the window's time, and goes in as it is.
 */
const historyAfter = (
  prev: UsageWindow | undefined,
  next: UsageWindow,
): UsageSample[] | undefined => {
  const kept = prev && sameWindow(prev, next) ? prev.history : undefined;
  if (!HISTORY_KEYS.has(next.key) || next.utilization === undefined) return kept;
  const last = kept?.at(-1);
  const whole = Math.round(next.utilization);
  const utilization =
    last && !wentDown(last.utilization, whole) ? Math.max(whole, last.utilization) : whole;
  if (last?.utilization === utilization && next.observedAt - last.at < USAGE_HISTORY_HEARTBEAT_MS)
    return kept;
  return [...(kept ?? []), { at: next.observedAt, utilization }].slice(-HISTORY_MAX);
};

/**
 * Folds a newer observation of a window into the known one. A reading
 * without a status keeps the event's status while the window's reset time is
 * the same and its use hasn't gone down (after a reset, the status is not known
 * yet). The weekly window also keeps its readings (`historyAfter`).
 */
export const mergeWindow = (prev: UsageWindow | undefined, next: UsageWindow): UsageWindow => {
  const merged: UsageWindow = { ...prev, ...next };
  if (
    prev &&
    next.status === undefined &&
    (!sameWindow(prev, next) || wentDown(prev.utilization, next.utilization))
  )
    delete merged.status;
  const history = historyAfter(prev, next);
  if (history) merged.history = history;
  else delete merged.history;
  return merged;
};

/**
 * The parts of a window the user sees. A newer `observedAt` alone is no change,
 * except for a status without a reset time: the app goes by when it was seen
 * (a bare refusal holds until a newer reading), so seeing it again is news.
 */
const sameView = (a: UsageWindow | undefined, b: UsageWindow): boolean =>
  !!a &&
  (b.status === undefined || b.resetsAt !== undefined || a.observedAt === b.observedAt) &&
  a.status === b.status &&
  a.utilization === b.utilization &&
  a.resetsAt === b.resetsAt &&
  a.label === b.label &&
  JSON.stringify(a.credits) === JSON.stringify(b.credits);

/**
 * The account a session runs on, from `accountInfo()`; the same precedence as
 * the header's `authLabel`: an API key first, then a claude.ai login (email,
 * plan), then a third-party provider.
 */
export const accountOf = (info: AccountInfo): UsageAccount => {
  const keySource = str(info.apiKeySource);
  if (keySource && keySource !== 'none') return { kind: 'apiKey' };
  const plan = str(info.subscriptionType)?.trim();
  const email = str(info.email)?.trim();
  if (plan || str(info.tokenSource) === 'claude.ai') {
    return { kind: 'login', ...(email ? { email } : {}), ...(plan ? { plan } : {}) };
  }
  const provider = str(info.apiProvider);
  if (provider && provider !== 'firstParty') return { kind: 'provider', provider };
  return { kind: 'login', ...(email ? { email } : {}) };
};

const sameAccount = (a: UsageAccount, b: UsageAccount): boolean =>
  a.kind === b.kind &&
  a.provider === b.provider &&
  a.email?.trim().toLowerCase() === b.email?.trim().toLowerCase();

/** `usage_limits` row of the account-level fields. */
const ACCOUNT_KEY = '@account';

/** How often the experimental reading may be asked for. */
export const USAGE_READ_INTERVAL_MS = 60_000;
/** How long a reading may take before it counts as failed. */
export const USAGE_READ_TIMEOUT_MS = 10_000;
/** How often a running chat is asked for a reading by itself, so the meter keeps up. */
export const USAGE_AUTO_READ_MS = 5 * 60_000;

export type UsageTrackerDeps = {
  runtime?: 'claude' | 'codex';
  /** `threadgarden.db` (the `usage_limits` table); without it nothing is persisted. */
  raw?: DatabaseSync;
  now: () => number;
  /** The state changed (the `usage.changed` event). */
  emit: (state: UsageState) => void;
  timers: Timers;
  /** A contained failure; also where failed usage readings are logged. */
  onError: (err: unknown, context: string) => void;
  /** The chat would continue by itself at the reset if asked (`RefusedChat.canResume`). */
  canResume?: (sessionId: string) => boolean;
};

type Account = {
  subscriptionType?: string;
  rateLimitsAvailable?: boolean;
  /** Who the readings belong to; unknown until a session has said. */
  account?: UsageAccount;
  /** Normalised email of the account the windows were read for (not shown). */
  windowsOf?: string;
};

export class UsageTracker {
  private readonly windows = new Map<string, UsageWindow>();
  private account: Account = {};
  private readonly refused = new Map<string, RefusedChat>();
  /** The windows that refused each of those chats, as their events said. */
  private readonly refusedBy = new Map<string, Set<string>>();
  /** Chats a limit refused during the turn now running (decided at its result). */
  private readonly refusedThisTurn = new Set<string>();
  private lastRead = Number.NEGATIVE_INFINITY;
  private reading: Promise<void> | null = null;
  /** The usage reading of a running chat, once `autoRefresh` has started. */
  private reader: (() => (() => Promise<unknown>) | undefined) | null = null;
  private autoTimer: unknown;

  constructor(private readonly deps: UsageTrackerDeps) {
    this.load();
  }

  /** What the UI shows. A refusal without a reset time of its own gets the account's. */
  state(): UsageState {
    const reset = this.limitResetAt();
    return {
      windows: [...this.windows.values()].sort((a, b) => a.key.localeCompare(b.key)),
      ...(this.account.subscriptionType === undefined
        ? {}
        : { subscriptionType: this.account.subscriptionType }),
      ...(this.account.rateLimitsAvailable === undefined
        ? {}
        : { rateLimitsAvailable: this.account.rateLimitsAvailable }),
      ...(this.account.account ? { account: this.account.account } : {}),
      refused: [...this.refused.values()].map((r) => ({
        ...r,
        ...(r.resetsAt === undefined && reset !== undefined ? { resetsAt: reset } : {}),
        ...(this.deps.canResume?.(r.sessionId) ? { canResume: true } : {}),
      })),
    };
  }

  /** The account this machine's chats last reported (stored), undefined until one has. */
  storedAccount(): UsageAccount | undefined {
    return this.account.account ? { ...this.account.account } : undefined;
  }

  /**
   * When the limit that refuses requests now resets: the latest reset among
   * the rejected windows whose reset is still ahead. Undefined when no window
   * is known to be rejected (or none says when it resets).
   */
  limitResetAt(): number | undefined {
    const now = this.deps.now();
    let latest: number | undefined;
    for (const w of this.windows.values()) {
      if (w.status !== 'rejected' || w.resetsAt === undefined || w.resetsAt <= now) continue;
      if (latest === undefined || w.resetsAt > latest) latest = w.resetsAt;
    }
    return latest;
  }

  /**
   * Until when a small-model call of Threadgarden's own would hit a limit, or
   * be paid from extra usage: the latest reset ahead among the windows that
   * are refused or used up. Windows of other models don't count.
   */
  smallModelLimitUntil(): number | undefined {
    const now = this.deps.now();
    let latest: number | undefined;
    for (const w of this.windows.values()) {
      if (w.resetsAt === undefined || w.resetsAt <= now) continue;
      if (w.status !== 'rejected' && (w.utilization ?? 0) < 100) continue;
      if (/^(overage$|extra_usage$|seven_day_overage|seven_day_(opus|sonnet))/.test(w.key))
        continue;
      if (w.key.startsWith('model:') && !/haiku/i.test(w.key)) continue;
      latest = Math.max(latest ?? 0, w.resetsAt);
    }
    return latest;
  }

  /**
   * When the usage limit that refuses `sessionId` resets; undefined when none is
   * known to. Narrower than `limitResetAt`: a window of one model counts only for
   * a chat it refused, and overage never does (it carries requests, it limits none).
   * Codex marks every window rejected when one is, so there only full ones count,
   * and those of a single model only when no general one is full.
   */
  resumeAt(sessionId: string): number | undefined {
    const now = this.deps.now();
    const by = this.refusedBy.get(sessionId);
    const codex = this.deps.runtime === 'codex';
    let general: number | undefined;
    let special: number | undefined;
    for (const w of this.windows.values()) {
      if (w.status !== 'rejected' || w.resetsAt === undefined || w.resetsAt <= now) continue;
      if (w.key === 'overage') continue;
      if (codex) {
        if ((w.utilization ?? 0) < 100) continue;
        if (w.key.startsWith('codex:')) special = Math.max(special ?? 0, w.resetsAt);
        else general = Math.max(general ?? 0, w.resetsAt);
      } else if (!modelWindow(w.key) || by?.has(w.key)) {
        general = Math.max(general ?? 0, w.resetsAt);
      }
    }
    return general ?? special;
  }

  /**
   * A usage limit is what refused `sessionId`: a window said so in that chat, or one
   * is known to refuse now. False for the API's own rate limit (the same error, with
   * no window behind it).
   */
  byUsageLimit(sessionId: string): boolean {
    return (
      this.refused.has(sessionId) &&
      (this.refusedBy.has(sessionId) || this.resumeAt(sessionId) !== undefined)
    );
  }

  /** At start: a refusal from before the restart that still matters (`AutoResumes`). */
  restoreRefusal(r: RefusedChat): void {
    if (!this.refused.has(r.sessionId)) this.refused.set(r.sessionId, r);
  }

  /** Sends the state again: what `canResume` answers changed. */
  announce(): void {
    this.publish();
  }

  /**
   * A session told which account it runs on. Another email than the known one
   * starts fresh: the windows (stored ones too) were the old account's, and
   * the refused chats stay. The first account learned (after an upgrade) keeps
   * the windows, they were this machine's own readings. Nothing is announced
   * when nothing changed.
   */
  noteAccount(account: UsageAccount): void {
    const known = this.account.account;
    const email = account.email?.trim().toLowerCase();
    // Whose readings the windows are survives accounts without an email (an
    // API key, a logged-out chat): coming back as someone else never inherits them.
    let { windowsOf } = this.account;
    let dropped = false;
    if (this.deps.runtime === 'codex' && known && known.kind !== account.kind) {
      this.dropWindows();
      dropped = true;
    }
    if (email && windowsOf !== email) {
      if (windowsOf) {
        this.dropWindows();
        dropped = true;
      }
      windowsOf = email;
    }
    const same = known !== undefined && sameAccount(known, account);
    // An answer without a plan says nothing about it: the known plan stays.
    const plan = account.plan ?? (same ? known.plan : undefined);
    if (same && known.plan === plan && !dropped) {
      if (windowsOf === this.account.windowsOf) return;
    }
    const base = same ? known : account;
    this.account = {
      ...this.account,
      ...(windowsOf ? { windowsOf } : {}),
      account: { ...base, ...(plan ? { plan } : {}) },
    };
    this.store(ACCOUNT_KEY, this.account);
    this.publish();
  }

  /**
   * Signed out: no account any more. The windows were that account's, so they
   * go too; the next session to report one starts fresh.
   */
  forgetAccount(): void {
    this.dropWindows();
    this.account = {};
    this.store(ACCOUNT_KEY, this.account);
    this.publish();
  }

  /** Forgets every window, stored ones too, and the plan facts read for the old account. */
  private dropWindows(): void {
    this.windows.clear();
    for (const { sessionId, at } of this.refused.values()) {
      this.refused.set(sessionId, { sessionId, at });
    }
    delete this.account.subscriptionType;
    delete this.account.rateLimitsAvailable;
    try {
      if (this.deps.runtime === 'codex')
        this.deps.raw
          ?.prepare('DELETE FROM usage_limits WHERE key LIKE ? AND key != ?')
          .run('codex:%', `codex:${ACCOUNT_KEY}`);
      else
        this.deps.raw
          ?.prepare('DELETE FROM usage_limits WHERE key NOT LIKE ? AND key != ?')
          .run('codex:%', ACCOUNT_KEY);
    } catch (err) {
      this.deps.onError(err, 'usage store');
    }
  }

  /** A `rate_limit_event` of `sessionId`. */
  observeEvent(sessionId: string, info: unknown): void {
    const now = this.deps.now();
    let changed = false;
    const windows = windowsFromEvent(info, now);
    for (const w of windows) changed = this.put(w) || changed;
    if (refusesTurn(info)) changed = this.markRefused(sessionId, now, windows[0]?.key) || changed;
    if (changed) {
      this.noteResets();
      this.publish();
    }
  }

  /** An assistant message of `sessionId` carried the API error `rate_limit`. */
  noteRefusal(sessionId: string): void {
    if (!this.markRefused(sessionId, this.deps.now())) return;
    this.noteResets();
    this.publish();
  }

  /** A real main-thread response proves this chat can use the API again, even before its result. */
  observeReply(sessionId: string, message: unknown): void {
    if (this.refused.has(sessionId) && successfulReply(message)) this.recovered(sessionId);
  }

  /** Reconcile chats continued outside Threadgarden using history the app already reads. */
  observeHistory(sessionId: string, messages: readonly unknown[]): void {
    const refusal = this.refused.get(sessionId);
    if (!refusal) return;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!mainAssistant(message)) continue;
      // SDK history drops the `error` flag, so a synthetic reply's text is all that
      // tells a newer limit error (which wins over any earlier reply: stop here) from
      // the CLI's other notes, such as "No response requested.", which say nothing.
      if (syntheticLimitError(message)) return;
      if (!successfulReply(message)) continue;
      const at =
        typeof message.timestamp === 'number'
          ? message.timestamp
          : typeof message.timestamp === 'string'
            ? Date.parse(message.timestamp)
            : NaN;
      if (!Number.isFinite(at)) continue;
      // History runs oldest first: a reply from before the refusal means every
      // earlier one is too.
      if (at > refusal.at) this.recovered(sessionId);
      return;
    }
  }

  private recovered(sessionId: string): void {
    this.refusedThisTurn.delete(sessionId);
    if (this.clearRefusal(sessionId)) this.publish();
  }

  /**
   * A turn of `sessionId` ended (its `result`); true when a usage limit
   * refused it. The chat's limit notice goes with Claude's reply (`observeReply`),
   * not here: a command Claude Code runs itself (`/effort`) ends a turn too, and
   * asks no limit. Codex has no such commands, and not always a reply to go by.
   */
  turnEnded(sessionId: string): boolean {
    const refused = this.refusedThisTurn.delete(sessionId);
    if (!refused && this.deps.runtime === 'codex' && this.clearRefusal(sessionId)) this.publish();
    // A turn used some of the plan: the meter shows how much.
    this.autoRead();
    return refused;
  }

  /** A message got past the limit of `sessionId`, though no reply says so (another error). */
  letThrough(sessionId: string): void {
    if (this.clearRefusal(sessionId)) this.publish();
  }

  /**
   * Keeps the reading fresh without the Usage dialog: after every turn and
   * every `USAGE_AUTO_READ_MS`, through `reader` (a running chat's reading;
   * undefined while none runs). `refresh`'s once-a-minute limit holds.
   */
  autoRefresh(reader: () => (() => Promise<unknown>) | undefined): void {
    this.dispose();
    this.reader = reader;
    this.autoTimer = this.deps.timers.setInterval(() => this.autoRead(), USAGE_AUTO_READ_MS);
  }

  /** Stops `autoRefresh`. */
  dispose(): void {
    if (this.autoTimer !== undefined) this.deps.timers.clearInterval(this.autoTimer);
    this.autoTimer = undefined;
    this.reader = null;
  }

  private autoRead(): void {
    if (!this.reader) return;
    let read: (() => Promise<unknown>) | undefined;
    try {
      read = this.reader();
    } catch (err) {
      this.deps.onError(err, 'usage reader');
      return;
    }
    // `refresh` logs its own failures and never rejects.
    void this.refresh(read);
  }

  /** Whether a usage limit refused the last turn of `sessionId`. */
  isRefused(sessionId: string): boolean {
    return this.refused.has(sessionId);
  }

  /**
   * Asks a running session for a fresh usage reading: at most once every
   * `USAGE_READ_INTERVAL_MS` and only when `read` exists (a live session that
   * supports it). A failure, a timeout or an answer of another shape is
   * logged and changes nothing. Concurrent calls share one reading.
   */
  refresh(read: (() => Promise<unknown>) | undefined): Promise<void> {
    if (this.reading) return this.reading;
    const now = this.deps.now();
    if (!read || now - this.lastRead < USAGE_READ_INTERVAL_MS) return Promise.resolve();
    this.lastRead = now;
    this.reading = this.readOnce(read).finally(() => (this.reading = null));
    return this.reading;
  }

  private async readOnce(read: () => Promise<unknown>): Promise<void> {
    const { timers } = this.deps;
    let timer: unknown;
    const timeout = new Promise<never>((_, reject) => {
      timer = timers.setTimeout(
        () => reject(new Error('the usage reading timed out')),
        USAGE_READ_TIMEOUT_MS,
      );
    });
    let resp: unknown;
    try {
      resp = await Promise.race([read(), timeout]);
    } catch (err) {
      this.deps.onError(new Error(`usage reading failed: ${errorText(err)}`), 'usage');
      return;
    } finally {
      timers.clearTimeout(timer);
    }
    const reading = readingFromUsage(resp, this.deps.now());
    if (!reading) {
      this.deps.onError(new Error('usage reading had an unexpected shape'), 'usage');
      return;
    }
    if (isRec(resp)) {
      const who = UsageAccountSchema.safeParse(resp.account);
      if (who.success) this.noteAccount(who.data);
    }
    let changed = false;
    for (const w of reading.windows) changed = this.put(w) || changed;
    const account: Account = { ...this.account };
    if (reading.subscriptionType !== undefined) account.subscriptionType = reading.subscriptionType;
    if (reading.rateLimitsAvailable !== undefined) {
      account.rateLimitsAvailable = reading.rateLimitsAvailable;
    }
    if (
      account.subscriptionType !== this.account.subscriptionType ||
      account.rateLimitsAvailable !== this.account.rateLimitsAvailable
    ) {
      this.account = account;
      this.store(ACCOUNT_KEY, account);
      changed = true;
    }
    if (changed) {
      this.noteResets();
      this.publish();
    }
  }

  private markRefused(sessionId: string, now: number, by?: string): boolean {
    this.refusedThisTurn.add(sessionId);
    const known = this.refused.get(sessionId);
    if (by !== undefined) {
      const keys = this.refusedBy.get(sessionId) ?? new Set<string>();
      this.refusedBy.set(sessionId, keys.add(by));
    }
    // Refused again after the reset it waited for: that time says nothing any more.
    const lapsed = known?.resetsAt !== undefined && known.resetsAt <= now;
    const resetsAt = lapsed ? undefined : known?.resetsAt;
    // A repeated refusal moves `at` on (an older reply is no recovery from it), and the
    // app goes by it (a refusal without a reset time holds until a newer reading).
    this.refused.set(sessionId, {
      sessionId,
      at: now,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
    return !known || lapsed || known.at !== now;
  }

  private clearRefusal(sessionId: string): boolean {
    this.refusedBy.delete(sessionId);
    return this.refused.delete(sessionId);
  }

  /**
   * Each refused chat keeps the reset it waits for, also once that has passed: the
   * notice ends then, and doesn't come back without a time at the next change.
   */
  private noteResets(): void {
    for (const r of this.refused.values()) {
      const resetsAt = this.resumeAt(r.sessionId);
      if (resetsAt !== undefined) this.refused.set(r.sessionId, { ...r, resetsAt });
    }
  }

  /** Stores a window (always: its observed time moves on); true when what the UI shows changed. */
  private put(w: UsageWindow): boolean {
    const prev = this.windows.get(w.key);
    const next = mergeWindow(prev, w);
    this.windows.set(w.key, next);
    this.store(w.key, next);
    return !sameView(prev, next);
  }

  private store(key: string, value: unknown): void {
    const raw = this.deps.raw;
    if (!raw) return;
    try {
      raw
        .prepare(
          `INSERT INTO usage_limits (key, json, observed_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET json = excluded.json, observed_at = excluded.observed_at`,
        )
        .run(
          `${this.deps.runtime === 'codex' ? 'codex:' : ''}${key}`,
          JSON.stringify(value),
          this.deps.now(),
        );
    } catch (err) {
      this.deps.onError(err, 'usage store');
    }
  }

  private load(): void {
    const raw = this.deps.raw;
    if (!raw) return;
    try {
      for (const r of raw.prepare('SELECT key, json FROM usage_limits').all()) {
        const key = String(r.key);
        if (this.deps.runtime === 'codex' ? !key.startsWith('codex:') : key.startsWith('codex:'))
          continue;
        let value: unknown;
        try {
          value = JSON.parse(r.json as string);
        } catch {
          continue; // a corrupt row is forgotten
        }
        if ((this.deps.runtime === 'codex' ? key.slice(6) : key) === ACCOUNT_KEY) {
          if (!isRec(value)) continue;
          const plan = str(value.subscriptionType);
          const available = bool(value.rateLimitsAvailable);
          const who = UsageAccountSchema.safeParse(value.account);
          const windowsOf = str(value.windowsOf);
          this.account = {
            ...(windowsOf ? { windowsOf } : {}),
            ...(plan ? { subscriptionType: plan } : {}),
            ...(available === undefined ? {} : { rateLimitsAvailable: available }),
            ...(who.success ? { account: who.data } : {}),
          };
          continue;
        }
        const w = UsageWindowSchema.safeParse(value);
        if (w.success) this.windows.set(w.data.key, w.data);
      }
    } catch (err) {
      this.deps.onError(err, 'usage load');
    }
  }

  private publish(): void {
    try {
      this.deps.emit(this.state());
    } catch (err) {
      this.deps.onError(err, 'usage.changed');
    }
  }
}
