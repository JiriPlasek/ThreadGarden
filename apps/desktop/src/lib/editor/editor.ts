/**
 * The file editor and the diff view (CodeMirror 6). Loaded on first use
 * (`load.ts`), never with the chat view: everything CodeMirror lives in this
 * chunk and the ones it imports.
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language';
import { diff, MergeView, unifiedMergeView } from '@codemirror/merge';
import {
  gotoLine,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from '@codemirror/search';
import { runGutter, type RunMark } from './run-gutter';
import { Compartment, EditorState, Prec, Text, type Extension } from '@codemirror/state';
import type { FileBlame } from '@threadgarden/protocol';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { currentPlatform } from '../shortcuts';
import { addToChatKeymap } from './add-to-chat-key';
import { definitionKeys } from './definition';
import {
  blameCopy,
  blameCore,
  blameGutter,
  blameInline,
  blameTheme,
  setBlameEffect,
} from './blame';
import { languageFor } from './languages';
import { hunkActions } from './hunk-actions';
import { createSaveKeys } from './save-keys';
import { linesOf, type LineSelection } from './selection';
import { editorHighlight, editorTheme } from './theme';
import { vscodeKeys, withoutVsCodeKeys } from './vscode-keys';
import type { HunkButtons } from '../git/hunks';

export { Text };

/** Long stretches without changes fold away in a diff, keeping this much around each change. */
const COLLAPSE = { margin: 3, minSize: 6 };
/** A diff gives up on precision rather than block the window. */
const DIFF_CONFIG = { scanLimit: 500, timeout: 400 };

// One of each: a state kept from an earlier view of the file is reconfigured through them.
const languageSlot = new Compartment();
const wrapSlot = new Compartment();
const readOnlySlot = new Compartment();
const handlersSlot = new Compartment();
const labelSlot = new Compartment();
const blameInlineSlot = new Compartment();
const blameGutterSlot = new Compartment();
const runGutterSlot = new Compartment();

export type EditorOptions = {
  parent: HTMLElement;
  path: string;
  /** For screen readers: "Contents of ‹name›". */
  name: string;
  /** The text to show, when there is no kept state. */
  text: string;
  /** A state `saveState` gave for this file earlier (keeps undo history and the cursor). */
  state?: unknown;
  /** The text on disk now (plain line breaks): edits back to it aren't dirty. */
  base: () => string;
  readOnly: boolean;
  wrap: boolean;
  onChange: (text: Text, dirty: boolean) => void;
  /** Mod+S: save (formatting first while format on save is on). */
  onSave: () => void;
  /** Mod+K then S: save once without formatting. */
  onSaveUnformatted: () => void;
  /** Shift+Alt+F: format without saving. */
  onFormat: () => void;
  /**
   * Mod+K and no S (another key, or a second without one): the quick
   * switcher; `typed`, a character typed after Mod+K, goes on to its search.
   */
  onSwitcher: (typed?: string) => void;
  onCursor: (line: number, column: number) => void;
  /** Add to chat (Alt+K, ⌥⌘K on macOS): the tab takes `selectedLines`. */
  onAddToChat?: () => void;
  /** A ▶ in the gutter was clicked (a script of package.json and the like), with its name. */
  onRun?: (name: string) => void;
  /** Go to definition (F12, Ctrl/⌘-click) of the name at a 1-based line and column. */
  onDefinition?: (line: number, column: number) => void;
  /** Back and forward through the jumps (Alt+←/→; Ctrl+- and Ctrl+Shift+- on macOS). */
  onBack?: () => void;
  onForward?: () => void;
  /** Blame at the end of the cursor's line (the setting); default: on. */
  blameInline?: boolean;
  /** The blame gutter (the tab's Blame toggle); default: off. */
  blameGutter?: boolean;
  /** How the blame card's Copy writes the clipboard; default: the browser's. */
  copyText?: (text: string) => Promise<void>;
};

export type EditorHandle = {
  /** Scrolls lines `from`…`to` (1-based, kept to the file) into the middle and selects them. */
  revealLines: (from: number, to: number) => void;
  /** Puts the cursor at a 1-based line and column (kept to the file), scrolled into the middle. */
  revealAt: (line: number, column: number) => void;
  /** What Add to chat sends: the selection, or the cursor's line. */
  selectedLines: () => LineSelection;
  /** Shows new text (a reload, Revert), keeping the scroll position; undo history starts over. */
  setText: (text: string) => void;
  /**
   * Puts `text` in place of the editor's (a format), as one undo step: only
   * the parts that differ change, so the cursor and scroll stay where they were.
   */
  replaceAll: (text: string) => void;
  setWrap: (on: boolean) => void;
  setReadOnly: (on: boolean) => void;
  /** Blame for the saved text `base` (null: none); unsaved edits are mapped through. */
  setBlame: (blame: FileBlame | null, base: string) => void;
  setBlameInline: (on: boolean) => void;
  setBlameGutter: (on: boolean) => void;
  /** The ▶ buttons of a config file's scripts (none: no gutter). */
  setRunMarks: (marks: RunMark[]) => void;
  openSearch: () => void;
  gotoLine: () => void;
  focus: () => void;
  /** What to keep while the tab isn't shown. */
  saveState: () => unknown;
  scrollTop: number;
  destroy: () => void;
};

