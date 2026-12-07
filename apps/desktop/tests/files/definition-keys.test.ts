/** Go to definition in the real editor (CodeMirror in jsdom): F12, Ctrl+click, back and forward. */
import type { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type EditorOptions } from '../../src/lib/editor/editor';
import './real-editor';

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const TEXT = 'const greet = () => 1;\nconsole.log(greet());\n';

const mount = async (o: Partial<EditorOptions> = {}) => {
  const parent = document.createElement('div');
  document.body.append(parent);
  const handle = await createEditor({
    parent,
    path: 'src/a.ts',
    name: 'a.ts',
    text: TEXT,
    base: () => TEXT,
    readOnly: false,
    wrap: false,
    onChange: () => {},
    onSave: () => {},
    onSaveUnformatted: () => {},
    onFormat: () => {},
    onSwitcher: () => {},
    onCursor: () => {},
    ...o,
  });
  const view = EditorView.findFromDOM(parent.querySelector<HTMLElement>('.cm-editor')!)!;
  const content = parent.querySelector<HTMLElement>('.cm-content')!;
  handle.focus();
  const key = (code: string, mods: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', {
      code,
      key: code,
      bubbles: true,
      cancelable: true,
      ...mods,
    });
    content.dispatchEvent(e);
    return e;
  };
  /** A mouse event at document position `pos` (jsdom has no layout: positions are stubbed). */
  const mouse = (type: string, pos: number, mods: MouseEventInit = {}) => {
    vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...mods });
    content.dispatchEvent(e);
    return e;
  };
  const state = () => handle.saveState() as EditorState;
  return { handle, view, content, key, mouse, state };
};

describe('go to definition in the editor', () => {
  it('F12 asks for the definition at the cursor', async () => {
    const onDefinition = vi.fn();
    const e = await mount({ onDefinition });
    e.view.dispatch({ selection: { anchor: 23 + 14 } });
    expect(e.key('F12').defaultPrevented).toBe(true);
    expect(onDefinition).toHaveBeenCalledWith(2, 15);
  });

  it('Ctrl+click puts the cursor there and asks for the definition there', async () => {
    const onDefinition = vi.fn();
    const e = await mount({ onDefinition });
    const down = e.mouse('mousedown', 25, { ctrlKey: true });
    expect(down.defaultPrevented).toBe(true);
    expect(onDefinition).toHaveBeenCalledWith(2, 3);
    expect(e.state().selection.main.head).toBe(25);
  });

  it('underlines the name under the pointer while Ctrl is held', async () => {
    const e = await mount({ onDefinition: vi.fn() });
    e.mouse('mousemove', 6, { ctrlKey: true });
    const link = () => e.content.querySelector('.cm-definition-link');
    expect(link()?.textContent).toBe('greet');
    e.mouse('mousemove', 6);
    expect(link()).toBeNull();
    e.mouse('mousemove', 6, { ctrlKey: true });
    expect(link()).not.toBeNull();
    e.key('Control', { ctrlKey: false });
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control' }));
    expect(link()).toBeNull();
  });

  it('Alt+click is not a definition (it adds a cursor)', async () => {
    const onDefinition = vi.fn();
    const e = await mount({ onDefinition });
    e.view.dispatch({ selection: { anchor: 3 } });
    // CodeMirror's own click handling asks for the side too.
    vi.spyOn(e.view, 'posAndSideAtCoords').mockReturnValue({ pos: 25, assoc: 1 });
    e.mouse('mousedown', 25, { altKey: true, detail: 1 });
    expect(onDefinition).not.toHaveBeenCalled();
    expect(e.state().selection.ranges.map((r) => r.head)).toEqual([3, 25]);
    document.dispatchEvent(new MouseEvent('mouseup', { button: 0 }));
  });

  it('Alt+←/→ go back and forward', async () => {
    const onBack = vi.fn();
    const onForward = vi.fn();
    const e = await mount({ onDefinition: vi.fn(), onBack, onForward });
    expect(e.key('ArrowLeft', { altKey: true }).defaultPrevented).toBe(true);
    expect(onBack).toHaveBeenCalledOnce();
    e.key('ArrowRight', { altKey: true });
    expect(onForward).toHaveBeenCalledOnce();
  });

  it('without go to definition (the phone), F12 and Ctrl+click are left alone', async () => {
    const e = await mount();
    expect(e.key('F12').defaultPrevented).toBe(false);
    e.mouse('mousemove', 6, { ctrlKey: true });
    expect(e.content.querySelector('.cm-definition-link')).toBeNull();
  });

  it('revealAt puts the cursor at a line and column', async () => {
    const e = await mount();
    e.handle.revealAt(2, 13);
    expect(e.state().selection.main.head).toBe(23 + 12);
    expect(e.state().selection.main.empty).toBe(true);
  });
});
