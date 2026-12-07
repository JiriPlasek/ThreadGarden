/**
 * VS Code's keys in the editor (editor groups spec, "VS Code key layer"): the
 * `Editor` group of `shortcuts.ts`, matched on physical keys (`event.code`,
 * as VS Code does), with macOS's own combinations there. On Windows,
 * punctuation keys go by their virtual-key code instead, as VS Code's do
 * there: Ctrl+´ comments on Czech. A key of the list
 * pressed in the editor is the editor's even where its command can't apply
 * (a read-only file, no line above): it never reaches the app's own keys, so
 * Ctrl/Cmd+/ comments here instead of opening the shortcuts help.
 *
 * CodeMirror's default bindings of the same commands go (`withoutVsCodeKeys`),
 * so each works on its physical key only, not also on whatever key types the
 * same character on another layout.
 */
import {
  addCursorAbove,
  addCursorBelow,
  copyLineDown,
  copyLineUp,
  deleteLine,
  indentLess,
  indentMore,
  insertBlankLine,
  moveLineDown,
  moveLineUp,
  toggleBlockComment,
  toggleComment,
} from '@codemirror/commands';
import { foldCode, unfoldCode } from '@codemirror/language';
import {
  gotoLine,
  openSearchPanel,
  selectNextOccurrence,
  selectSelectionMatches,
} from '@codemirror/search';
import { EditorSelection, Prec, type Extension } from '@codemirror/state';
import { EditorView, type Command, type KeyBinding } from '@codemirror/view';
import { onWindows } from '../files/paths';
import {
  SHORTCUTS,
  combosFor,
  matchesCombo,
  readLayout,
  rememberKeyPlace,
  type Combo,
  type Platform,
} from '../shortcuts';

/** VS Code's "Insert line above": a line above each cursor's, indented as that one. */
export const insertLineAbove: Command = (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const lines = [...new Set(state.selection.ranges.map((r) => state.doc.lineAt(r.head).number))];
  const indentOf = (n: number): string => /^[ \t]*/.exec(state.doc.line(n).text)![0];
  const changes = state.changes(
    lines.map((n) => ({ from: state.doc.line(n).from, insert: indentOf(n) + state.lineBreak })),
  );
  const ranges = lines.map((n) =>
    EditorSelection.cursor(changes.mapPos(state.doc.line(n).from, -1) + indentOf(n).length),
  );
  view.dispatch({
    changes,
    selection: EditorSelection.create(ranges),
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
};

/** Every match of the selection, or (VS Code's way) of the word under the cursor. */
export const selectAllMatches: Command = (view) => {
  if (view.state.selection.ranges.length === 1 && view.state.selection.main.empty) {
    selectNextOccurrence(view);
  }
  return selectSelectionMatches(view);
};

/** The search panel, with the focus in its replace field (a read-only file has none). */
export const openReplace: Command = (view) => {
  openSearchPanel(view);
  const field = view.dom.querySelector<HTMLInputElement>('.cm-search input[name="replace"]');
  field?.focus();
  field?.select();
  return true;
};

/** Each editor key's commands, one for each of its combinations. */
const COMMANDS: Record<string, readonly Command[]> = {
  'editor-comment': [toggleComment],
  'editor-block-comment': [toggleBlockComment],
  'editor-move-line': [moveLineUp, moveLineDown],
  'editor-copy-line': [copyLineUp, copyLineDown],
  'editor-delete-line': [deleteLine],
  'editor-insert-line': [insertBlankLine, insertLineAbove],
  'editor-next-match': [selectNextOccurrence],
  'editor-all-matches': [selectAllMatches],
  'editor-add-cursor': [addCursorAbove, addCursorBelow],
  'editor-indent': [indentMore, indentLess],
  'file-search': [openSearchPanel],
  'editor-replace': [openReplace],
  'file-goto-line': [gotoLine],
  'editor-fold': [foldCode, unfoldCode],
};

type Binding = { combo: Combo; run: Command };

/** The editor keys of a platform, with their commands. */
export const editorBindings = (platform: Platform): Binding[] =>
  SHORTCUTS.filter((s) => s.group === 'Editor').flatMap((s) => {
    const commands = COMMANDS[s.id] ?? [];
    return combosFor(s, platform).flatMap((combo, i) => {
      const run = commands[i];
      return run ? [{ combo, run }] : [];
    });
  });

/** CodeMirror's commands that the layer puts on VS Code's keys. */
const REPLACED = new Set<Command>(
  [
    ...Object.values(COMMANDS).flat(),
    selectSelectionMatches,
    // `Mod-f` stays: it is also the search panel's own key (selects the search field).
  ].filter((c) => c !== openSearchPanel),
);

/**
 * Whether a CodeMirror key name is Ctrl+Alt with a character: what AltGr sends
 * on Windows, where Czech AltGr+Q types "\" and AltGr+F "[". Such a binding
 * would eat the character, so it has no place off a Mac (⌥⌘ is no AltGr).
 */
const isAltGrKey = (name: string | undefined): boolean => {
  if (!name) return false;
  const parts = name.split(/-(?!$)/);
  const mods = parts.slice(0, -1).map((m) => m.toLowerCase());
  return (
    [...parts.at(-1)!].length === 1 &&
    mods.some((m) => ['ctrl', 'control', 'c', 'mod'].includes(m)) &&
    mods.some((m) => ['alt', 'a'].includes(m))
  );
};

/**
 * CodeMirror's keys whose Shift variant is the app's: `Mod-Shift-g` (find
 * previous) is the Git panel's toggle. Find previous stays on Shift+F3 and
 * Shift+Enter in the search field.
 */
const APP_SHIFTED = new Set(['Mod-g']);

/**
 * A CodeMirror keymap without its bindings of the commands the layer moved to
 * VS Code's keys, and with no Ctrl+Alt+character off a Mac (`isAltGrKey`):
 * `Mod-Alt-\` (indent selection) and `Ctrl-Alt-[`/`]` (fold all) stay Mac only.
 * The Shift variants of `APP_SHIFTED` go too, so those keys reach the app.
 */
export const withoutVsCodeKeys = (bindings: readonly KeyBinding[]): KeyBinding[] =>
  bindings.flatMap((b) => {
    if (b.run && REPLACED.has(b.run)) return [];
    if (b.shift && b.key && APP_SHIFTED.has(b.key)) b = { ...b, shift: undefined };
    if (!isAltGrKey(b.key) && !isAltGrKey(b.win) && !isAltGrKey(b.linux)) return [b];
    const mac = b.mac ?? b.key;
    const win = isAltGrKey(b.win ?? b.key) ? undefined : (b.win ?? b.key);
    const linux = isAltGrKey(b.linux ?? b.key) ? undefined : (b.linux ?? b.key);
    const kept: KeyBinding = { ...b, key: undefined, mac, win, linux };
    return mac || win || linux ? [kept] : [];
  });

/** The key layer, and Alt+click (⌥-click) adding a cursor as in VS Code. */
export const vscodeKeys = (platform: Platform): Extension => {
  const bindings = editorBindings(platform);
  return [
    Prec.highest(
      EditorView.domEventHandlers({
        keydown: (e, view) => {
          if (e.isComposing) return false;
          const b = bindings.find((x) => matchesCombo(e, x.combo, platform));
          if (!b) return false;
          if (onWindows()) void readLayout().then((layout) => rememberKeyPlace(e, layout));
          b.run(view);
          e.preventDefault();
          return true;
        },
      }),
    ),
    EditorView.clickAddsSelectionRange.of((e) => e.altKey && !e.shiftKey),
  ];
};
