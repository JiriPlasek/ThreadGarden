import {
  USAGE_HISTORY_HEARTBEAT_MS,
  USAGE_RESET_DROP,
  type UsageState,
} from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../../src/history/db.js';
import {
  USAGE_AUTO_READ_MS,
  USAGE_READ_INTERVAL_MS,
  USAGE_READ_TIMEOUT_MS,
  SAME_RESET_MS,
  UsageTracker,
  accountOf,
  mergeWindow,
  readingFromUsage,
  refusesTurn,
  toEpochMs,
  windowsFromEvent,
} from '../../src/usage/usage.js';
import { realTimers } from '../../src/chat/live-session.js';

const T0 = Date.UTC(2026, 9, 31, 12, 0, 0);

describe('toEpochMs', () => {
  it('takes seconds, milliseconds, numeric strings and ISO dates', () => {
    expect(toEpochMs(1_793_000_000)).toBe(1_793_000_000_000);
    expect(toEpochMs(1_793_000_000_000)).toBe(1_793_000_000_000);
    expect(toEpochMs('1793000000')).toBe(1_793_000_000_000);
    expect(toEpochMs('2026-10-31T15:00:00Z')).toBe(Date.UTC(2026, 9, 31, 15));
  });

  it('drops what is not a time', () => {
    for (const v of [undefined, null, 0, -5, Number.NaN, '', 'soon', {}]) {
      expect(toEpochMs(v)).toBeUndefined();
    }
  });
});

describe('windowsFromEvent', () => {
  it('maps a rate-limit event to its window, utilization as a percentage', () => {
    expect(
      windowsFromEvent(
        {
          status: 'allowed_warning',
          rateLimitType: 'five_hour',
          utilization: 0.82,
          resetsAt: 1_793_000_000,
        },
        T0,
      ),
    ).toEqual([
      {
        key: 'five_hour',
        status: 'allowed_warning',
        utilization: 82,
        resetsAt: 1_793_000_000_000,
        observedAt: T0,
        source: 'event',
      },
    ]);
  });

  it('adds the overage state, and tolerates missing or unknown fields', () => {
    const ws = windowsFromEvent(
      { status: 'rejected', overageStatus: 'allowed', overageResetsAt: 1_793_000_000, x: 1 },
      T0,
    );
    expect(ws).toEqual([
      { key: 'current', status: 'rejected', observedAt: T0, source: 'event' },
      {
        key: 'overage',
        status: 'allowed',
        resetsAt: 1_793_000_000_000,
        observedAt: T0,
        source: 'event',
      },
    ]);
    expect(windowsFromEvent({ status: 'weird', utilization: 'high' }, T0)).toEqual([
      { key: 'current', observedAt: T0, source: 'event' },
    ]);
    expect(windowsFromEvent(null, T0)).toEqual([]);
  });

  it('a rejected limit refuses the turn unless overage carries it', () => {
    expect(refusesTurn({ status: 'rejected' })).toBe(true);
    expect(refusesTurn({ status: 'rejected', overageStatus: 'rejected' })).toBe(true);
    expect(refusesTurn({ status: 'rejected', overageStatus: 'allowed' })).toBe(false);
    expect(refusesTurn({ status: 'allowed_warning' })).toBe(false);
    expect(refusesTurn('rejected')).toBe(false);
  });
});

describe('readingFromUsage', () => {
  const resp = {
    session: { total_cost_usd: 1 },
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 37, resets_at: '2026-10-31T15:00:00Z' },
      seven_day: { utilization: 12.5, resets_at: '2026-11-04T09:00:00Z' },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: null, resets_at: null },
      model_scoped: [{ display_name: 'Fable', utilization: 4, resets_at: null }, { bad: 1 }],
      extra_usage: {
        is_enabled: true,
        monthly_limit: 50,
        used_credits: 12,
        utilization: 24,
        currency: 'USD',
      },
      future_window: { utilization: 1, resets_at: null, more: true },
    },
    behaviors: null,
  };

  it('reads every window it can, leniently', () => {
    const r = readingFromUsage(resp, T0)!;
    expect(r.subscriptionType).toBe('max');
    expect(r.rateLimitsAvailable).toBe(true);
    const byKey = new Map(r.windows.map((w) => [w.key, w]));
    expect([...byKey.keys()].sort()).toEqual([
      'extra_usage',
      'five_hour',
      'future_window',
      'model:Fable',
      'seven_day',
    ]);
    expect(byKey.get('five_hour')).toEqual({
      key: 'five_hour',
      utilization: 37,
      resetsAt: Date.UTC(2026, 9, 31, 15),
      observedAt: T0,
      source: 'usage',
    });
    expect(byKey.get('model:Fable')).toMatchObject({ label: 'Fable', utilization: 4 });
    expect(byKey.get('extra_usage')).toMatchObject({
      utilization: 24,
      credits: { enabled: true, used: 12, limit: 50, currency: 'USD' },
    });
  });

  it('API-key accounts: plan limits do not apply', () => {
    expect(
      readingFromUsage(
        { subscription_type: null, rate_limits_available: false, rate_limits: null },
        T0,
      ),
    ).toEqual({ windows: [], rateLimitsAvailable: false });
  });

  it('an answer of another shape is not a reading', () => {
    expect(readingFromUsage(undefined, T0)).toBeUndefined();
    expect(readingFromUsage({ hello: 1 }, T0)).toBeUndefined();
    expect(readingFromUsage([1, 2], T0)).toBeUndefined();
  });
});

