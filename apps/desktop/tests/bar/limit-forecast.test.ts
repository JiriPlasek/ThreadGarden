import type { UsageAccount, UsageWindow } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { groupUsage, type UsageMachine } from '../../src/lib/usage/accounts';
import {
  forecastAccounts,
  forecastLines,
  forecastWords,
  limitForecast,
  sessionPace,
} from '../../src/lib/usage/limit-forecast';

/** What happens next to a limit of any signed-in account (the bottom bar's Limit forecast). */

const MIN = 60_000;
const HOUR = 60 * MIN;
/** A Wednesday, noon. */
const NOW = new Date(2026, 10, 11, 12, 0).getTime();
/** The 5-hour window began at 10:00. */
const TODAY_15 = new Date(2026, 10, 11, 15, 0).getTime();
/** The weekly one began the Saturday before, 94 of its 168 hours ago. */
const SAT_14 = new Date(2026, 10, 14, 14, 0).getTime();

const win = (key: string, utilization: number, over: Partial<UsageWindow> = {}): UsageWindow => ({
  key,
  utilization,
  resetsAt: key === 'five_hour' ? TODAY_15 : SAT_14,
  observedAt: NOW - MIN,
  source: 'usage',
  ...over,
});
const fiveHour = (utilization: number, over: Partial<UsageWindow> = {}) =>
  win('five_hour', utilization, over);
const week = (utilization: number, over: Partial<UsageWindow> = {}) =>
  win('seven_day', utilization, over);

const claude: UsageAccount = { email: 'me@x.cz', kind: 'login' };
const codex: UsageAccount = { email: 'me@x.cz', kind: 'login', runtime: 'codex' };

type Over = { account?: UsageAccount | null; id?: string; connected?: boolean };
/** A machine and what its service says; `account: null`: not whose usage it is. */
const machine = (
  windows: UsageWindow[],
  { account = claude, id = 'm1', connected = true }: Over = {},
): UsageMachine => ({
  machineId: id,
  name: id,
  state: { windows, refused: [], ...(account ? { account } : {}) },
  connected,
});

const says = (...machines: UsageMachine[]) => limitForecast(groupUsage(machines), NOW);
/** What the item shows, as one text. */
const text = (...machines: UsageMachine[]) => {
  const f = says(...machines);
  if (!f) return null;
  const { words, figure } = forecastWords(f, NOW);
  return `${words} ${figure}`;
};
const lines = (...machines: UsageMachine[]) => forecastLines(groupUsage(machines), NOW);

