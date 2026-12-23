import { describe, expect, it } from 'vitest';
import {
  BAR_AT_FIRST,
  BAR_ITEMS,
  isAtFirst,
  listOf,
  parseSetup,
  place,
  show,
  withFigure,
  type BarSetup,
} from '../../src/lib/bar/items';

/** The bottom bar's arrangement: what is stored of it, and how it changes. */

const setup = (over: Partial<BarSetup> = {}): BarSetup => ({ ...BAR_AT_FIRST, ...over });
/** Every item, in the three lists. */
const all = (s: BarSetup): string[] => [...s.left, ...s.right, ...s.hidden].sort();

describe('the arrangement at first', () => {
  it('has the machines on the left and what the strip had on the right', () => {
    expect(BAR_AT_FIRST).toEqual({
      left: ['machines'],
      right: ['updates', 'processes', 'limits', 'stopAll'],
      hidden: [
        'agentCounts',
        'agents',
        'connection',
        'power',
        'git',
        'scheduled',
        'spend',
        'forecast',
      ],
      look: 'figures',
      figures: ['ram', 'cpu', 'disk'],
    });
    expect(all(BAR_AT_FIRST)).toEqual([...BAR_ITEMS].sort());
  });
});

describe('nothing changed', () => {
  it('is known by what it holds, not by which object it is', () => {
    expect(isAtFirst(parseSetup(null))).toBe(true);
    expect(isAtFirst(place(BAR_AT_FIRST, 'limits', 'left', null))).toBe(false);
    expect(isAtFirst(setup({ look: 'bars' }))).toBe(false);
    expect(isAtFirst(withFigure(BAR_AT_FIRST, 'disk', false))).toBe(false);
  });
});

describe('what is stored', () => {
  it.each([null, undefined, 5, 'x', [], {}, { left: 'x', right: 3, hidden: null }])(
    'falls back to the arrangement at first for %j',
    (stored) => expect(parseSetup(stored)).toEqual(BAR_AT_FIRST),
  );

  it('reads back what was stored', () => {
    const s = setup({
      left: ['git', 'machines'],
      right: ['stopAll', 'limits'],
      hidden: [
        'updates',
        'processes',
        'agentCounts',
        'agents',
        'connection',
        'power',
        'scheduled',
        'spend',
        'forecast',
      ],
      look: 'bars',
      figures: ['cpu'],
    });
    expect(parseSetup(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });

  it('checks each part on its own', () => {
    const s = parseSetup({ left: ['machines', 'git'], look: 'pie', figures: 'ram' });
    expect(s.left).toEqual(['machines', 'git']);
    expect(s.look).toBe('figures');
    expect(s.figures).toEqual(['ram', 'cpu', 'disk']);
    expect(s.right).toEqual(BAR_AT_FIRST.right);
  });

  it('ignores items it does not know, and a second mention', () => {
    const s = parseSetup({
      left: ['weather', 'machines', 'machines', 7],
      right: ['limits', 'machines', 'stopAll'],
      hidden: [],
    });
    expect(s.left).toEqual(['machines']);
    expect(s.right.filter((i) => i === 'machines')).toEqual([]);
    expect(all(s)).toEqual([...BAR_ITEMS].sort());
  });

  it('puts an item it was never told about where it is at first', () => {
    const { hidden } = BAR_AT_FIRST;
    // A later version's item, seen by this one as missing: before the first that follows it.
    expect(parseSetup({ left: ['machines'], right: ['limits', 'stopAll'], hidden }).right).toEqual([
      'updates',
      'processes',
      'limits',
      'stopAll',
    ]);
    // Nothing that follows it is there: at the end.
    expect(
      parseSetup({ left: ['machines', 'limits', 'stopAll'], right: ['updates'], hidden }).right,
    ).toEqual(['updates', 'processes']);
  });

  it('takes the chosen figures in their own order, and never none', () => {
    expect(parseSetup({ figures: ['disk', 'ram', 'gpu', 'ram'] }).figures).toEqual(['ram', 'disk']);
    expect(parseSetup({ figures: [] }).figures).toEqual(['ram', 'cpu', 'disk']);
  });
});

describe('moving an item', () => {
  it('goes before another one, or to the end', () => {
    expect(place(BAR_AT_FIRST, 'limits', 'right', 'updates').right).toEqual([
      'limits',
      'updates',
      'processes',
      'stopAll',
    ]);
    expect(place(BAR_AT_FIRST, 'updates', 'right', null).right).toEqual([
      'processes',
      'limits',
      'stopAll',
      'updates',
    ]);
  });

  it('goes to another list, leaving the rest in order', () => {
    const s = place(BAR_AT_FIRST, 'limits', 'left', 'machines');
    expect(s.left).toEqual(['limits', 'machines']);
    expect(s.right).toEqual(['updates', 'processes', 'stopAll']);
    expect(listOf(s, 'limits')).toBe('left');
    expect(all(s)).toEqual([...BAR_ITEMS].sort());
  });

  it('goes to the end when the one before which it goes is not in that list', () => {
    expect(place(BAR_AT_FIRST, 'git', 'left', 'limits').left).toEqual(['machines', 'git']);
  });

  it('changes nothing where the item already is', () => {
    expect(place(BAR_AT_FIRST, 'updates', 'right', 'processes')).toBe(BAR_AT_FIRST);
    expect(place(BAR_AT_FIRST, 'updates', 'right', 'updates')).toBe(BAR_AT_FIRST);
    expect(place(BAR_AT_FIRST, 'stopAll', 'right', null)).toBe(BAR_AT_FIRST);
  });

  it('shows a hidden item at the end of its side', () => {
    const s = show(show(BAR_AT_FIRST, 'connection'), 'git');
    expect(s.left).toEqual(['machines', 'connection']);
    expect(s.right).toEqual(['updates', 'processes', 'limits', 'stopAll', 'git']);
    expect(show(s, 'git')).toBe(s);
  });

  it.each([
    ['machines', 'left'],
    ['agentCounts', 'left'],
    ['agents', 'left'],
    ['connection', 'left'],
    ['power', 'left'],
    ['git', 'right'],
    ['scheduled', 'right'],
    ['spend', 'right'],
    ['forecast', 'right'],
    ['limits', 'right'],
  ] as const)('shows %s again on the %s', (item, side) => {
    expect(listOf(show(place(BAR_AT_FIRST, item, 'hidden', null), item), item)).toBe(side);
  });
});

describe('the figures of a machine', () => {
  it('switches one off and on again, in the same order', () => {
    const without = withFigure(BAR_AT_FIRST, 'ram', false);
    expect(without.figures).toEqual(['cpu', 'disk']);
    expect(withFigure(without, 'ram', true).figures).toEqual(['ram', 'cpu', 'disk']);
  });

  it('keeps the last one', () => {
    const one = setup({ figures: ['cpu'] });
    expect(withFigure(one, 'cpu', false)).toBe(one);
  });
});
