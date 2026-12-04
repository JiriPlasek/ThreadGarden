import { describe, expect, it } from 'vitest';
import { applyManualOrder, moveBefore } from '../../src/lib/state/strip-order';

const chat = (machineId: string, sessionId: string) => ({ machineId, sessionId });
const keys = (items: { machineId: string; sessionId: string }[]) =>
  items.map((c) => `${c.machineId}/${c.sessionId}`);

describe('moveBefore', () => {
  it('moves a key before another, or to the end', () => {
    expect(moveBefore(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'a', 'c']);
    expect(moveBefore(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(moveBefore(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a']);
  });

  it('gives back the same list when nothing moves', () => {
    const list = ['a', 'b', 'c'];
    expect(moveBefore(list, 'a', 'b')).toBe(list);
    expect(moveBefore(list, 'c', null)).toBe(list);
    expect(moveBefore(list, 'b', 'b')).toBe(list);
    expect(moveBefore(list, 'x', 'a')).toBe(list);
    expect(moveBefore(list, 'a', 'x')).toBe(list);
  });
});

describe('applyManualOrder', () => {
  // The automatic order: needs you, working, idle.
  const auto = [chat('pc', 'n1'), chat('pc', 'w1'), chat('wobble', 'w1'), chat('pc', 'i1')];

  it('keeps the automatic order before any drag', () => {
    expect(applyManualOrder(auto, null)).toBe(auto);
  });

  it('puts the dragged order first and the chats it does not know after, in automatic order', () => {
    const shown = applyManualOrder(auto, ['pc/i1', 'wobble/w1', 'pc/gone']);
    expect(keys(shown)).toEqual(['pc/i1', 'wobble/w1', 'pc/n1', 'pc/w1']);
  });

  it('tells machines apart', () => {
    const shown = applyManualOrder(auto, ['wobble/w1', 'pc/w1', 'pc/n1', 'pc/i1']);
    expect(keys(shown)).toEqual(['wobble/w1', 'pc/w1', 'pc/n1', 'pc/i1']);
  });
});
