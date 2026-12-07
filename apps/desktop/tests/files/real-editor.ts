/**
 * The real editor (CodeMirror) in jsdom, for tests of its keys. jsdom has no
 * layout: text ranges get empty rectangles, which is all CodeMirror's
 * measuring needs to stay quiet.
 */
import type { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { createEditor, type EditorHandle } from '../../src/lib/editor/editor';

const noRects = (): DOMRectList =>
  Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

export type RealEditor = {
  handle: EditorHandle;
  view: EditorView;
  parent: HTMLElement;
  content: HTMLElement;
  state: () => EditorState;
  text: () => string;
  /** The selection as [from, to] pairs. */
  ranges: () => [number, number][];
  /**
   * Presses a key on the editor by its physical code; returns the event (was it
   * taken?). `keyCode`: the Windows virtual-key code, a US layout's by default.
   */
  press: (code: string, mods?: Mods, key?: string, keyCode?: number) => KeyboardEvent;
};

export type Mods = { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean };

/** What a US layout types for a code (enough for the editor's own key names). */
const KEYS: Record<string, string> = {
  Slash: '/',
  BracketLeft: '[',
  BracketRight: ']',
  Enter: 'Enter',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
};
const usKey = (code: string): string =>
  KEYS[code] ?? (code.startsWith('Key') ? code.slice(3).toLowerCase() : code);

/** A US layout's virtual-key code (`keyCode`) for a code. */
const VKS: Record<string, number> = {
  Slash: 191,
  BracketLeft: 219,
  BracketRight: 221,
  Backslash: 220,
  Equal: 187,
  Minus: 189,
  Period: 190,
  Enter: 13,
  ArrowUp: 38,
  ArrowDown: 40,
};
const usVk = (code: string): number =>
  VKS[code] ?? (/^(Key|Digit)[A-Z0-9]$/.test(code) ? code.at(-1)!.charCodeAt(0) : 0);

export const mountEditor = async (
  text: string,
  o: { path?: string; readOnly?: boolean; cursor?: number; anchor?: number } = {},
): Promise<RealEditor> => {
  const parent = document.createElement('div');
  document.body.append(parent);
  const handle = await createEditor({
    parent,
    path: o.path ?? 'src/a.ts',
    name: 'a.ts',
    text,
    base: () => text,
    readOnly: o.readOnly ?? false,
    wrap: false,
    onChange: () => {},
    onSave: () => {},
    onSaveUnformatted: () => {},
    onFormat: () => {},
    onSwitcher: () => {},
    onCursor: () => {},
  });
  const content = parent.querySelector<HTMLElement>('.cm-content')!;
  const state = () => handle.saveState() as EditorState;
  const view = EditorView.findFromDOM(parent.querySelector<HTMLElement>('.cm-editor')!)!;
  if (o.cursor !== undefined) {
    view.dispatch({ selection: { anchor: o.anchor ?? o.cursor, head: o.cursor } });
  }
  handle.focus();
  return {
    handle,
    view,
    parent,
    content,
    state,
    text: () => state().doc.toString(),
    ranges: () => state().selection.ranges.map((r) => [r.from, r.to]),
    press: (code, mods = {}, key = usKey(code), keyCode = usVk(code)) => {
      const e = new KeyboardEvent('keydown', {
        code,
        keyCode,
        key: mods.shift && key.length === 1 ? key.toUpperCase() : key,
        ctrlKey: !!mods.ctrl,
        metaKey: !!mods.meta,
        shiftKey: !!mods.shift,
        altKey: !!mods.alt,
        bubbles: true,
        cancelable: true,
      });
      content.dispatchEvent(e);
      return e;
    },
  };
};