describe('accountOf', () => {
  it('reads a claude.ai login with its email and plan', () => {
    expect(
      accountOf({
        email: 'Me@Example.com',
        subscriptionType: 'max',
        tokenSource: 'claude.ai',
        apiProvider: 'firstParty',
      }),
    ).toEqual({ kind: 'login', email: 'Me@Example.com', plan: 'max' });
  });

  it('an API key wins over a stored login', () => {
    expect(
      accountOf({
        email: 'me@example.com',
        subscriptionType: 'max',
        tokenSource: 'claude.ai',
        apiKeySource: 'ANTHROPIC_API_KEY',
      }),
    ).toEqual({ kind: 'apiKey' });
  });

  it('a third-party provider is named', () => {
    expect(accountOf({ apiProvider: 'bedrock' })).toEqual({
      kind: 'provider',
      provider: 'bedrock',
    });
  });
});

describe('mergeWindow history', () => {
  const R = T0 + 4 * 24 * 3_600_000;
  const week = (utilization: number | undefined, observedAt: number, resetsAt = R) => ({
    key: 'seven_day',
    observedAt,
    source: 'usage' as const,
    resetsAt,
    ...(utilization === undefined ? {} : { utilization }),
  });

  it('the first reading of the weekly window starts its history, in whole percent', () => {
    expect(mergeWindow(undefined, week(19.4, T0)).history).toEqual([{ at: T0, utilization: 19 }]);
  });

  it('a reading of the same whole percent adds nothing; a new one is appended', () => {
    const first = mergeWindow(undefined, week(19.4, T0));
    const same = mergeWindow(first, week(19.2, T0 + 60_000));
    expect(same.history).toEqual([{ at: T0, utilization: 19 }]);
    const next = mergeWindow(same, week(20.6, T0 + 3_600_000));
    expect(next.history).toEqual([
      { at: T0, utilization: 19 },
      { at: T0 + 3_600_000, utilization: 21 },
    ]);
  });

  it('an unchanged reading is still recorded an hour after the last, so watched hours show', () => {
    const first = mergeWindow(undefined, week(19, T0));
    const soon = mergeWindow(first, week(19, T0 + USAGE_HISTORY_HEARTBEAT_MS - 1));
    expect(soon.history).toHaveLength(1);
    const hour = mergeWindow(soon, week(19, T0 + USAGE_HISTORY_HEARTBEAT_MS));
    expect(hour.history).toEqual([
      { at: T0, utilization: 19 },
      { at: T0 + USAGE_HISTORY_HEARTBEAT_MS, utilization: 19 },
    ]);
  });

  it('a new reset time starts the history over; one within SAME_RESET_MS is the same window', () => {
    const first = mergeWindow(undefined, week(19, T0));
    const close = mergeWindow(first, week(20, T0 + 1000, R + SAME_RESET_MS - 1));
    expect(close.history).toHaveLength(2);
    const later = R + 7 * 24 * 3_600_000;
    const reset = mergeWindow(close, week(2, R + 5000, later));
    expect(reset.history).toEqual([{ at: R + 5000, utilization: 2 }]);
  });

  it('an observation without a utilization keeps the history as it is', () => {
    const first = mergeWindow(undefined, week(19, T0));
    const status = mergeWindow(first, { ...week(undefined, T0 + 1000), status: 'allowed' });
    expect(status.history).toEqual([{ at: T0, utilization: 19 }]);
  });

  it('only the weekly window keeps a history', () => {
    const w = mergeWindow(undefined, { ...week(19, T0), key: 'five_hour' });
    expect(w.history).toBeUndefined();
  });

  it('a reading below the last adds nothing, as readings that round apart would', () => {
    let w = mergeWindow(undefined, week(23.6, T0));
    for (let i = 1; i <= 4; i++) w = mergeWindow(w, week(i % 2 ? 23 : 24, T0 + i * 60_000));
    expect(w.history).toEqual([{ at: T0, utilization: 24 }]);
    // Still a heartbeat, of the last stored use.
    const hour = mergeWindow(w, week(23, T0 + USAGE_HISTORY_HEARTBEAT_MS));
    expect(hour.history).toEqual([
      { at: T0, utilization: 24 },
      { at: T0 + USAGE_HISTORY_HEARTBEAT_MS, utilization: 24 },
    ]);
    // A reset starts over, lower.
    const later = R + 7 * 24 * 3_600_000;
    const reset = mergeWindow(hour, week(1, R + 5000, later));
    expect(reset.history).toEqual([{ at: R + 5000, utilization: 1 }]);
  });

  it('use going down is a reset before its time: recorded, and the week goes on from there', () => {
    const H = USAGE_HISTORY_HEARTBEAT_MS;
    let w = mergeWindow(undefined, week(98, T0));
    // Reset by hand: the window still ends at R.
    const uses: [hours: number, use: number][] = [
      [1, 100],
      [1.5, 0.4],
      [2.5, 0.4],
      [3, 61],
    ];
    for (const [h, u] of uses) w = mergeWindow(w, week(u, T0 + h * H));
    expect(w.history).toEqual([
      { at: T0, utilization: 98 },
      { at: T0 + H, utilization: 100 },
      { at: T0 + 1.5 * H, utilization: 0 },
      { at: T0 + 2.5 * H, utilization: 0 },
      { at: T0 + 3 * H, utilization: 61 },
    ]);
  });

  it('a drop counts as a reset from USAGE_RESET_DROP on', () => {
    const first = mergeWindow(undefined, week(50, T0));
    const less = mergeWindow(first, week(50 - USAGE_RESET_DROP + 1, T0 + 1000));
    expect(less.history).toEqual([{ at: T0, utilization: 50 }]);
    const reset = mergeWindow(first, week(50 - USAGE_RESET_DROP, T0 + 1000));
    expect(reset.history!.at(-1)).toEqual({ at: T0 + 1000, utilization: 50 - USAGE_RESET_DROP });
  });

  it('a status from before the use went down is gone, on any window', () => {
    for (const key of ['seven_day', 'five_hour']) {
      const full = mergeWindow(undefined, { ...week(100, T0), key, status: 'rejected' as const });
      expect(mergeWindow(full, { ...week(99, T0 + 1000), key }).status).toBe('rejected');
      expect(mergeWindow(full, { ...week(0, T0 + 1000), key }).status).toBeUndefined();
    }
  });

  it('keeps the newest 500 readings', () => {
    const at = (i: number) => T0 + i * USAGE_HISTORY_HEARTBEAT_MS;
    let w = mergeWindow(undefined, week(19, at(0), at(1000)));
    for (let i = 1; i < 600; i++) w = mergeWindow(w, week(19, at(i), at(1000)));
    expect(w.history).toHaveLength(500);
    expect(w.history![0]).toEqual({ at: at(100), utilization: 19 });
    expect(w.history!.at(-1)).toEqual({ at: at(599), utilization: 19 });
  });
});

