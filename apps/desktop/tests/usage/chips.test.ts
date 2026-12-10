import type { UsageAccount, UsageWindow } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { groupUsage, type UsageMachine } from '../../src/lib/usage/accounts';
import {
  chipFigure,
  chipSpoken,
  chipTone,
  idleChipKeys,
  usageChips,
} from '../../src/lib/usage/chips';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 2, 12, 0);

const win = (key: string, utilization: number, over: Partial<UsageWindow> = {}): UsageWindow => ({
  key,
  utilization,
  resetsAt: NOW + 2 * HOUR,
  observedAt: NOW - 60_000,
  source: 'usage',
  ...over,
});

const machine = (
  machineId: string,
  account: UsageAccount | undefined,
  windows: UsageWindow[],
): UsageMachine => ({
  machineId,
  name: machineId,
  state: { windows, refused: [], ...(account ? { account } : {}) },
  connected: true,
});

const login = (email: string): UsageAccount => ({ email, kind: 'login' });

const chipsOf = (machines: UsageMachine[]) => usageChips(groupUsage(machines), NOW);

describe('the usage chip rules', () => {
  it('an API-key account gives no chip', () => {
    expect(chipsOf([machine('m1', { kind: 'apiKey' }, [win('five_hour', 5)])])).toEqual([]);
  });

  it('a login at 42% of its 5-hour limit reads "5h 42%"', () => {
    const [chip] = chipsOf([machine('m1', login('me@x.cz'), [win('five_hour', 42)])]);
    expect(chip!.codex).toBe(false);
    expect(chipFigure(chip!.windows[0]!, NOW)).toBe('5h 42%');
    expect(chipTone(chip!.windows[0]!, NOW)).toBe('');
  });

  it('a refused 5-hour limit reads "5h Limit reached", in the danger tone', () => {
    const w = win('five_hour', 100, { status: 'rejected' });
    expect(chipFigure(w, NOW)).toBe('5h Limit reached');
    expect(chipTone(w, NOW)).toBe('text-danger-700 dark:text-danger-400');
  });

  it('a warning is in the needs-you tone', () => {
    expect(chipTone(win('five_hour', 85, { status: 'allowed_warning' }), NOW)).toBe(
      'text-needs-you-700 dark:text-needs-you-400',
    );
  });

  it('a window that has reset shows its label only', () => {
    expect(chipFigure(win('five_hour', 42, { resetsAt: NOW }), NOW)).toBe('5h');
  });

  it('a Codex account is marked as Codex', () => {
    const [chip] = chipsOf([
      machine('m1', { ...login('me@x.cz'), runtime: 'codex' }, [win('five_hour', 12)]),
    ]);
    expect(chip!.codex).toBe(true);
  });

  it('the label names the provider first', () => {
    const [chip] = chipsOf([machine('m1', login('me@x.cz'), [win('five_hour', 42)])]);
    expect(chip!.label.startsWith('Usage: Claude ·')).toBe(true);
  });

  it('says each figure in full words', () => {
    expect(chipSpoken(win('five_hour', 42), NOW)).toBe('5-hour limit 42%');
    expect(chipSpoken(win('seven_day', 40), NOW)).toBe('Weekly limit 40%');
    expect(chipSpoken(win('five_hour', 100, { status: 'rejected' }), NOW)).toBe(
      '5-hour limit reached',
    );
    expect(chipSpoken(win('five_hour', 42, { resetsAt: NOW }), NOW)).toBe('5-hour limit has reset');
  });
});

