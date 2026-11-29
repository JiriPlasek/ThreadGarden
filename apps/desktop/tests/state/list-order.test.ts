import { describe, expect, it } from 'vitest';
import { applyStatus } from '../../src/lib/state/list-order';
import { summary } from '../layout/harness';

const ids = (items: { sessionId: string }[] | undefined) => items?.map((c) => c.sessionId);

/** a (300), b (200), c (100), in the stable order. */
const list = () => [
  summary('a', { sortAt: 300, lastActivity: 300 }),
  summary('b', { sortAt: 200, lastActivity: 900, status: 'idle', live: true, unread: true }),
  summary('c', { sortAt: 100, lastActivity: 100 }),
];

describe('a chat list taking chat.status', () => {
  it('patches a status change in place, without asking again', () => {
    const r = applyStatus(list(), 1, { status: 'working' }, false);
    expect(r.refetch).toBe(false);
    expect(ids(r.items)).toEqual(['a', 'b', 'c']);
    // Working: no longer "Your turn", as the service would say.
    expect(r.items?.[1]).toMatchObject({ status: 'working', unread: false, sortAt: 200 });
  });

  it('moves a chat up to its new sortAt, never down', () => {
    const up = applyStatus(list(), 2, { status: 'working', sortAt: 250 }, false);
    expect(up.refetch).toBe(false);
    expect(ids(up.items)).toEqual(['a', 'c', 'b']);
    const top = applyStatus(list(), 2, { status: 'working', sortAt: 400 }, false);
    expect(ids(top.items)).toEqual(['c', 'a', 'b']);
    // Its time shows at least that activity; a newer one stays.
    expect(top.items?.[0]).toMatchObject({ sortAt: 400, lastActivity: 400 });
    const b = applyStatus(list(), 1, { status: 'idle', sortAt: 250 }, false).items?.[1];
    expect(b).toMatchObject({ sortAt: 250, lastActivity: 900 });
    const stale = applyStatus(list(), 0, { status: 'history', sortAt: 50 }, false);
    expect(stale).toEqual({ refetch: false });
  });

  it('ignores what changes nothing shown', () => {
    expect(applyStatus(list(), 1, { status: 'idle', sortAt: 150 }, false)).toEqual({
      refetch: false,
    });
  });

  it('asks again for a chat not loaded that moved into view, only then', () => {
    expect(applyStatus(list(), -1, { status: 'working', sortAt: 500 }, false).refetch).toBe(true);
    expect(applyStatus(list(), -1, { status: 'working', sortAt: 50 }, false).refetch).toBe(false);
    expect(applyStatus(list(), -1, { status: 'working' }, false).refetch).toBe(false);
    expect(applyStatus([], -1, { status: 'working', sortAt: 1 }, false).refetch).toBe(true);
  });

  it('asks again where the status decides: Needs you, Running, and older services', () => {
    expect(applyStatus(list(), 1, { status: 'needsYou' }, true).refetch).toBe(true);
    expect(applyStatus(list(), -1, { status: 'needsYou' }, true).refetch).toBe(true);
    const old = [summary('x', { lastActivity: 10 }), summary('y', { lastActivity: 5 })];
    const r = applyStatus(old, 1, { status: 'working' }, false);
    expect(r.refetch).toBe(true);
    expect(r.items?.[1]?.status).toBe('working');
  });
});
