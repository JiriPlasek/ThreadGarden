import { describe, expect, it } from 'vitest';
import { applyStatus, mayList, Raises } from '../../src/lib/state/list-order';
import { summary } from '../layout/harness';

const ids = (items: { sessionId: string }[] | undefined) => items?.map((c) => c.sessionId);

/** a (300), b (200), c (100), in the stable order. */
const list = () => [
  summary('a', { sortAt: 300, lastActivity: 300 }),
  summary('b', { sortAt: 200, lastActivity: 900, status: 'idle', live: true, unread: true }),
  summary('c', { sortAt: 100, lastActivity: 100 }),
];

const active = { kind: 'active' } as const;
const needsYou = { kind: 'needsYou' } as const;
const running = { kind: 'running' } as const;

describe('a chat list taking chat.status', () => {
  it('patches a status change in place, without asking again', () => {
    const r = applyStatus(list(), 1, { status: 'working' }, active);
    expect(r.refetch).toBe(false);
    expect(ids(r.items)).toEqual(['a', 'b', 'c']);
    // Working: no longer "Your turn", as the service would say.
    expect(r.items?.[1]).toMatchObject({ status: 'working', unread: false, sortAt: 200 });
  });

  it('moves a chat up to its new sortAt, never down', () => {
    const up = applyStatus(list(), 2, { status: 'working', sortAt: 250 }, active);
    expect(up.refetch).toBe(false);
    expect(ids(up.items)).toEqual(['a', 'c', 'b']);
    const top = applyStatus(list(), 2, { status: 'working', sortAt: 400 }, active);
    expect(ids(top.items)).toEqual(['c', 'a', 'b']);
    // Its time shows at least that activity; a newer one stays.
    expect(top.items?.[0]).toMatchObject({ sortAt: 400, lastActivity: 400 });
    const b = applyStatus(list(), 1, { status: 'idle', sortAt: 250 }, active).items?.[1];
    expect(b).toMatchObject({ sortAt: 250, lastActivity: 900 });
    const stale = applyStatus(list(), 0, { status: 'history', sortAt: 50 }, active);
    expect(stale).toEqual({ refetch: false });
  });

  it('ignores what changes nothing shown', () => {
    expect(applyStatus(list(), 1, { status: 'idle', sortAt: 150 }, active)).toEqual({
      refetch: false,
    });
  });

  it('checks a chat not loaded only when it rose into view, and not in a query', () => {
    const rose = { refetch: false, check: true };
    const none = { refetch: false };
    expect(applyStatus(list(), -1, { status: 'working', sortAt: 500 }, active)).toEqual(rose);
    expect(applyStatus([], -1, { status: 'working', sortAt: 1 }, active)).toEqual(rose);
    // Below the loaded ones, or no rise at all (a streaming chat's header updates).
    expect(applyStatus(list(), -1, { status: 'working', sortAt: 50 }, active)).toEqual(none);
    expect(applyStatus(list(), -1, { status: 'working' }, active)).toEqual(none);
    expect(applyStatus([], -1, { status: 'working' }, active)).toEqual(none);
    // A query's results take a chat in by its text, not because it rose.
    expect(applyStatus(list(), -1, { status: 'working', sortAt: 500 }, active, true)).toEqual(none);
  });

  it('knows which places can list a chat', () => {
    const inP1 = { projectId: 'p1', bucket: 'active' } as const;
    const held = { projectId: 'p1', bucket: 'onHold' } as const;
    expect(mayList(active, inP1)).toBe(true);
    expect(mayList(active, held)).toBe(false);
    expect(mayList({ kind: 'onHold' }, held)).toBe(true);
    expect(mayList({ kind: 'project', projectId: 'p2' }, inP1)).toBe(false);
    expect(mayList({ kind: 'project', projectId: 'p1' }, held)).toBe(false);
    expect(mayList({ kind: 'project', projectId: 'p1', include: ['onHold'] }, held)).toBe(true);
    // A hidden project's chats are left out of the bucket places, not of the project.
    const hidden = new Set(['p1']);
    expect(mayList(active, inP1, hidden)).toBe(false);
    expect(mayList({ kind: 'project', projectId: 'p1' }, inP1, hidden)).toBe(true);
  });

  it('asks again in Needs you and Running only when a chat enters or changes there', () => {
    // A chat elsewhere streams: its header updates ask nothing.
    expect(applyStatus(list(), -1, { status: 'working' }, needsYou)).toEqual({ refetch: false });
    expect(applyStatus(list(), -1, { status: 'idle' }, running)).toEqual({ refetch: false });
    // It starts waiting, or working.
    expect(applyStatus(list(), -1, { status: 'needsYou' }, needsYou).refetch).toBe(true);
    expect(applyStatus(list(), -1, { status: 'working' }, running).refetch).toBe(true);
    // A listed one changes, or only its header does.
    expect(applyStatus(list(), 1, { status: 'needsYou' }, needsYou).refetch).toBe(true);
    expect(applyStatus(list(), 1, { status: 'idle' }, needsYou)).toEqual({ refetch: false });
  });

  it('asks again for chats of a service that predates sortAt', () => {
    const old = [summary('x', { lastActivity: 10 }), summary('y', { lastActivity: 5 })];
    const r = applyStatus(old, 1, { status: 'working' }, active);
    expect(r.refetch).toBe(true);
    expect(r.items?.[1]?.status).toBe('working');
  });
});

describe('rises heard while a reload is in flight', () => {
  it('apply to its answer, then are forgotten', () => {
    const raises = new Raises();
    raises.note('old', 999, 1); // before reload 2 began: its answer has it
    raises.note('c', 350, 2);
    const key = (c: { sessionId: string }) => c.sessionId;
    const answer = raises.apply(list(), key, 2);
    expect(ids(answer)).toEqual(['c', 'a', 'b']);
    expect(answer[0]).toMatchObject({ sortAt: 350, lastActivity: 350 });
    // Already in an answer: no change, and the next reload starts afresh.
    expect(ids(raises.apply(list(), key, 3))).toEqual(['a', 'b', 'c']);
  });
});