describe('a status seen without a reset time', () => {
  // Codex's refusal says only that a limit refused the turn: no window, no reset
  // time. It may be the 5-hour limit or the weekly one.
  const refusal = (seenAgo: number): UsageWindow => ({
    key: 'current',
    status: 'rejected',
    observedAt: NOW - seenAgo,
    source: 'event',
  });
  const codexLogin: UsageAccount = { email: 'me@x.cz', kind: 'login', runtime: 'codex' };
  const chipOf = (windows: UsageWindow[]) =>
    chipsOf([machine('m1', codexLogin, windows)]).find((c) => c.codex)!;

  it('holds, however long ago it was seen, while no reading came after it', () => {
    for (const ago of [HOUR, 6 * HOUR, 9 * 24 * HOUR]) {
      expect(chipFigure(refusal(ago), NOW)).toBe('5h Limit reached');
      expect(chipTone(refusal(ago), NOW)).toContain('danger');
      expect(chipSpoken(refusal(ago), NOW)).not.toMatch(/has reset/);
    }
    // An older reading says nothing about it either.
    const chip = chipOf([refusal(HOUR), win('seven_day', 10, { observedAt: NOW - 2 * HOUR })]);
    expect(chip.windows[0]!.key).toBe('current');
    expect(chipTone(chip.windows[0]!, NOW)).toContain('danger');
  });

  it('a newer usage reading replaces it: the chip leads with that, and nothing "has reset"', () => {
    // A red chip stayed 9 days on a real install: the readings after it never named `current`.
    const chip = chipOf([
      refusal(9 * 24 * HOUR),
      win('seven_day', 10, { observedAt: NOW - 8 * 24 * HOUR }),
    ]);
    expect(chip.windows.map((w) => w.key)).toEqual(['seven_day']);
    expect(chipTone(chip.windows[0]!, NOW)).toBe('');
    expect(chip.title).not.toMatch(/current|has reset|limit reached/i);
  });

  it('a newer event is no reading: it does not replace it', () => {
    const chip = chipOf([
      refusal(HOUR),
      win('seven_day', 10, { observedAt: NOW - 60_000, source: 'event' }),
    ]);
    expect(chip.windows[0]!.key).toBe('current');
  });

  it('a weekly one lapses a week after it was seen', () => {
    const week = (ago: number): UsageWindow => ({
      ...refusal(ago),
      key: 'seven_day',
      utilization: 100,
    });
    expect(chipFigure(week(6 * 24 * HOUR), NOW)).toBe('Week 100%');
    expect(chipFigure(week(7 * 24 * HOUR), NOW)).toBe('Week');
    expect(chipTone(week(7 * 24 * HOUR), NOW)).toBe('');
  });
});

