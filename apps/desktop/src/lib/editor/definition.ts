/**
 * Go to definition in the editor (spec "Go to definition", App): F12 asks
 * for the definition at the cursor; Ctrl+click (⌘-click on macOS) puts the
 * cursor on the name clicked and asks for it there, the name underlined while
 * the key is held over it; Alt+←/→ (Ctrl+- and Ctrl+Shift+- on macOS) go back
 * and forward. Alt+click still adds a cursor (`vscodeKeys`). Without a
 * handler (the phone, no chat) none of it is taken.
 */
import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view';
import type { Platform } from '../shortcuts';
import { definitionKeyOf } from './definition-keys';

export type DefinitionHandlers = {
  /** The definition of the name at a 1-based line and column. */
  definition?: (line: number, column: number) => void;
  back?: () => void;
  forward?: () => void;
};

const setLink = StateEffect.define<{ from: number; to: number } | null>();
const linkMark = Decoration.mark({ class: 'cm-definition-link' });

/** The underlined name while the modifier is held over it. */
const linkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setLink)) {
        return e.value
          ? Decoration.set([linkMark.range(e.value.from, e.value.to)])
          : Decoration.none;
      }
    }
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const linkTheme = EditorView.baseTheme({
  '.cm-definition-link': { textDecoration: 'underline', cursor: 'pointer' },
});

export const definitionKeys = (
  handlers: () => DefinitionHandlers,
  platform: Platform,
): Extension => {
  const modOf = (e: MouseEvent | KeyboardEvent): boolean =>
    platform === 'mac' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  const lineColumn = (view: EditorView, pos: number): [number, number] => {
    const line = view.state.doc.lineAt(pos);
    return [line.number, pos - line.from + 1];
  };
  const shown = (view: EditorView): boolean => view.state.field(linkField).size > 0;
  const clear = (view: EditorView): void => {
    if (shown(view)) view.dispatch({ effects: setLink.of(null) });
  };
  /** The name at the pointer, underlined while the modifier is held; else nothing. */
  const hover = (view: EditorView, e: MouseEvent): void => {
    const pos =
      handlers().definition && modOf(e) && !e.altKey && !e.shiftKey
        ? view.posAtCoords({ x: e.clientX, y: e.clientY })
        : null;
    const word = pos === null ? null : view.state.wordAt(pos);
    const now = view.state.field(linkField);
    let same = false;
    if (word)
      now.between(word.from, word.to, (f, t) => void (same = f === word.from && t === word.to));
    if (same) return;
    if (word) view.dispatch({ effects: setLink.of({ from: word.from, to: word.to }) });
    else clear(view);
  };
  return [
    linkField,
    linkTheme,
    EditorView.domEventHandlers({
      keydown: (e, view) => {
        const h = handlers();
        if (!h.definition) return false;
        const which = definitionKeyOf(e, platform);
        const run =
          which === 'definition'
            ? () => h.definition!(...lineColumn(view, view.state.selection.main.head))
            : which === 'back'
              ? h.back
              : which === 'forward'
                ? h.forward
                : undefined;
        if (!run) return false;
        e.preventDefault();
        run();
        return true;
      },
      keyup: (e, view) => {
        if (!modOf(e)) clear(view);
        return false;
      },
      mousemove: (e, view) => {
        hover(view, e);
        return false;
      },
      mouseleave: (_e, view) => {
        clear(view);
        return false;
      },
      mousedown: (e, view) => {
        const h = handlers();
        if (!h.definition || e.button !== 0 || !modOf(e) || e.altKey || e.shiftKey) return false;
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos === null) return false;
        e.preventDefault();
        view.dispatch({ selection: { anchor: pos }, effects: setLink.of(null) });
        h.definition(...lineColumn(view, pos));
        return true;
      },
    }),
    // The key let go anywhere (the focus elsewhere, another window): no underline.
    ViewPlugin.define((view) => {
      const up = (e: KeyboardEvent): void => {
        if (e.key === 'Control' || e.key === 'Meta') clear(view);
      };
      const blur = (): void => clear(view);
      window.addEventListener('keyup', up);
      window.addEventListener('blur', blur);
      return {
        destroy: () => {
          window.removeEventListener('keyup', up);
          window.removeEventListener('blur', blur);
        },
      };
    }),
  ];
};
