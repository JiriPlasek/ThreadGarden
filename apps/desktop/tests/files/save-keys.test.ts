/**
 * The editor's save and format keys: Ctrl/Cmd+S, Shift+Alt+F, and Ctrl/Cmd+K
 * then S (save without formatting), where Ctrl/Cmd+K otherwise stays the
 * quick switcher: it waits up to a second for S.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHORD_WAIT_MS, createSaveKeys } from '../../src/lib/editor/save-keys';

const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

const setup = (mac = false) => {
  const actions = {
    save: vi.fn(),
    saveUnformatted: vi.fn(),
    format: vi.fn(),
    openSwitcher: vi.fn(),
  };
  return { actions, keys: createSaveKeys(actions, { mac }) };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('save keys', () => {
  it('Ctrl+S saves; Shift+Alt+F formats; by physical key', () => {
    const { actions, keys } = setup();
    expect(keys.keydown(key({ key: 's', code: 'KeyS', ctrlKey: true }))).toBe(true);
    expect(actions.save).toHaveBeenCalledTimes(1);
    // Alt changes the character on some layouts and on macOS: the key's place counts.
    expect(keys.keydown(key({ key: 'Ï', code: 'KeyF', shiftKey: true, altKey: true }))).toBe(true);
    expect(actions.format).toHaveBeenCalledTimes(1);
    expect(keys.keydown(key({ key: 'f', code: 'KeyF', altKey: true }))).toBe(false);
    expect(keys.keydown(key({ key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true }))).toBe(
      false,
    );
  });

  it('Ctrl+K then S saves once without formatting; the switcher stays shut', () => {
    const { actions, keys } = setup();
    expect(keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true }))).toBe(true);
    // Letting go of Ctrl and pressing it again doesn't end the wait.
    expect(keys.keydown(key({ key: 'Control', code: 'ControlLeft', ctrlKey: true }))).toBe(false);
    expect(keys.keydown(key({ key: 's', code: 'KeyS' }))).toBe(true);
    expect(actions.saveUnformatted).toHaveBeenCalledTimes(1);
    expect(actions.save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CHORD_WAIT_MS * 2);
    expect(actions.openSwitcher).not.toHaveBeenCalled();
    // Once: S alone does nothing afterwards.
    expect(keys.keydown(key({ key: 's', code: 'KeyS' }))).toBe(false);
  });

  it('Ctrl+K then Ctrl+S (Ctrl held) also saves without formatting', () => {
    const { actions, keys } = setup();
    keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true }));
    expect(keys.keydown(key({ key: 's', code: 'KeyS', ctrlKey: true }))).toBe(true);
    expect(actions.saveUnformatted).toHaveBeenCalledTimes(1);
    expect(actions.save).not.toHaveBeenCalled();
  });

  it('Ctrl+K then another key opens the quick switcher, with that letter typed in it', () => {
    const { actions, keys } = setup();
    keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true }));
    expect(keys.keydown(key({ key: 'a', code: 'KeyA' }))).toBe(true);
    expect(actions.openSwitcher).toHaveBeenCalledTimes(1);
    expect(actions.openSwitcher).toHaveBeenLastCalledWith('a');
    // A key that types nothing just opens it.
    keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true }));
    keys.keydown(key({ key: 'ArrowDown', code: 'ArrowDown' }));
    expect(actions.openSwitcher).toHaveBeenLastCalledWith(undefined);
    actions.openSwitcher.mockClear();
    expect(actions.saveUnformatted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CHORD_WAIT_MS * 2);
    expect(actions.openSwitcher).not.toHaveBeenCalled();
  });

  it("Ctrl+K is the letter K, as the window's switcher key reads it (Dvorak and the like)", () => {
    const { actions, keys } = setup();
    // Dvorak: the key in QWERTY's K place types T.
    expect(keys.keydown(key({ key: 't', code: 'KeyK', ctrlKey: true }))).toBe(false);
    expect(keys.keydown(key({ key: 'k', code: 'KeyV', ctrlKey: true }))).toBe(true);
    vi.advanceTimersByTime(CHORD_WAIT_MS);
    expect(actions.openSwitcher).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+K and nothing for a second opens the quick switcher', () => {
    const { actions, keys } = setup();
    keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true }));
    vi.advanceTimersByTime(CHORD_WAIT_MS - 1);
    expect(actions.openSwitcher).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(actions.openSwitcher).toHaveBeenCalledTimes(1);
  });

  it('Esc ends the wait without opening anything; cancel() too', () => {
    const { actions, keys } = setup();
    keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true }));
    expect(keys.keydown(key({ key: 'Escape', code: 'Escape' }))).toBe(true);
    keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true }));
    keys.cancel();
    vi.advanceTimersByTime(CHORD_WAIT_MS * 2);
    expect(actions.openSwitcher).not.toHaveBeenCalled();
  });

  it('macOS uses Cmd: Ctrl+K is the editor’s own there', () => {
    const { actions, keys } = setup(true);
    expect(keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true }))).toBe(false);
    expect(keys.keydown(key({ key: 'k', code: 'KeyK', metaKey: true }))).toBe(true);
    expect(keys.keydown(key({ key: 's', code: 'KeyS', metaKey: true }))).toBe(true);
    expect(actions.saveUnformatted).toHaveBeenCalledTimes(1);
    expect(keys.keydown(key({ key: 's', code: 'KeyS', metaKey: true }))).toBe(true);
    expect(actions.save).toHaveBeenCalledTimes(1);
  });

  it('ignores keys while composing (an IME)', () => {
    const { actions, keys } = setup();
    expect(keys.keydown(key({ key: 'k', code: 'KeyK', ctrlKey: true, isComposing: true }))).toBe(
      false,
    );
    expect(actions.openSwitcher).not.toHaveBeenCalled();
  });
});
