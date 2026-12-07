import type { UsageAccount, UsageWindow } from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { groupUsage, type UsageMachine } from '../../src/lib/usage/accounts';
import { chipFigure, chipSpoken, chipTone, usageChips } from '../../src/lib/usage/chips';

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
