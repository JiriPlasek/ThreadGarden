import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EditorView as View } from '@codemirror/view';
import { formatShortcut, shortcut } from '../../src/lib/shortcuts';

/**
 * Add to chat in the real CodeMirror keymap: Alt+K on Windows and Linux, ⌥⌘K on
 * macOS. AltGr+K arrives on Windows as Ctrl+Alt with the letter it types (`ł` on
 * a Czech layout): that must type, not add to the chat.
 */

let EditorView: typeof View;
let addToChatKeymap: typeof import('../../src/lib/editor/add-to-chat-key').addToChatKeymap;

beforeAll(async () => {
  // CodeMirror reads the platform once, when it loads: load it as on Windows.
  Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
  ({ EditorView } = await import('@codemirror/view'));
  ({ addToChatKeymap } = await import('../../src/lib/editor/add-to-chat-key'));
});

const views: View[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

const setup = (mac: boolean) => {
  const run = vi.fn();
  const view = new EditorView({
    doc: 'one\ntwo',
    extensions: addToChatKeymap(() => run, mac),
    parent: document.body,
  });
  views.push(view);
  const press = (init: KeyboardEventInit & { keyCode?: number }): KeyboardEvent => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    if (init.keyCode !== undefined) Object.defineProperty(e, 'keyCode', { value: init.keyCode });
    view.contentDOM.dispatchEvent(e);
    return e;
  };
  return { run, press };
};

describe('Add to chat key, Windows and Linux', () => {
  it('Alt+K adds to the chat and types nothing', () => {
    const { run, press } = setup(false);
    const e = press({ key: 'k', code: 'KeyK', keyCode: 75, altKey: true });
    expect(run).toHaveBeenCalledOnce();
    expect(e.defaultPrevented).toBe(true);
  });

  it('AltGr+K (Ctrl+Alt, typing ł) is left to type', () => {
    const { run, press } = setup(false);
    const e = press({ key: 'ł', code: 'KeyK', keyCode: 75, ctrlKey: true, altKey: true });
    expect(run).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  it('Ctrl+Alt+K on a layout where it types nothing does not add either', () => {
    const { run, press } = setup(false);
    press({ key: 'k', code: 'KeyK', keyCode: 75, ctrlKey: true, altKey: true });
    expect(run).not.toHaveBeenCalled();
  });

  it('Alt+K with no chat to add to still types nothing', () => {
    const view = new EditorView({
      doc: 'x',
      extensions: addToChatKeymap(() => undefined, false),
      parent: document.body,
    });
    views.push(view);
    const e = new KeyboardEvent('keydown', {
      key: 'k',
      code: 'KeyK',
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    view.contentDOM.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
  });
});

describe('Add to chat key, macOS', () => {
  it('⌥⌘K adds to the chat, whatever Option makes of the K', () => {
    const { run, press } = setup(true);
    press({ key: '˚', code: 'KeyK', keyCode: 75, metaKey: true, altKey: true });
    expect(run).toHaveBeenCalledOnce();
  });

  it('Option+K alone types ˚', () => {
    const { run, press } = setup(true);
    const e = press({ key: '˚', code: 'KeyK', keyCode: 75, altKey: true });
    expect(run).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });
});

describe('Add to chat key, as listed', () => {
  it('reads Alt+K on Windows and Linux, ⌥⌘K on macOS', () => {
    const { combos } = shortcut('file-add-to-chat');
    expect(combos.map((c) => formatShortcut(c, 'other'))).toEqual(['Alt+K']);
    expect(combos.map((c) => formatShortcut(c, 'mac'))).toEqual(['⌥⌘K']);
  });
});
