import { describe, expect, it } from 'vitest';
import { graphRows, type GraphLine } from '../../src/lib/components/vcs/history-graph';

const c = (sha: string, ...parents: string[]) => ({ sha, parents });

/** A row's lines as `top a→b` / `bottom a→b`, sorted, for short expectations. */
const lines = (l: readonly GraphLine[]): string[] =>
  l.map((x) => `${x.half} ${x.from}→${x.to}`).sort();

describe('the history graph', () => {
  it('draws a straight line for linear history', () => {
    const rows = graphRows([c('c3', 'c2'), c('c2', 'c1'), c('c1')]);
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0]);
    expect(rows.map((r) => r.width)).toEqual([1, 1, 1]);
    expect(lines(rows[0]!.lines)).toEqual(['bottom 0→0']);
    expect(lines(rows[1]!.lines)).toEqual(['bottom 0→0', 'top 0→0']);
    // The root ends the line.
    expect(lines(rows[2]!.lines)).toEqual(['top 0→0']);
    expect(rows.every((r) => !r.merge)).toBe(true);
  });

  it('opens a lane for a merge and joins it at the fork', () => {
    // M merges X into B; both come from A (--topo-order: M, X, B, A).
    const rows = graphRows([c('M', 'B', 'X'), c('X', 'A'), c('B', 'A'), c('A')]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 0]);
    expect(rows[0]!.merge).toBe(true);
    expect(lines(rows[0]!.lines)).toEqual(['bottom 0→0', 'bottom 0→1']);
    expect(lines(rows[1]!.lines)).toEqual(['bottom 0→0', 'bottom 1→1', 'top 0→0', 'top 1→1']);
    expect(lines(rows[2]!.lines)).toEqual(['bottom 0→0', 'bottom 1→1', 'top 0→0', 'top 1→1']);
    // A: both lanes meet in its dot.
    expect(lines(rows[3]!.lines)).toEqual(['top 0→0', 'top 1→0']);
    expect(rows.map((r) => r.width)).toEqual([2, 2, 2, 2]);
  });

  it('keeps two parallel merges in their own lanes', () => {
    // B, X and Y all branch from A; M1 merges X, then M2 merges Y.
    const rows = graphRows([
      c('M2', 'M1', 'Y'),
      c('Y', 'A'),
      c('M1', 'B', 'X'),
      c('X', 'A'),
      c('B', 'A'),
      c('A'),
    ]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 2, 0, 0]);
    expect(lines(rows[2]!.lines)).toEqual([
      'bottom 0→0',
      'bottom 0→2',
      'bottom 1→1',
      'top 0→0',
      'top 1→1',
    ]);
    expect(lines(rows[5]!.lines)).toEqual(['top 0→0', 'top 1→0', 'top 2→0']);
    expect(Math.max(...rows.map((r) => r.width))).toBe(3);
  });

  it('keeps a lane running when a merge joins it on the way', () => {
    // M1's second parent Y already has a lane (from X): that lane runs on past M1.
    const rows = graphRows([
      c('M2', 'M1', 'X'),
      c('X', 'Y'),
      c('M1', 'A', 'Y'),
      c('Y', 'A'),
      c('A'),
    ]);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 1, 0]);
    expect(lines(rows[2]!.lines)).toEqual([
      'bottom 0→0',
      'bottom 0→1',
      'bottom 1→1',
      'top 0→0',
      'top 1→1',
    ]);
    expect(lines(rows[3]!.lines)).toEqual(['bottom 0→0', 'bottom 1→1', 'top 0→0', 'top 1→1']);
    expect(lines(rows[4]!.lines)).toEqual(['top 0→0', 'top 1→0']);
  });

  it('opens a lane for each parent of an octopus merge', () => {
    const rows = graphRows([c('M', 'A', 'B', 'C'), c('C', 'A'), c('B', 'A'), c('A')]);
    expect(rows.map((r) => r.lane)).toEqual([0, 2, 1, 0]);
    expect(lines(rows[0]!.lines)).toEqual(['bottom 0→0', 'bottom 0→1', 'bottom 0→2']);
    expect(lines(rows[1]!.lines)).toEqual([
      'bottom 0→0',
      'bottom 1→1',
      'bottom 2→2',
      'top 0→0',
      'top 1→1',
      'top 2→2',
    ]);
    expect(lines(rows[3]!.lines)).toEqual(['top 0→0', 'top 1→0', 'top 2→0']);
    expect(rows[0]!.merge).toBe(true);
    expect(rows[0]!.width).toBe(3);
  });

  it('carries lanes past the end of a page', () => {
    // The parents of the last commit shown come on the next page.
    const rows = graphRows([c('M', 'B', 'X'), c('X', 'A')]);
    expect(lines(rows[1]!.lines)).toEqual(['bottom 0→0', 'bottom 1→1', 'top 0→0', 'top 1→1']);
  });

  it('draws nothing for no commits', () => {
    expect(graphRows([])).toEqual([]);
  });
});