describe('what it says', () => {
  it('says the first thing to happen', () => {
    // The week is used up for three days, but the 5-hour limit runs out in 40 minutes.
    const f = says(machine([fiveHour(74.9), week(100)]));
    expect(f).toMatchObject({
      key: 'email:me@x.cz',
      codex: false,
      window: { key: 'five_hour' },
      says: { kind: 'runsOut' },
    });
    expect(forecastWords(f!, NOW)).toEqual({
      words: '5h runs out',
      figure: '12:40',
      tone: 'amber',
    });
    // The other way round the reset comes first: the week runs out on Friday.
    expect(text(machine([fiveHour(100), week(70)]))).toBe('5h resets 15:00');
  });

  it('says when a used-up limit resets', () => {
    const f = says(machine([fiveHour(100), week(40)]))!;
    expect(f.says).toEqual({ kind: 'resets', at: TODAY_15 });
    expect(forecastWords(f, NOW)).toEqual({ words: '5h resets', figure: '15:00', tone: 'red' });
    // Refused below 100 % as well, but not once it has reset.
    expect(text(machine([fiveHour(97, { status: 'rejected' })]))).toBe('5h resets 15:00');
    expect(text(machine([fiveHour(100, { status: 'rejected', resetsAt: NOW }), week(40)]))).toBe(
      'Week ends ≈ 71%',
    );
  });

  it('else says where the one heading highest ends', () => {
    const f = says(machine([fiveHour(20), week(40), win('model:fable', 30, { label: 'Fable' })]))!;
    expect(f.window.key).toBe('seven_day');
    expect(forecastWords(f, NOW)).toEqual({
      words: 'Week ends',
      figure: '≈ 71%',
      tone: 'neutral',
    });
    // Over every account, and a model's own weekly limit by its name.
    const other = machine([win('model:fable', 50, { label: 'Fable' })], {
      account: { email: 'team@x.cz', kind: 'login' },
      id: 'm2',
    });
    expect(text(machine([fiveHour(20), week(40)]), other)).toBe('Fable ends ≈ 89%');
    expect(text(machine([fiveHour(20), win('seven_day_opus', 40)]))).toBe('Opus ends ≈ 71%');
  });

  it('looks at every signed-in account', () => {
    const f = says(
      machine([fiveHour(20), week(40)]),
      machine([fiveHour(79.9)], { account: codex }),
    )!;
    expect(f).toMatchObject({ key: 'codex:email:me@x.cz', codex: true });
    expect(forecastWords(f, NOW)).toMatchObject({ words: '5h runs out', figure: '12:30' });
  });

  it('names a day only when it is not today', () => {
    expect(text(machine([week(100)]))).toBe('Week resets Sat 14:00');
    expect(text(machine([week(59.9)]))).toBe('Week runs out Sat 02:55');
    expect(text(machine([fiveHour(100)]))).toBe('5h resets 15:00');
    // Tonight is still today, the small hours are tomorrow.
    const lateNow = new Date(2026, 10, 11, 21, 0).getTime();
    const late = (h: number, m: number) =>
      forecastWords(
        limitForecast(
          groupUsage([
            machine([fiveHour(100, { resetsAt: new Date(2026, 10, 11, h, m).getTime() })]),
          ]),
          lateNow,
        )!,
        lateNow,
      ).figure;
    expect(late(23, 59)).toBe('23:59');
    expect(late(24, 0)).toBe('Thu 00:00');
  });

  it('says nothing while no forecast is known', () => {
    expect(says()).toBeNull();
    expect(says(machine([]))).toBeNull();
    // Not used at all, without its reset time, and only just begun.
    expect(says(machine([week(0)]))).toBeNull();
    expect(says(machine([week(40, { resetsAt: undefined })]))).toBeNull();
    expect(says(machine([week(1, { resetsAt: NOW + 7 * 24 * HOUR - HOUR })]))).toBeNull();
    // Extra usage and a refusal by an unknown limit have no length of their own.
    expect(
      says(
        machine([
          win('extra_usage', 100),
          win('current', 100, { status: 'rejected', resetsAt: TODAY_15 }),
        ]),
      ),
    ).toBeNull();
  });
});

describe('whose limits it looks at', () => {
  it('leaves out accounts whose machines are all off, and API keys', () => {
    const off = machine([fiveHour(100)], { connected: false });
    expect(says(off)).toBeNull();
    expect(says(machine([fiveHour(100)], { account: { kind: 'apiKey' } }))).toBeNull();
    expect(says(machine([fiveHour(100)], { account: { kind: 'provider' } }))).toBeNull();
    // Another machine of the same account is on.
    expect(text(off, machine([week(10)], { id: 'm2' }))).toBe('5h resets 15:00');
    // Its account isn't known (an older service), as on the chips.
    expect(text(machine([fiveHour(100)], { account: null }))).toBe('5h resets 15:00');
  });

  it("names the accounts it counts, for the provider's logo", () => {
    const entries = groupUsage([
      machine([fiveHour(20)]),
      machine([fiveHour(20)], { account: codex }),
      machine([fiveHour(20)], { account: { kind: 'apiKey' }, id: 'm2' }),
      machine([fiveHour(20)], {
        account: { email: 'off@x.cz', kind: 'login' },
        id: 'm3',
        connected: false,
      }),
      // Signed in, but it said nothing of its limits.
      machine([], { account: { email: 'new@x.cz', kind: 'login' }, id: 'm4' }),
    ]);
    expect(forecastAccounts(entries).map((e) => e.key)).toEqual([
      'email:me@x.cz',
      'codex:email:me@x.cz',
    ]);
  });
});

describe('a refused Codex account', () => {
  /** Its service marks every window once one of them refuses. */
  const refused = (five: number, weekly: number) => [
    fiveHour(five, { status: 'rejected' }),
    week(weekly, { status: 'rejected' }),
  ];

  it('has used up only the limit that is full', () => {
    expect(text(machine(refused(20, 100), { account: codex }))).toBe('Week resets Sat 14:00');
    expect(lines(machine(refused(20, 100), { account: codex }))).toEqual([
      '5-hour limit: ends ≈ 50%',
      'Weekly limit: used up, resets Sat 14:00',
    ]);
    // None is full: then there is only what the service says.
    expect(text(machine(refused(20, 99), { account: codex }))).toBe('5h resets 15:00');
    // Claude's say it each for itself.
    expect(text(machine(refused(20, 100)))).toBe('5h resets 15:00');
  });
});

