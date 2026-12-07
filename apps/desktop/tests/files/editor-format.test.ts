/**
 * The real editor (CodeMirror) for format on save: a formatted text goes in
 * as one undo step, and the save and format keys are the file's, not the
 * window's (Ctrl+K inside the editor waits for S instead of opening the
 * quick switcher at once).
 */
import { undo, undoDepth } from '@codemirror/commands';
import type { EditorState, Transaction } from '@codemirror/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type EditorOptions } from '../../src/lib/editor/editor';

const made: { destroy: () => void }[] = [];
afterEach(() => {
  for (const e of made.splice(0)) e.destroy();
  document.body.innerHTML = '';
});

const editor = async (text: string, o: Partial<EditorOptions> = {}) => {
  const parent = document.createElement('div');
  document.body.append(parent);
  const changes: string[] = [];
  const handle = await createEditor({
    parent,
    path: 'notes.txt',
    name: 'notes.txt',
    text,
    base: () => text,
    readOnly: false,
    wrap: false,
    onChange: (t) => changes.push(t.toString()),
    onSave: vi.fn(),
    onSaveUnformatted: vi.fn(),
    onFormat: vi.fn(),
    onSwitcher: vi.fn(),
    onCursor: () => {},
    ...o,
  });
  made.push(handle);
  const content = parent.querySelector<HTMLElement>('.cm-content')!;
  return { handle, changes, content };
};

describe('the editor and format on save', () => {
  it('a formatted text is one undo step, and reported as an edit', async () => {
    const { handle, changes } = await editor('let a=1\nlet  b=2\nconst c = 3\n');
    handle.replaceAll('let a = 1;\nlet b = 2;\nconst c = 3;\n');
    expect(changes.at(-1)).toBe('let a = 1;\nlet b = 2;\nconst c = 3;\n');
    let state = handle.saveState() as EditorState;
    expect(state.doc.toString()).toBe('let a = 1;\nlet b = 2;\nconst c = 3;\n');
    expect(undoDepth(state)).toBe(1);
    undo({ state, dispatch: (tr: Transaction) => (state = tr.state) });
    expect(state.doc.toString()).toBe('let a=1\nlet  b=2\nconst c = 3\n');
  });

  it('the wait for S after Ctrl+K ends when the focus leaves the editor', async () => {
    vi.useFakeTimers();
    try {
      const onSwitcher = vi.fn();
      const { content } = await editor('x', { onSwitcher });
      content.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true }),
      );
      content.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      vi.advanceTimersByTime(2000);
      expect(onSwitcher).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the same text: no edit at all', async () => {
    const { handle, changes } = await editor('x\n');
    handle.replaceAll('x\n');
    expect(changes).toEqual([]);
    expect(undoDepth(handle.saveState() as EditorState)).toBe(0);
  });

  it('Shift+Alt+F formats, Ctrl+S saves, Ctrl+K S saves unformatted; the window never sees them', async () => {
    vi.useFakeTimers();
    try {
      const onSave = vi.fn();
      const onSaveUnformatted = vi.fn();
      const onFormat = vi.fn();
      const onSwitcher = vi.fn();
      const { content } = await editor('x', { onSave, onSaveUnformatted, onFormat, onSwitcher });
      const windowKeys = vi.fn();
      window.addEventListener('keydown', windowKeys);
      const press = (init: KeyboardEventInit): boolean =>
        content.dispatchEvent(
          new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
        );

      expect(press({ key: 'F', code: 'KeyF', shiftKey: true, altKey: true })).toBe(false);
      expect(onFormat).toHaveBeenCalledTimes(1);
      press({ key: 's', code: 'KeyS', ctrlKey: true });
      expect(onSave).toHaveBeenCalledTimes(1);
      press({ key: 'k', code: 'KeyK', ctrlKey: true });
      press({ key: 's', code: 'KeyS' });
      expect(onSaveUnformatted).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2000);
      expect(onSwitcher).not.toHaveBeenCalled();
      expect(windowKeys).not.toHaveBeenCalled();

      press({ key: 'k', code: 'KeyK', ctrlKey: true });
      vi.advanceTimersByTime(1000);
      expect(onSwitcher).toHaveBeenCalledTimes(1);
      window.removeEventListener('keydown', windowKeys);
    } finally {
      vi.useRealTimers();
    }
  });
});