const readOnlyOf = (on: boolean): Extension => (on ? [EditorState.readOnly.of(true)] : []);

const selectedIn = (view: EditorView): LineSelection => {
  const { anchor, head } = view.state.selection.main;
  return linesOf(view.state.doc, anchor, head);
};

const labelOf = (name: string, readOnly: boolean): Extension =>
  EditorView.contentAttributes.of({
    'aria-label': `Contents of ${name}${readOnly ? ' (read-only)' : ''}`,
  });

/** CodeMirror's own words, in the app's style (sentence case). */
const PHRASES = EditorState.phrases.of({
  next: 'Next',
  previous: 'Previous',
  all: 'All',
  'match case': 'Match case',
  regexp: 'Regex',
  'by word': 'Whole word',
  replace: 'Replace',
  'replace all': 'Replace all',
  close: 'Close',
  go: 'Go',
});

/** What every editor of a file has, read-only or not. */
/** `besideNumbers`: a gutter between the line numbers and the fold arrows. */
const basics = (besideNumbers: Extension = []): Extension => [
  PHRASES,
  lineNumbers(),
  besideNumbers,
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  foldGutter({ openText: '⌄', closedText: '›' }),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  bracketMatching(),
  // VS Code's box selection (Alt+click adds a cursor, `vscodeKeys`).
  rectangularSelection({ eventFilter: (e) => e.altKey && e.shiftKey && e.button === 0 }),
  highlightActiveLine(),
  highlightSelectionMatches(),
  search({ top: true }),
  vscodeKeys(currentPlatform()),
  editorTheme,
  editorHighlight,
];

