import { describe, expect, it } from 'vitest';
import type { TimelineBlock } from '@threadgarden/protocol';
import { afterEach } from 'vitest';
import {
  MAX_TICKS,
  gapDuration,
  layoutTimeline,
} from '../../src/lib/components/chat/timeline-layout';

const M = 60000;
const block = (
  id: string,
  start: number,
  end: number,
  kind: 'turn' | 'agent' = 'turn',
): TimelineBlock => ({
  id,
  kind,
  startedAt: start,
  endedAt: end,
  title: id,
  outcome: '',
  status: 'completed',
  toolCount: 0,
  agentCount: 0,
});
describe('timeline layout', () => {
  it('keeps short and instantaneous entries readable without covering the next turn or gap', () => {
    const l = layoutTimeline(
      [
        block('short', M, M + 1000),
        block('next', M + 2000, M + 3000),
        block('instant', 60 * M, 60 * M),
      ],
      61 * M,
    );
    expect(l.placed.every((p) => p.height >= 48)).toBe(true);
    expect(l.placed[1]!.y).toBeGreaterThanOrEqual(l.placed[0]!.y + l.placed[0]!.height);
    expect(l.gaps[0]!.y).toBeGreaterThanOrEqual(l.placed[1]!.y + l.placed[1]!.height);
    expect(l.height).toBeGreaterThan(l.placed[2]!.y + l.placed[2]!.height);
  });

  it('aligns clock ticks to conventional local clock intervals', () => {
    const start = new Date(2026, 10, 21, 5, 13).getTime();
    const l = layoutTimeline([block('long', start, start + 180 * M)], start + 200 * M);
    expect(l.ticks.length).toBeGreaterThan(2);
    expect(
      l.ticks.every(
        (t) => new Date(t.at).getMinutes() % 15 === 0 && new Date(t.at).getSeconds() === 0,
      ),
    ).toBe(true);
  });
  it('folds overnight idle time but preserves elapsed height while work is running', () => {
    const l = layoutTimeline(
      [block('first', M, 121 * M), block('next', 1440 * M, 1560 * M)],
      1500 * M,
    );
    expect(l.gaps).toHaveLength(1);
    expect(l.placed.map((b) => b.height)).toEqual([240, 240]);
    expect(l.height).toBeLessThan(700);
  });
  it('does not fold a gap covered by a long-running agent', () => {
    const l = layoutTimeline(
      [
        block('one', M, 11 * M),
        block('agent', M, 1445 * M, 'agent'),
        block('two', 1440 * M, 1450 * M),
      ],
      1500 * M,
    );
    expect(l.gaps).toHaveLength(0);
  });
  it('places overlapping agents in separate lanes and reuses the first free lane', () => {
    const l = layoutTimeline(
      [
        block('one', M, 10 * M, 'agent'),
        block('two', 2 * M, 8 * M, 'agent'),
        block('three', 10 * M, 11 * M, 'agent'),
      ],
      15 * M,
    );
    expect(l.placed.map((b) => b.lane)).toEqual([0, 1, 0]);
    expect(l.lanes).toBe(2);
  });
  it('keeps undated blocks out of the time axis and grows live blocks to now', () => {
    const undated = { ...block('unknown', M, 2 * M), startedAt: undefined, endedAt: undefined };
    const live = { ...block('live', M, 2 * M), status: 'running' as const, endedAt: undefined };
    const l = layoutTimeline([undated, live], 11 * M);
    expect(l.placed).toHaveLength(1);
    expect(l.placed[0]?.height).toBe(56);
    expect(l.nowY).toBeDefined();
  });
  it('hatches the wait between completed turns without counting it as work', () => {
    const l = layoutTimeline([block('one', M, 5 * M), block('two', 15 * M, 20 * M)], 30 * M);
    expect(l.waits).toEqual([
      { start: 5 * M, y: l.placed[0]!.y + l.placed[0]!.height, height: 20, duration: 10 * M },
    ]);
    expect(l.gaps).toHaveLength(0);
  });

  describe('across a daylight-saving change', () => {
    const tz = process.env.TZ;
    afterEach(() => {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    });
    it('keeps every tick on the local hour', () => {
      process.env.TZ = 'Europe/Prague';
      // Clocks go back from 03:00 to 02:00 on 25 October 2026.
      const start = Date.parse('2026-10-24T20:10:00Z');
      const l = layoutTimeline([block('night', start, start + 12 * 60 * M)], start, 0.5);
      expect(l.ticks.length).toBeGreaterThan(3);
      expect(l.ticks.every((t) => new Date(t.at).getMinutes() === 0)).toBe(true);
      const hours = l.ticks.map((t) => new Date(t.at).getHours());
      expect(hours.every((h) => h % 3 === 0 || h === 2)).toBe(true);
      expect(l.ticks.every((t, i) => i === 0 || t.at > l.ticks[i - 1]!.at)).toBe(true);
    });
  });

  it('thins ticks on a long block at a high zoom instead of making tens of thousands', () => {
    const l = layoutTimeline([block('days', M, 3 * 1440 * M)], 0, 256);
    expect(l.ticks.length).toBeLessThanOrEqual(MAX_TICKS);
    expect(l.ticks.length).toBeGreaterThan(100);
  });

  it('finds positions in many folded spans', () => {
    const blocks = Array.from({ length: 2000 }, (_, i) =>
      block(`b${i}`, i * 120 * M, i * 120 * M + 10 * M),
    );
    const l = layoutTimeline(blocks, 0);
    expect(l.gaps).toHaveLength(1999);
    expect(l.placed.every((p, i) => i === 0 || p.y > l.placed[i - 1]!.y)).toBe(true);
    const last = l.placed[1999]!;
    const mid = l.yOf(1999 * 120 * M + 5 * M);
    expect(mid).toBeGreaterThan(last.y);
    expect(mid).toBeLessThan(last.y + last.height);
  });

  it('gives a boundary shared by two spans one tick', () => {
    const ten = new Date(2026, 10, 21, 10, 0).getTime();
    const l = layoutTimeline(
      [block('one', ten - 60 * M, ten), block('two', ten + 45 * M, ten + 105 * M)],
      0,
      2, // hourly ticks: 10:00 ends the first span and starts the second's axis
    );
    const ats = l.ticks.map((t) => t.at);
    expect(new Set(ats).size).toBe(ats.length);
  });
});