describe('UsageTracker', () => {
  let db: Db;
  let now: number;
  let emitted: UsageState[];
  let errors: string[];

  const tracker = (raw = db.raw) =>
    new UsageTracker({
      raw,
      now: () => now,
      emit: (s) => emitted.push(s),
      timers: realTimers,
      onError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
    });

  beforeEach(() => {
    db = openDb(':memory:');
    now = T0;
    emitted = [];
    errors = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  it('keeps the latest state per window, account-wide, and announces changes only', () => {
    const t = tracker();
    const resetsAt = T0 + 3_600_000;
    t.observeEvent('a', {
      status: 'allowed',
      rateLimitType: 'five_hour',
      utilization: 0.4,
      resetsAt,
    });
    t.observeEvent('b', {
      status: 'allowed',
      rateLimitType: 'seven_day',
      utilization: 0.1,
      resetsAt,
    });
    now += 1000;
    t.observeEvent('b', {
      status: 'allowed',
      rateLimitType: 'five_hour',
      utilization: 0.4,
      resetsAt,
    });
    expect(emitted).toHaveLength(2); // the third changed nothing but the observed time
    const s = t.state();
    expect(s.windows.map((w) => [w.key, w.utilization, w.observedAt])).toEqual([
      ['five_hour', 40, T0 + 1000],
      ['seven_day', 10, T0],
    ]);
  });

  it('persists windows and the account across restarts', async () => {
    const t = tracker();
    t.observeEvent('a', {
      status: 'allowed_warning',
      rateLimitType: 'five_hour',
      utilization: 0.9,
      resetsAt: T0 / 1000 + 3600,
    });
    await t.refresh(async () => ({ subscription_type: 'pro', rate_limits_available: true }));
    const again = tracker();
    expect(again.state()).toEqual({
      windows: [
        {
          key: 'five_hour',
          status: 'allowed_warning',
          utilization: 90,
          resetsAt: T0 + 3_600_000,
          observedAt: T0,
          source: 'event',
        },
      ],
      subscriptionType: 'pro',
      rateLimitsAvailable: true,
      refused: [],
    });
  });

  it('the weekly window keeps its readings across restarts', () => {
    const t = tracker();
    const resetsAt = T0 + 3 * 24 * 3_600_000;
    t.observeEvent('a', {
      status: 'allowed',
      rateLimitType: 'seven_day',
      utilization: 0.1,
      resetsAt,
    });
    now += 1000;
    t.observeEvent('a', {
      status: 'allowed',
      rateLimitType: 'seven_day',
      utilization: 0.2,
      resetsAt,
    });
    const history = [
      { at: T0, utilization: 10 },
      { at: T0 + 1000, utilization: 20 },
    ];
    expect(emitted.at(-1)!.windows.find((w) => w.key === 'seven_day')!.history).toEqual(history);
    const again = tracker();
    expect(again.state().windows.find((w) => w.key === 'seven_day')!.history).toEqual(history);
  });

  it('a corrupt stored row is ignored', () => {
    db.raw
      .prepare("INSERT INTO usage_limits (key, json, observed_at) VALUES ('five_hour', '{', 1)")
      .run();
    db.raw
      .prepare("INSERT INTO usage_limits (key, json, observed_at) VALUES ('seven_day', '[]', 1)")
      .run();
    expect(tracker().state().windows).toEqual([]);
  });

  it('a rejected event or a rate_limit error marks the chat refused, with the reset time', () => {
    const t = tracker();
    const reset = T0 + 2 * 3_600_000;
    t.noteRefusal('a');
    t.observeEvent('b', { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset });
    expect(t.limitResetAt()).toBe(reset);
    expect(t.state().refused).toEqual([
      { sessionId: 'a', at: T0, resetsAt: reset },
      { sessionId: 'b', at: T0, resetsAt: reset },
    ]);
    expect(t.isRefused('a')).toBe(true);
  });

  it('the refusal stays after the refused turn, and after one without a reply (`/effort`)', () => {
    const t = tracker();
    t.noteRefusal('a');
    expect(t.turnEnded('a')).toBe(true);
    expect(t.isRefused('a')).toBe(true);
    emitted = [];
    expect(t.turnEnded('a')).toBe(false);
    expect(t.isRefused('a')).toBe(true);
    expect(emitted).toEqual([]);
    t.letThrough('a');
    expect(t.isRefused('a')).toBe(false);
    expect(emitted.at(-1)?.refused).toEqual([]);
  });

  it('clears an old refusal as soon as a real response arrives, even without the refused turn result', () => {
    const t = tracker();
    t.noteRefusal('a');
    t.noteRefusal('b');
    t.observeReply('a', {
      type: 'assistant',
      message: { model: 'claude', content: [{ type: 'text', text: 'We can continue.' }] },
    });
    expect(t.isRefused('a')).toBe(false);
    expect(t.isRefused('b')).toBe(true);
    expect(t.turnEnded('a')).toBe(false);
    t.noteRefusal('a');
    expect(t.isRefused('a')).toBe(true);
  });

  it('keeps refusal for user activity, synthetic errors and subagent output', () => {
    const t = tracker();
    t.noteRefusal('a');
    const message = { model: 'claude', content: [{ type: 'text', text: 'text' }] };
    for (const m of [
      { type: 'user', message },
      { type: 'assistant', error: 'rate_limit', message },
      { type: 'assistant', message: { ...message, model: '<synthetic>' } },
      { type: 'assistant', parent_tool_use_id: 'agent', message },
      { type: 'assistant', isSidechain: true, message },
    ])
      t.observeReply('a', m);
    expect(t.isRefused('a')).toBe(true);
  });

  it('clears as soon as the API starts a real streaming response', () => {
    const t = tracker();
    t.noteRefusal('a');
    const response = {
      type: 'stream_event',
      event: { type: 'message_start', message: { model: 'claude' } },
    };
    t.observeReply('a', { ...response, parent_tool_use_id: 'agent' });
    expect(t.isRefused('a')).toBe(true);
    t.observeReply('a', response);
    expect(t.isRefused('a')).toBe(false);
  });

  it('recovers from newer timestamped history but not older or undated replies or a newer limit', () => {
    const t = tracker();
    const reply = (timestamp?: string) => ({
      type: 'assistant',
      timestamp,
      message: { model: 'claude', content: [{ type: 'text', text: 'ok' }] },
    });
    t.noteRefusal('a');
    t.observeHistory('a', [reply(new Date(T0 - 1).toISOString()), reply()]);
    expect(t.isRefused('a')).toBe(true);
    const fresh = reply(new Date(T0 + 1).toISOString());
    // The SDK keeps the synthetic model but drops the original top-level error flag.
    t.observeHistory('a', [
      fresh,
      {
        ...reply(new Date(T0 + 2).toISOString()),
        message: { model: '<synthetic>', content: [{ type: 'text', text: 'Usage limit reached' }] },
      },
    ]);
    expect(t.isRefused('a')).toBe(true);
    t.observeHistory('a', [fresh]);
    expect(t.isRefused('a')).toBe(false);
    expect(t.turnEnded('a')).toBe(false);
  });

  it('does not use a reply between two refusals as evidence that the latest refusal recovered', () => {
    const t = tracker();
    t.noteRefusal('a');
    now = T0 + 100;
    t.noteRefusal('a');
    t.observeHistory('a', [
      {
        type: 'assistant',
        timestamp: new Date(T0 + 50).toISOString(),
        message: { content: [{ type: 'text', text: 'old response' }] },
      },
    ]);
    expect(t.isRefused('a')).toBe(true);
    expect(t.state().refused[0]?.at).toBe(T0 + 100);
  });

  it('looks past a synthetic reply that is not a limit error to the real reply before it', () => {
    const t = tracker();
    const synthetic = (text: string) => ({
      type: 'assistant',
      timestamp: new Date(T0 + 2).toISOString(),
      message: { model: '<synthetic>', content: [{ type: 'text', text }] },
    });
    const fresh = {
      type: 'assistant',
      timestamp: new Date(T0 + 1).toISOString(),
      message: { model: 'claude', content: [{ type: 'text', text: 'ok' }] },
    };
    t.noteRefusal('a');
    for (const text of [
      "You've hit your limit · resets 3pm",
      'Claude AI usage limit reached|1793000000',
      'API Error: Rate limit reached',
      'API Error: 429 {"type":"error"}',
      'Codex: You have exceeded your quota',
      "You're out of extra usage · resets 5pm",
      'Credit balance is too low',
      'Your credit balance is too low to access the Anthropic API.',
      'API Error: 402 Payment Required',
      'Spending limit exceeded for this organization',
      'Weekly limit reached ∙ resets Mon 9am',
      'insufficient_quota',
      'Billing error: please update your payment method',
    ]) {
      t.observeHistory('a', [fresh, synthetic(text)]);
      expect(t.isRefused('a'), text).toBe(true);
    }
    t.observeHistory('a', [fresh, synthetic('No response requested.')]);
    expect(t.isRefused('a')).toBe(false);
  });

  it('a real reply that only talks about rate limits is still a recovery', () => {
    const t = tracker();
    const talk = (timestamp: number) => ({
      type: 'assistant',
      timestamp: new Date(timestamp).toISOString(),
      message: {
        model: 'claude',
        content: [{ type: 'text', text: 'The API returns 429 when you hit the rate limit.' }],
      },
    });
    t.noteRefusal('a');
    t.observeHistory('a', [talk(T0 + 1)]);
    expect(t.isRefused('a')).toBe(false);
    t.noteRefusal('a');
    t.observeReply('a', talk(T0 + 2));
    expect(t.isRefused('a')).toBe(false);
  });

  it('stops looking back at the first dated reply older than the refusal', () => {
    const t = tracker();
    const reply = (timestamp: number) => ({
      type: 'assistant',
      timestamp: new Date(timestamp).toISOString(),
      message: { model: 'claude', content: [{ type: 'text', text: 'ok' }] },
    });
    t.noteRefusal('a');
    // Out of order only to show the scan ended at the older reply.
    t.observeHistory('a', [reply(T0 + 5), reply(T0 - 1)]);
    expect(t.isRefused('a')).toBe(true);
  });

  it('publishes a repeated refusal with its new time: the app goes by it', () => {
    const t = tracker();
    t.observeEvent('a', { status: 'rejected' });
    expect(emitted).toHaveLength(1);
    now = T0 + 100;
    t.observeEvent('a', { status: 'rejected' });
    expect(emitted).toHaveLength(2);
    // A status without a reset time holds until a newer reading: its time is the news.
    expect(emitted[1]!.windows).toEqual([
      { key: 'current', status: 'rejected', observedAt: T0 + 100, source: 'event' },
    ]);
    expect(emitted[1]!.refused).toEqual([{ sessionId: 'a', at: T0 + 100 }]);
    now = T0 + 200;
    t.noteRefusal('a');
    expect(emitted).toHaveLength(3);
    expect(t.state().refused).toEqual([{ sessionId: 'a', at: T0 + 200 }]);
    t.noteRefusal('b');
    expect(emitted).toHaveLength(4);
  });

  it('a status with a reset time seen again publishes nothing', () => {
    const t = tracker();
    const info = { status: 'rejected', rateLimitType: 'five_hour', resetsAt: T0 + 60_000 };
    t.observeEvent('a', info);
    now = T0 + 100;
    t.observeEvent('b', { ...info, status: 'allowed' });
    now = T0 + 200;
    t.observeEvent('b', { ...info, status: 'allowed' });
    expect(emitted).toHaveLength(2);
  });

  it('a reset that has passed no longer limits', () => {
    const t = tracker();
    t.observeEvent('a', { status: 'rejected', rateLimitType: 'five_hour', resetsAt: T0 + 60_000 });
    expect(t.limitResetAt()).toBe(T0 + 60_000);
    now = T0 + 60_001;
    expect(t.limitResetAt()).toBeUndefined();
  });

  it("a limit for Threadgarden's own small calls: refused or used up, not another model's", () => {
    const limitOf = (...events: Record<string, unknown>[]) => {
      const t = tracker(openDb(':memory:').raw);
      for (const e of events) t.observeEvent('a', { resetsAt: T0 + 60_000, ...e });
      return t.smallModelLimitUntil();
    };
    const until = T0 + 60_000;
    expect(limitOf({ status: 'rejected', rateLimitType: 'five_hour' })).toBe(until);
    expect(limitOf({ status: 'allowed', rateLimitType: 'seven_day', utilization: 1 })).toBe(until);
    // Extra usage carries on past the limit, but the user pays for it.
    expect(
      limitOf({ status: 'rejected', rateLimitType: 'five_hour', overageStatus: 'allowed' }),
    ).toBe(until);
    expect(
      limitOf(
        { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9 },
        { status: 'rejected', rateLimitType: 'seven_day_opus' },
        {
          status: 'allowed',
          rateLimitType: 'seven_day',
          overageStatus: 'rejected',
          overageResetsAt: until,
        },
      ),
    ).toBeUndefined();
    const past = { status: 'rejected', rateLimitType: 'five_hour', resetsAt: T0 - 1 };
    expect(limitOf(past)).toBeUndefined();
  });

  describe('when a chat can go on (resumeAt)', () => {
    const H = 3_600_000;
    const rejected = (type: string, resetsAt: number, over = {}) => ({
      status: 'rejected',
      rateLimitType: type,
      resetsAt,
      ...over,
    });

    it('the latest full window, but one of a single model only for a chat it refused', () => {
      const t = tracker();
      t.observeEvent('opus', rejected('seven_day_opus', T0 + 90 * H));
      t.observeEvent('a', rejected('five_hour', T0 + 2 * H, { overageStatus: 'rejected' }));
      expect(t.resumeAt('opus')).toBe(T0 + 90 * H);
      expect(t.resumeAt('a')).toBe(T0 + 2 * H);
      t.observeEvent('b', rejected('seven_day', T0 + 50 * H));
      expect(t.resumeAt('a')).toBe(T0 + 50 * H);
      now = T0 + 91 * H;
      expect(t.resumeAt('opus')).toBeUndefined();
    });

    it('Codex marks every window rejected when one is: only the full ones count', async () => {
      const t = new UsageTracker({
        runtime: 'codex',
        raw: db.raw,
        now: () => now,
        emit: () => undefined,
        timers: realTimers,
        onError: () => undefined,
      });
      const iso = (at: number) => new Date(at).toISOString();
      t.observeEvent('a', { status: 'rejected', rateLimitType: 'current' });
      expect(t.byUsageLimit('a')).toBe(true);
      expect(t.resumeAt('a')).toBeUndefined();
      await t.refresh(async () => ({
        rate_limits_available: true,
        rate_limits: {
          primary: { utilization: 100, resets_at: iso(T0 + 3 * H), status: 'rejected' },
          secondary: { utilization: 41, resets_at: iso(T0 + 100 * H), status: 'rejected' },
        },
      }));
      expect(t.resumeAt('a')).toBe(T0 + 3 * H);
    });

    it("the API's own rate limit is no usage limit", () => {
      const t = tracker();
      t.noteRefusal('a');
      expect(t.isRefused('a')).toBe(true);
      expect(t.byUsageLimit('a')).toBe(false);
      t.observeEvent('b', rejected('five_hour', T0 + H));
      expect(t.byUsageLimit('b')).toBe(true);
      expect(t.byUsageLimit('c')).toBe(false);
    });

    it('a refused chat keeps its reset once that passed, until it is refused again', () => {
      const t = tracker();
      t.observeEvent('a', rejected('five_hour', T0 + H));
      now = T0 + H + 1;
      expect(t.state().refused).toEqual([{ sessionId: 'a', at: T0, resetsAt: T0 + H }]);
      t.noteRefusal('a');
      expect(t.state().refused).toEqual([{ sessionId: 'a', at: now }]);
    });

    it("another account's limits say nothing about this chat", () => {
      const t = tracker();
      t.noteAccount({ kind: 'login', email: 'a@example.com' });
      t.observeEvent('a', rejected('five_hour', T0 + H));
      t.noteAccount({ kind: 'login', email: 'b@example.com' });
      expect(t.resumeAt('a')).toBeUndefined();
      expect(t.state().refused).toEqual([{ sessionId: 'a', at: T0 }]);
    });

    it('a restored refusal shows as before the restart, and never over a newer one', () => {
      const t = tracker();
      t.restoreRefusal({ sessionId: 'a', at: T0 - H, resetsAt: T0 + H });
      expect(t.state().refused).toEqual([{ sessionId: 'a', at: T0 - H, resetsAt: T0 + H }]);
      t.noteRefusal('b');
      t.restoreRefusal({ sessionId: 'b', at: T0 - H });
      expect(t.state().refused[1]).toEqual({ sessionId: 'b', at: T0 });
    });
  });

  it('a usage reading keeps the event status of the same window, and drops it after a reset', async () => {
    const t = tracker();
    const reset = T0 + 3_600_000;
    t.observeEvent('a', { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset });
    now += USAGE_READ_INTERVAL_MS;
    await t.refresh(async () => ({
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: 100, resets_at: new Date(reset).toISOString() } },
    }));
    expect(t.state().windows[0]).toMatchObject({
      status: 'rejected',
      utilization: 100,
      source: 'usage',
    });
    now += USAGE_READ_INTERVAL_MS;
    await t.refresh(async () => ({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 3, resets_at: new Date(reset + 5 * 3_600_000).toISOString() },
      },
    }));
    expect(t.state().windows[0]!.status).toBeUndefined();
  });

  it('reads usage at most once a minute and only with a running session', async () => {
    const t = tracker();
    const read = vi.fn(async () => ({ rate_limits_available: true, rate_limits: {} }));
    await t.refresh(undefined);
    await t.refresh(read);
    await t.refresh(read);
    expect(read).toHaveBeenCalledTimes(1);
    now += USAGE_READ_INTERVAL_MS - 1;
    await t.refresh(read);
    expect(read).toHaveBeenCalledTimes(1);
    now += 1;
    await t.refresh(read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps the reading fresh by itself: after every turn, and every few minutes while a chat runs', async () => {
    vi.useFakeTimers();
    const t = tracker();
    const read = vi.fn(async () => ({
      rate_limits_available: true,
      rate_limits: { five_hour: { utilization: read.mock.calls.length * 10 } },
    }));
    let running: typeof read | undefined = undefined;
    t.autoRefresh(() => running);

    // No chat runs: nothing to ask, and no process is started for it.
    now += USAGE_AUTO_READ_MS;
    await vi.advanceTimersByTimeAsync(USAGE_AUTO_READ_MS);
    t.turnEnded('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(read).not.toHaveBeenCalled();

    running = read;
    t.turnEnded('a');
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(t.state().windows[0]).toMatchObject({ key: 'five_hour', utilization: 10 });

    now += USAGE_AUTO_READ_MS;
    await vi.advanceTimersByTimeAsync(USAGE_AUTO_READ_MS);
    expect(read).toHaveBeenCalledTimes(2);
    expect(emitted.at(-1)?.windows[0]).toMatchObject({ utilization: 20 });

    t.dispose();
    now += USAGE_AUTO_READ_MS;
    await vi.advanceTimersByTimeAsync(USAGE_AUTO_READ_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a failing, odd or hanging reading falls back silently (logged)', async () => {
    const t = tracker();
    t.observeEvent('a', { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.5 });
    const before = t.state();
    await t.refresh(async () => {
      throw new Error('Unknown control request');
    });
    now += USAGE_READ_INTERVAL_MS;
    await t.refresh(async () => 'nope');
    vi.useFakeTimers();
    now += USAGE_READ_INTERVAL_MS;
    const hanging = t.refresh(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(USAGE_READ_TIMEOUT_MS);
    await hanging;
    expect(t.state()).toEqual(before);
    expect(errors).toEqual([
      'usage reading failed: Unknown control request',
      'usage reading had an unexpected shape',
      'usage reading failed: the usage reading timed out',
    ]);
  });

  it('works without a database', () => {
    const t = new UsageTracker({
      now: () => now,
      emit: () => {},
      timers: realTimers,
      onError: () => {},
    });
    t.observeEvent('a', { status: 'allowed', rateLimitType: 'five_hour' });
    expect(t.state().windows).toHaveLength(1);
  });

  describe('account', () => {
    const login = (email: string, plan = 'max') => ({ kind: 'login' as const, email, plan });

    it('the first account keeps the windows and is reported in state()', () => {
      const t = tracker();
      t.observeEvent('a', { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4 });
      emitted = [];
      t.noteAccount(login('me@example.com'));
      expect(t.state().account).toEqual(login('me@example.com'));
      expect(t.state().windows).toHaveLength(1);
      expect(emitted).toHaveLength(1);
    });

    it('a different email drops the windows but keeps refusals', () => {
      const t = tracker();
      t.noteAccount(login('me@example.com'));
      t.observeEvent('a', { status: 'rejected', rateLimitType: 'five_hour' });
      expect(t.state().windows).toHaveLength(1);
      emitted = [];
      t.noteAccount(login('other@example.com'));
      expect(t.state().windows).toEqual([]);
      expect(t.state().refused.map((r) => r.sessionId)).toEqual(['a']);
      expect(t.state().account?.email).toBe('other@example.com');
      expect(emitted).toHaveLength(1);
      expect(tracker().state().windows).toEqual([]); // the stored rows are gone too
    });

    it('the same email in another case keeps everything and only moves the plan', () => {
      const t = tracker();
      t.noteAccount(login('Me@Example.com', 'pro'));
      t.observeEvent('a', { status: 'allowed', rateLimitType: 'five_hour' });
      t.noteAccount(login('me@example.com', 'max'));
      expect(t.state().windows).toHaveLength(1);
      expect(t.state().account).toMatchObject({ kind: 'login', plan: 'max' });
    });

    it('the same login answered without a plan keeps the known plan', () => {
      const t = tracker();
      t.noteAccount(login('me@example.com', 'max'));
      emitted = [];
      t.noteAccount({ kind: 'login', email: 'me@example.com' });
      expect(t.state().account).toEqual(login('me@example.com', 'max'));
      expect(emitted).toEqual([]);
      expect(tracker().state().account).toEqual(login('me@example.com', 'max'));
    });

    it('a new login without a plan has no plan key at all', () => {
      const t = tracker();
      t.noteAccount({ kind: 'login', email: 'me@example.com' });
      expect('plan' in t.state().account!).toBe(false);
    });

    it('the account survives a restart', () => {
      tracker().noteAccount(login('me@example.com'));
      expect(tracker().state().account).toEqual(login('me@example.com'));
    });

    it('coming back as another email drops the windows even after an email-less step', () => {
      for (const between of [{ kind: 'apiKey' as const }, { kind: 'login' as const }]) {
        db.close();
        db = openDb(':memory:');
        const t = tracker();
        t.noteAccount(login('a@example.com'));
        t.observeEvent('x', { status: 'allowed', rateLimitType: 'five_hour' });
        t.noteAccount(between);
        expect(t.state().windows).toHaveLength(1);
        t.noteAccount(login('b@example.com'));
        expect(t.state().windows).toEqual([]);
        expect(tracker().state().windows).toEqual([]);
      }
    });

    it('coming back as the same email after an API key keeps the windows', () => {
      const t = tracker();
      t.noteAccount(login('a@example.com'));
      t.observeEvent('x', { status: 'allowed', rateLimitType: 'five_hour' });
      t.noteAccount({ kind: 'apiKey' });
      t.noteAccount(login('A@example.com'));
      expect(t.state().windows).toHaveLength(1);
    });

    it('remembers whose windows they are across a restart', () => {
      const t = tracker();
      t.noteAccount(login('a@example.com'));
      t.observeEvent('x', { status: 'allowed', rateLimitType: 'five_hour' });
      t.noteAccount({ kind: 'apiKey' });
      const again = tracker();
      again.noteAccount(login('b@example.com'));
      expect(again.state().windows).toEqual([]);
    });

    it('a new email forgets the old plan facts', async () => {
      const t = tracker();
      t.noteAccount(login('a@example.com'));
      await t.refresh(async () => ({
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: 3, resets_at: '2026-10-31T15:00:00Z' } },
      }));
      expect(t.state().subscriptionType).toBe('max');
      t.noteAccount(login('b@example.com', 'pro'));
      expect(t.state().subscriptionType).toBeUndefined();
      expect(t.state().rateLimitsAvailable).toBeUndefined();
    });

    it('the same account and plan publishes nothing', () => {
      const t = tracker();
      t.noteAccount(login('a@example.com'));
      emitted = [];
      t.noteAccount(login('A@example.com'));
      expect(emitted).toEqual([]);
    });
  });
});