export const createEditor = async (o: EditorOptions): Promise<EditorHandle> => {
  const language = await languageFor(o.path);
  let callbacks = o;
  let wrap = o.wrap;
  let readOnly = o.readOnly;
  let inline = o.blameInline ?? true;
  let blameGutterOn = o.blameGutter ?? false;
  /** The blame shown, given again to a new state (a reload). */
  let blame: { data: FileBlame; base: string } | null = null;
  const inlineOf = (on: boolean): Extension => (on ? blameInline() : []);
  const gutterOf = (on: boolean): Extension => (on ? blameGutter() : []);
  let runMarks: RunMark[] = [];
  const runGutterOf = (marks: RunMark[]): Extension =>
    runGutter(marks, (name) => callbacks.onRun?.(name));

  // The text on disk as CodeMirror text, rebuilt only when it changed (a save).
  let baseString: string | null = null;
  let baseText = Text.empty;
  const baseDoc = (): Text => {
    const b = callbacks.base();
    if (b !== baseString) {
      baseString = b;
      baseText = Text.of(b.split('\n'));
    }
    return baseText;
  };

  // Ahead of every other key: Mod+S, Mod+K S and Shift+Alt+F are the file's.
  const saveKeys = createSaveKeys(
    {
      save: () => callbacks.onSave(),
      saveUnformatted: () => callbacks.onSaveUnformatted(),
      format: () => callbacks.onFormat(),
      openSwitcher: (typed) => callbacks.onSwitcher(typed),
    },
    { mac: currentPlatform() === 'mac' },
  );

  const handlers = (): Extension => [
    EditorView.updateListener.of((u) => {
      if (u.docChanged) {
        const doc = u.state.doc;
        const base = baseDoc();
        callbacks.onChange(doc, doc.length !== base.length || !doc.eq(base));
      }
      if (u.docChanged || u.selectionSet) {
        const head = u.state.selection.main.head;
        const line = u.state.doc.lineAt(head);
        callbacks.onCursor(line.number, head - line.from + 1);
      }
    }),
    Prec.highest(
      EditorView.domEventHandlers({
        // Mod+K waits for S only while the editor has the focus.
        focusout: () => {
          saveKeys.cancel();
          return false;
        },
        keydown: (e) => {
          if (!saveKeys.keydown(e)) return false;
          // Not the window's too: Mod+K there opens the quick switcher at once.
          e.preventDefault();
          e.stopPropagation();
          return true;
        },
      }),
    ),
    addToChatKeymap(() => callbacks.onAddToChat),
    Prec.highest(
      definitionKeys(
        () => ({
          definition: callbacks.onDefinition,
          back: callbacks.onBack,
          forward: callbacks.onForward,
        }),
        currentPlatform(),
      ),
    ),
    blameCopy((text) =>
      callbacks.copyText ? callbacks.copyText(text) : navigator.clipboard.writeText(text),
    ),
  ];

  const stateFor = (text: string): EditorState =>
    EditorState.create({
      doc: text,
      extensions: [
        // Before the line numbers: its gutter goes left of them.
        blameGutterSlot.of(gutterOf(blameGutterOn)),
        basics(runGutterSlot.of(runGutterOf(runMarks))),
        blameCore(),
        blameTheme,
        blameInlineSlot.of(inlineOf(inline)),
        history(),
        keymap.of([
          ...withoutVsCodeKeys([
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...foldKeymap,
          ]),
          indentWithTab,
        ]),
        languageSlot.of(language ?? []),
        wrapSlot.of(wrap ? EditorView.lineWrapping : []),
        readOnlySlot.of(readOnlyOf(readOnly)),
        labelSlot.of(labelOf(o.name, readOnly)),
        handlersSlot.of(handlers()),
      ],
    });

  const kept = o.state instanceof EditorState ? o.state : null;
  const view = new EditorView({ state: kept ?? stateFor(o.text), parent: o.parent });
  if (kept) {
    // The kept state's listeners belong to the earlier view: these replace them.
    view.dispatch({
      effects: [
        handlersSlot.reconfigure(handlers()),
        wrapSlot.reconfigure(o.wrap ? EditorView.lineWrapping : []),
        readOnlySlot.reconfigure(readOnlyOf(o.readOnly)),
        labelSlot.reconfigure(labelOf(o.name, o.readOnly)),
        blameInlineSlot.reconfigure(inlineOf(inline)),
        blameGutterSlot.reconfigure(gutterOf(blameGutterOn)),
        runGutterSlot.reconfigure(runGutterOf(runMarks)),
      ],
    });
  }
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  o.onCursor(line.number, head - line.from + 1);

  return {
    revealLines: (from, to) => {
      const doc = view.state.doc;
      const first = doc.line(Math.min(Math.max(1, from), doc.lines));
      const last = doc.line(Math.min(Math.max(first.number, to), doc.lines));
      view.dispatch({
        selection: { anchor: first.from, head: last.to },
        effects: EditorView.scrollIntoView(first.from, { y: 'center' }),
      });
    },
    revealAt: (lineNumber, column) => {
      const doc = view.state.doc;
      const line = doc.line(Math.min(Math.max(1, lineNumber), doc.lines));
      const pos = Math.min(line.from + Math.max(column - 1, 0), line.to);
      view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: 'center' }),
      });
    },
    selectedLines: () => selectedIn(view),
    setText: (text) => {
      const top = view.scrollDOM.scrollTop;
      const at = view.state.selection.main.head;
      const next = stateFor(text);
      view.setState(next);
      view.dispatch({
        selection: { anchor: Math.min(at, next.doc.length) },
        effects: setBlameEffect.of(blame),
      });
      view.scrollDOM.scrollTop = top;
      view.requestMeasure({ read: () => null, write: () => (view.scrollDOM.scrollTop = top) });
    },
    replaceAll: (text) => {
      const now = view.state.doc.toString();
      if (now === text) return;
      const changes = diff(now, text, DIFF_CONFIG).map((c) => ({
        from: c.fromA,
        to: c.toA,
        insert: text.slice(c.fromB, c.toB),
      }));
      view.dispatch({ changes, userEvent: 'input.format', scrollIntoView: false });
      // A diff that gave up early still covers every change; if not, the whole text.
      if (view.state.doc.toString() !== text) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          userEvent: 'input.format',
        });
      }
    },
    setWrap: (on) => {
      wrap = on;
      view.dispatch({ effects: wrapSlot.reconfigure(on ? EditorView.lineWrapping : []) });
    },
    setReadOnly: (on) => {
      readOnly = on;
      view.dispatch({
        effects: [
          readOnlySlot.reconfigure(readOnlyOf(on)),
          labelSlot.reconfigure(labelOf(o.name, on)),
        ],
      });
    },
    setBlame: (data, base) => {
      blame = data ? { data, base } : null;
      view.dispatch({ effects: setBlameEffect.of(blame) });
    },
    setBlameInline: (on) => {
      inline = on;
      view.dispatch({ effects: blameInlineSlot.reconfigure(inlineOf(on)) });
    },
    setBlameGutter: (on) => {
      blameGutterOn = on;
      view.dispatch({ effects: blameGutterSlot.reconfigure(gutterOf(on)) });
    },
    setRunMarks: (marks) => {
      runMarks = marks;
      view.dispatch({ effects: runGutterSlot.reconfigure(runGutterOf(marks)) });
    },
    openSearch: () => {
      openSearchPanel(view);
    },
    gotoLine: () => {
      gotoLine(view);
    },
    focus: () => view.focus(),
    saveState: () => view.state,
    get scrollTop() {
      return view.scrollDOM.scrollTop;
    },
    set scrollTop(v: number) {
      view.scrollDOM.scrollTop = v;
      view.requestMeasure({ read: () => null, write: () => (view.scrollDOM.scrollTop = v) });
    },
    destroy: () => {
      saveKeys.cancel();
      callbacks = {
        ...callbacks,
        onChange: () => {},
        onSave: () => {},
        onSaveUnformatted: () => {},
        onFormat: () => {},
        onSwitcher: () => {},
        onCursor: () => {},
        onAddToChat: undefined,
        onRun: undefined,
        onDefinition: undefined,
        onBack: undefined,
        onForward: undefined,
        copyText: undefined,
      };
      view.destroy();
    },
  };
};