describe('idle gap length', () => {
  const elapsed = (ms: number) => `${Math.round(ms / 60_000)} min`;
  it('stays accurate to the hour', () => {
    expect(gapDuration((14 * 24 + 5) * 3_600_000, elapsed)).toBe('14 days 5h');
    expect(gapDuration(14 * 24 * 3_600_000, elapsed)).toBe('2 weeks');
    expect(gapDuration(7 * 24 * 3_600_000, elapsed)).toBe('1 week');
    expect(gapDuration(25 * 3_600_000, elapsed)).toBe('1 day 1h');
    expect(gapDuration(3 * 24 * 3_600_000, elapsed)).toBe('3 days');
    expect(gapDuration(90 * 60_000, elapsed)).toBe('90 min');
  });
});

describe('team timeline layout', () => {
  it('gives each agent of a team its own main column, Claude first, and agents share the lanes', () => {
    const l = layoutTimeline(
      [
        { ...block('codex', 0, 10 * M), provider: 'codex' as const },
        { ...block('claude', 0, 10 * M), provider: 'claude' as const },
        { ...block('helper', M, 2 * M, 'agent'), provider: 'codex' as const },
      ],
      0,
    );
    expect(l.columns).toEqual(['claude', 'codex']);
    const at = (id: string) => l.placed.find((p) => p.block.id === id)!;
    expect([at('claude').column, at('codex').column]).toEqual([0, 1]);
    expect([at('claude').lane, at('codex').lane, at('helper').lane]).toEqual([-1, -1, 0]);
  });

  it('keeps one main column for a chat without a team', () => {
    const l = layoutTimeline([block('a', 0, M)], 0);
    expect(l.columns).toEqual([undefined]);
    expect(l.placed[0]!.column).toBe(0);
  });

  it('only waits for the next message while neither agent of a team works', () => {
    // Claude 0-30, Codex 2-10 (Claude still works when Codex ends), then Claude again at 40.
    const l = layoutTimeline(
      [
        { ...block('claude', 0, 30 * M), provider: 'claude' as const },
        { ...block('codex', 2 * M, 10 * M), provider: 'codex' as const },
        { ...block('again', 40 * M, 41 * M), provider: 'claude' as const },
      ],
      0,
    );
    expect(l.waits.map((w) => [w.start, w.duration])).toEqual([[30 * M, 10 * M]]);
  });
});
