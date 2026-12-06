import { describe, expect, it } from 'vitest';
import { JUMPS_MAX, JumpHistory } from '../../src/lib/files/jump-history';
import { definitionKeyOf, nameAt } from '../../src/lib/editor/definition-keys';

const at = (path: string, line = 1, column = 1) => ({ path, line, column });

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
  const press = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

  it('Windows and Linux: F12, Alt+← and Alt+→; AltGr+← (Ctrl+Alt) is nothing', () => {
    expect(definitionKeyOf(press({ key: 'F12', code: 'F12' }), 'other')).toBe('definition');
    const left = { key: 'ArrowLeft', code: 'ArrowLeft' };
    expect(definitionKeyOf(press({ ...left, altKey: true }), 'other')).toBe('back');
    expect(
      definitionKeyOf(press({ key: 'ArrowRight', code: 'ArrowRight', altKey: true }), 'other'),
    ).toBe('forward');
    expect(definitionKeyOf(press({ ...left, altKey: true, ctrlKey: true }), 'other')).toBeNull();
    expect(definitionKeyOf(press({ key: '-', code: 'Minus', ctrlKey: true }), 'other')).toBeNull();
  });

  it('macOS: Ctrl+- back and Ctrl+Shift+- forward, by the key that types "-"', () => {
    // US layout.
    expect(definitionKeyOf(press({ key: '-', code: 'Minus', ctrlKey: true }), 'mac')).toBe('back');
    expect(
      definitionKeyOf(press({ key: '_', code: 'Minus', ctrlKey: true, shiftKey: true }), 'mac'),
    ).toBe('forward');
    // Czech layout: "-" is right of the full stop (Slash); the Minus key types "=".
    expect(definitionKeyOf(press({ key: '-', code: 'Slash', ctrlKey: true }), 'mac')).toBe('back');
    expect(
      definitionKeyOf(press({ key: '_', code: 'Slash', ctrlKey: true, shiftKey: true }), 'mac'),
    ).toBe('forward');
    expect(definitionKeyOf(press({ key: '=', code: 'Minus', ctrlKey: true }), 'mac')).toBeNull();
    // ⌘- (zoom out), ⌥- and Alt+← (a word left) are not back.
    expect(definitionKeyOf(press({ key: '-', code: 'Minus', metaKey: true }), 'mac')).toBeNull();
    expect(definitionKeyOf(press({ key: '–', code: 'Minus', altKey: true }), 'mac')).toBeNull();
    expect(
      definitionKeyOf(press({ key: 'ArrowLeft', code: 'ArrowLeft', altKey: true }), 'mac'),
    ).toBeNull();
    expect(definitionKeyOf(press({ key: 'F12', code: 'F12' }), 'mac')).toBe('definition');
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

  it('takes astral-plane letters whole, and counts CR and CRLF lines as the editor does', () => {
    expect(nameAt('let 𝒳y = 1', 1, 5)).toBe('𝒳y');
    expect(nameAt('let 𝒳y = 1', 1, 6)).toBe('𝒳y');
    expect(nameAt('a\r\nb\rlet 𝒳 = 1', 3, 5)).toBe('𝒳');
  });
});