export type DiffOptions = {
  parent: HTMLElement;
  path: string;
  name: string;
  /** Null: no earlier version is known, so the file shows as it is now. */
  before: string | null;
  after: string;
  layout: 'unified' | 'split';
  /** Add to chat (Alt+K, ⌥⌘K on macOS): the tab takes `selectedLines`. */
  onAddToChat?: () => void;
  /** A git diff's hunk buttons, on the new side (`hunk-actions.ts`). */
  hunks?: HunkButtons;
};

export type DiffHandle = {
  /**
   * What Add to chat sends: the selection (or the cursor's line) of the side
   * last used. One column shows the file as it is now (`after`).
   */
  selectedLines: () => LineSelection & { side: 'before' | 'after' };
  scrollTop: number;
  destroy: () => void;
};

/** A read-only diff: unified (one column, the old lines above the new) or side by side. */
export const createDiff = async (o: DiffOptions): Promise<DiffHandle> => {
  const language = await languageFor(o.path);
  let onAddToChat = o.onAddToChat;
  /** The side the user last selected in or focused (side by side). */
  let lastSide: 'before' | 'after' = 'after';
  const sideOf = (label: string, side: 'before' | 'after' = 'after'): Extension => [
    basics(),
    language ?? [],
    side === 'after' && o.hunks ? hunkActions(o.hunks) : [],
    EditorState.readOnly.of(true),
    EditorView.contentAttributes.of({ 'aria-label': label }),
    EditorView.updateListener.of((u) => {
      if (u.selectionSet || (u.focusChanged && u.view.hasFocus)) lastSide = side;
    }),
    addToChatKeymap(() => onAddToChat),
  ];
  /**
   * Unchanged stretches fold away, except beside git's hunk buttons: the
   * editor folds by its own diff, which can differ from git's (line endings,
   * filters), and a button inside a fold would be gone.
   */
  const collapse = o.hunks && o.hunks.actions.length > 0 ? {} : { collapseUnchanged: COLLAPSE };
  if (o.layout === 'unified' || o.before === null) {
    const view = new EditorView({
      parent: o.parent,
      state: EditorState.create({
        doc: o.after,
        extensions: [
          sideOf(o.before === null ? o.name : `Changes to ${o.name}`),
          o.before === null
            ? []
            : unifiedMergeView({
                original: o.before,
                mergeControls: false,
                gutter: true,
                syntaxHighlightDeletions: true,
                highlightChanges: false,
                ...collapse,
                diffConfig: DIFF_CONFIG,
              }),
        ],
      }),
    });
    return {
      selectedLines: () => ({ ...selectedIn(view), side: 'after' }),
      get scrollTop() {
        return view.scrollDOM.scrollTop;
      },
      set scrollTop(v: number) {
        view.requestMeasure({ read: () => null, write: () => (view.scrollDOM.scrollTop = v) });
      },
      destroy: () => {
        onAddToChat = undefined;
        view.destroy();
      },
    };
  }
  const merge = new MergeView({
    parent: o.parent,
    a: { doc: o.before, extensions: sideOf(`${o.name} before`, 'before') },
    b: { doc: o.after, extensions: sideOf(`${o.name} now`, 'after') },
    gutter: true,
    highlightChanges: false,
    ...collapse,
    diffConfig: DIFF_CONFIG,
  });
  // Merge views grow with their content; this one scrolls inside the tab.
  merge.dom.style.height = '100%';
  merge.dom.style.overflow = 'auto';
  return {
    selectedLines: () => ({
      ...selectedIn(lastSide === 'before' ? merge.a : merge.b),
      side: lastSide,
    }),
    get scrollTop() {
      return merge.dom.scrollTop;
    },
    set scrollTop(v: number) {
      requestAnimationFrame(() => (merge.dom.scrollTop = v));
    },
    destroy: () => {
      onAddToChat = undefined;
      merge.destroy();
    },
  };
};
