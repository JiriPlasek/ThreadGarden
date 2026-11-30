import { describe, expect, it } from 'vitest';
import { generateCorpus } from '../../src/testing/corpus.js';

/** Each session's message ages relative to `now`: what the lists' sections and order see. */
const ages = (now: number): number[][] => {
  const adapter = generateCorpus({
    sessions: 300,
    projects: 10,
    bigSessionMessages: 0,
    recent: { now, days: 150 },
  });
  return [...adapter.sessions.values()].map((s) =>
    s.messages.map((m) => now - Date.parse((m as unknown as { timestamp: string }).timestamp)),
  );
};

describe('generateCorpus', () => {
  it('dates the mock history the same way whenever and wherever it runs', () => {
    // A Sunday night and a Monday morning: before, the weekday and working-hour weighting
    // read the machine's clock, so how many chats fell in "Last hour" changed with the time
    // the e2e run started (0 one night, 7 the next morning) and broke its section checks.
    const sundayNight = Date.parse('2026-11-29T23:40:00Z');
    const mondayMorning = Date.parse('2026-11-30T09:55:00Z');
    expect(ages(mondayMorning)).toEqual(ages(sundayNight));
  });
});