describe('idle accounts ("Nudge me to use unused agents")', () => {
  const CLAUDE_CHAT = '7c0b6f2e-0000-4000-8000-000000000001';
  const CODEX_CHAT = 'codex-00000000-0000-4000-8000-000000000001';
  const agent = (
    sessionId: string,
    status: 'working' | 'idle' | 'needsYou',
    over: {
      machineId?: string;
      runningTasks?: number;
      backgroundAgents?: number;
      loop?: boolean;
    } = {},
  ) => ({ sessionId, status, machineId: 'm1', ...over });
  const codexLogin: UsageAccount = { email: 'me@x.cz', kind: 'login', runtime: 'codex' };
  const entries = (windows: UsageWindow[] = [win('five_hour', 42)]) =>
    groupUsage([
      machine('m1', login('me@x.cz'), windows),
      machine('m1', codexLogin, [win('seven_day', 10)]),
    ]);
  const idle = (agents: ReturnType<typeof agent>[], es = entries()) =>
    [...idleChipKeys(es, agents, NOW)].sort();

  it('an account with usage left and nothing working is idle', () => {
    expect(idle([])).toEqual(['codex:email:me@x.cz', 'email:me@x.cz']);
  });

  it("a working chat keeps its own provider's account busy, not the other", () => {
    expect(idle([agent(CODEX_CHAT, 'working')])).toEqual(['email:me@x.cz']);
    expect(idle([agent(CLAUDE_CHAT, 'working')])).toEqual(['codex:email:me@x.cz']);
  });

  it('background agents count as work; a chat waiting on you or idle does not', () => {
    expect(idle([agent(CLAUDE_CHAT, 'idle', { runningTasks: 1, backgroundAgents: 1 })])).toEqual([
      'codex:email:me@x.cz',
    ]);
    expect(idle([agent(CLAUDE_CHAT, 'needsYou'), agent(CODEX_CHAT, 'idle')])).toHaveLength(2);
  });

  it('a dev server (a background shell or a `!` command) is not work', () => {
    expect(idle([agent(CLAUDE_CHAT, 'idle', { runningTasks: 2 })])).toHaveLength(2);
  });

  it("another machine's chat does not count for this machine's account", () => {
    expect(idle([agent(CLAUDE_CHAT, 'working', { machineId: 'm2' })])).toHaveLength(2);
  });

  it('a refused or used-up figure is not idle, until its window resets', () => {
    expect(idle([], entries([win('five_hour', 80, { status: 'rejected' })]))).toEqual([
      'codex:email:me@x.cz',
    ]);
    expect(idle([], entries([win('seven_day', 100)]))).toEqual(['codex:email:me@x.cz']);
    expect(idle([], entries([win('seven_day', 100, { resetsAt: NOW - 1 })]))).toHaveLength(2);
  });

  it('a chat waiting on its /loop keeps its account from the nudge', () => {
    expect(idle([agent(CLAUDE_CHAT, 'idle', { loop: true })])).toEqual(['codex:email:me@x.cz']);
  });

  it('a chat that continues once the limit resets keeps its account from the nudge, also past the reset', () => {
    // The limit has reset; the chat's message goes out shortly, or once other chats are done.
    const waiting = [{ machineId: 'm1', sessionId: CODEX_CHAT }];
    expect([...idleChipKeys(entries(), [], NOW, waiting)]).toEqual(['email:me@x.cz']);
    // Another machine's waiting chat is that machine's.
    expect([
      ...idleChipKeys(entries(), [], NOW, [{ ...waiting[0]!, machineId: 'm2' }]),
    ]).toHaveLength(2);
  });

  it('a refusal that holds keeps its account from the nudge, also before any reading', () => {
    const refused = (r: { at: number; resetsAt?: number }, windows = [win('five_hour', 42)]) =>
      groupUsage([
        {
          ...machine('m1', codexLogin, windows),
          state: { windows, refused: [{ sessionId: CODEX_CHAT, ...r }], account: codexLogin },
        },
      ]);
    // Right after it: the only sign is the chat's refusal (and Codex's bare `current`).
    expect(idle([], refused({ at: NOW - 1_000 }))).toEqual([]);
    expect(
      idle(
        [],
        refused({ at: NOW - 1_000 }, [
          win('five_hour', 42),
          { key: 'current', status: 'rejected', observedAt: NOW - 1_000, source: 'event' },
        ]),
      ),
    ).toEqual([]);
    expect(idle([], refused({ at: NOW - 1_000, resetsAt: NOW + HOUR }))).toEqual([]);
    // It ends at its reset, or with a newer reading when it has no reset time.
    expect(idle([], refused({ at: NOW - 2 * HOUR, resetsAt: NOW - 1 }))).toEqual([
      'codex:email:me@x.cz',
    ]);
    expect(idle([], refused({ at: NOW - 2 * HOUR }))).toEqual(['codex:email:me@x.cz']);
  });

  it("one model's used-up limit leaves the account free for the others", () => {
    const opusOut = [
      win('five_hour', 42),
      win('seven_day', 30),
      win('seven_day_opus', 100, { status: 'rejected' }),
      win('model:Opus', 100),
    ];
    expect(idle([], entries(opusOut))).toHaveLength(2);
    // Its refusal was that model's: the others are still free.
    const refused = groupUsage([
      {
        ...machine('m1', login('me@x.cz'), opusOut),
        state: {
          windows: opusOut,
          refused: [{ sessionId: CLAUDE_CHAT, at: NOW - 1_000, resetsAt: NOW + 2 * HOUR }],
          account: login('me@x.cz'),
        },
      },
    ]);
    expect(idle([], refused)).toEqual(['email:me@x.cz']);
  });

  it('an account whose machines are all off is not nudged', () => {
    const off = { ...machine('m1', login('me@x.cz'), [win('five_hour', 5)]), connected: false };
    expect([...idleChipKeys(groupUsage([off]), [], NOW)]).toEqual([]);
  });
});
