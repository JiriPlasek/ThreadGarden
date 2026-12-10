import { describe, expect, it } from 'vitest';
import { nextCron } from '../../src/chat/cron.js';

/** Local time, as Claude Code reads a cron expression. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  new Date(y, mo - 1, d, h, mi, s).getTime();

describe('nextCron', () => {
  // 2026-12-10 is a Thursday.
  it.each([
    ['* * * * *', at(2026, 12, 10, 9, 0, 30), at(2026, 12, 10, 9, 1)],
    ['*/15 * * * *', at(2026, 12, 10, 9, 1), at(2026, 12, 10, 9, 15)],
    ['7,37 * * * *', at(2026, 12, 10, 9, 7), at(2026, 12, 10, 9, 37)],
    ['0 9 * * *', at(2026, 12, 10, 9, 0), at(2026, 12, 11, 9, 0)],
    ['0 9-17/4 * * *', at(2026, 12, 10, 9, 30), at(2026, 12, 10, 13, 0)],
    ['30 14 1 1 *', at(2026, 12, 10), at(2027, 1, 1, 14, 30)],
    ['0 9 * * 1-5', at(2026, 12, 11, 10), at(2026, 12, 14, 9)],
    ['0 9 * * 7', at(2026, 12, 10), at(2026, 12, 13, 9)],
    ['0 9 * * 0', at(2026, 12, 10), at(2026, 12, 13, 9)],
    ['0 0 29 2 *', at(2026, 12, 10), at(2028, 2, 29)],
  ])('%s', (cron, after, next) => {
    expect(nextCron(cron, after)).toBe(next);
  });

  it('with both a day of the month and a weekday, either matches', () => {
    expect(nextCron('0 9 20 * 6', at(2026, 12, 10))).toBe(at(2026, 12, 12, 9));
    expect(nextCron('0 9 11 * 6', at(2026, 12, 10))).toBe(at(2026, 12, 11, 9));
  });

  it.each(['', '* * * *', '60 * * * *', '* * * * MON', '*/0 * * * *', '5-1 * * * *', '0 0 31 2 *'])(
    'has no answer for "%s"',
    (cron) => {
      expect(nextCron(cron, at(2026, 12, 10))).toBeNull();
    },
  );
});