describe('the pace of the 5-hour window', () => {
  it('knows nothing of a 5-hour window in its first 30 minutes', () => {
    const begun = (ago: number) => fiveHour(12, { resetsAt: NOW + 5 * HOUR - ago });
    expect(sessionPace(begun(30 * MIN - 1), NOW)).toEqual({ kind: 'unknown' });
    expect(says(machine([begun(30 * MIN - 1)]))).toBeNull();
    // 12 % in half an hour, and nine such halves to go.
    expect(sessionPace(begun(30 * MIN), NOW)).toEqual({
      kind: 'limit',
      at: expect.closeTo(NOW + 220 * MIN),
    });
    // Another machine's clock is ahead: it hasn't even begun here.
    expect(sessionPace(begun(-MIN), NOW)).toEqual({ kind: 'unknown' });
  });

  it('is the straight line through its use', () => {
    expect(sessionPace(fiveHour(20), NOW)).toEqual({
      kind: 'ends',
      utilization: expect.closeTo(50),
    });
    expect(sessionPace(fiveHour(0), NOW)).toEqual({ kind: 'idle' });
  });

  it('is none for other windows, and none once it is used up or has reset', () => {
    expect(sessionPace(week(20), NOW)).toBeUndefined();
    expect(sessionPace(fiveHour(20, { resetsAt: undefined }), NOW)).toBeUndefined();
    expect(sessionPace(fiveHour(20, { utilization: undefined }), NOW)).toBeUndefined();
    expect(sessionPace(fiveHour(20, { resetsAt: NOW }), NOW)).toBeUndefined();
    expect(sessionPace(fiveHour(100), NOW)).toBeUndefined();
    expect(sessionPace(fiveHour(97, { status: 'rejected' }), NOW)).toBeUndefined();
  });
});

describe('the lines of its hover', () => {
  it('has one for every limit, by its long name', () => {
    expect(
      lines(
        machine([
          win('extra_usage', 100),
          week(59.9),
          fiveHour(100),
          win('model:fable', 40, { label: 'Fable' }),
          win('seven_day_opus', 0),
          win('seven_day_sonnet', 40, { resetsAt: NOW }),
        ]),
      ),
    ).toEqual([
      '5-hour limit: used up, resets at 15:00',
      'Weekly limit: runs out Sat 02:55',
      'Weekly limit · Fable: ends ≈ 71%',
      'Weekly limit · Opus: no use',
      'Weekly limit · Sonnet: has reset',
    ]);
    expect(
      lines(
        machine([
          fiveHour(5, { resetsAt: NOW + 5 * HOUR - MIN }),
          week(100, { resetsAt: undefined }),
          // Its use isn't known (only an event told of it).
          win('seven_day_opus', 0, { utilization: undefined }),
        ]),
      ),
    ).toEqual([
      '5-hour limit: not enough data yet',
      'Weekly limit: used up',
      'Weekly limit · Opus: not enough data yet',
    ]);
    expect(lines(machine([fiveHour(74.9)]))).toEqual(['5-hour limit: runs out at 12:40']);
  });

  it('gives the last 3 hours of a week too, where they are known', () => {
    const ago = (h: number, utilization: number) => ({ at: NOW - h * HOUR, utilization });
    const fast = [ago(4, 26), ago(3.5, 26), ago(2.5, 30), ago(1.5, 35), ago(0.5, 38)];
    expect(lines(machine([week(40, { history: fast })]))).toEqual([
      'Weekly limit: ends ≈ 71% (last 3 h: runs out tomorrow 00:51)',
    ]);
    const flat = [ago(4, 40), ago(3.5, 40), ago(2.5, 40), ago(1.5, 40), ago(0.5, 40)];
    expect(lines(machine([week(40, { history: flat })]))).toEqual([
      'Weekly limit: ends ≈ 71% (last 3 h: no use)',
    ]);
    // Kept, but too little to go by.
    expect(lines(machine([week(40, { history: [] })]))).toEqual(['Weekly limit: ends ≈ 71%']);
  });

  it('names the provider when there are several accounts', () => {
    const mine = machine([week(40)]);
    const theirs = machine([fiveHour(20)], { account: codex });
    expect(lines(mine, theirs)).toEqual([
      'Claude · Weekly limit: ends ≈ 71%',
      'Codex · 5-hour limit: ends ≈ 50%',
    ]);
    // One that is off isn't one of them.
    expect(lines(mine, machine([fiveHour(20)], { account: codex, connected: false }))).toEqual([
      'Weekly limit: ends ≈ 71%',
    ]);
  });
});
