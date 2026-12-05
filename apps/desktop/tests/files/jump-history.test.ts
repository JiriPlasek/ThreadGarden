import { describe, expect, it } from 'vitest';
import { JUMPS_MAX, JumpHistory } from '../../src/lib/files/jump-history';
import { definitionKeyOf, nameAt } from '../../src/lib/editor/definition-keys';

const at = (path: string, line = 1, column = 1) => ({ path, line, column });
const key = (code: string, mods: Partial<KeyboardEventInit> = {}) =>
  new KeyboardEvent('keydown', { code, key: code, ...mods });

describe('JumpHistory', () => {
  it('back returns to where the jump started, forward to where it went', () => {
    const h = new JumpHistory();
    h.jumped(at('a.ts', 3, 5));
    expect(h.back(at('b.ts', 10, 2))).toEqual(at('a.ts', 3, 5));
    expect(h.back(at('a.ts', 3, 5))).toBeNull();
    expect(h.forward(at('a.ts', 3, 5))).toEqual(at('b.ts', 10, 2));
    expect(h.forward(at('b.ts', 10, 2))).toBeNull();
    expect(h.back(at('b.ts', 10, 2))).toEqual(at('a.ts', 3, 5));
  });

  it('a new jump drops the way forward', () => {
    const h = new JumpHistory();
    h.jumped(at('a.ts'));
    h.back(at('b.ts'));
    h.jumped(at('a.ts', 2));
    expect(h.forward(at('c.ts'))).toBeNull();
    expect(h.back(at('c.ts'))).toEqual(at('a.ts', 2));
  });

  it(`keeps the last ${JUMPS_MAX}`, () => {
    const h = new JumpHistory();
    for (let i = 1; i <= JUMPS_MAX + 5; i++) h.jumped(at('a.ts', i));
    let n = 0;
    while (h.back(at('x.ts'))) n++;
    expect(n).toBe(JUMPS_MAX);
  });
});

describe('definitionKeyOf', () => {
  it('F12, and back and forward on Alt+←/→ (Windows and Linux)', () => {
    expect(definitionKeyOf(key('F12'), 'other')).toBe('definition');
    expect(definitionKeyOf(key('F12', { ctrlKey: true }), 'other')).toBeNull();
    expect(definitionKeyOf(key('ArrowLeft', { altKey: true }), 'other')).toBe('back');
    expect(definitionKeyOf(key('ArrowRight', { altKey: true }), 'other')).toBe('forward');
    expect(definitionKeyOf(key('Minus', { ctrlKey: true }), 'other')).toBeNull();
  });

  it('macOS: Ctrl+- and Ctrl+Shift+-, as VS Code', () => {
    expect(definitionKeyOf(key('F12'), 'mac')).toBe('definition');
    expect(definitionKeyOf(key('Minus', { ctrlKey: true }), 'mac')).toBe('back');
    expect(definitionKeyOf(key('Minus', { ctrlKey: true, shiftKey: true }), 'mac')).toBe('forward');
    expect(definitionKeyOf(key('ArrowLeft', { altKey: true }), 'mac')).toBeNull();
  });
});

describe('nameAt', () => {
  it('the name at a 1-based line and column, or just before it', () => {
    const text = 'const a = 1;\nfoo(barBaz);\n';
    expect(nameAt(text, 2, 5)).toBe('barBaz');
    expect(nameAt(text, 2, 11)).toBe('barBaz');
    expect(nameAt(text, 1, 7)).toBe('a');
    expect(nameAt(text, 1, 10)).toBeNull();
  });
});
