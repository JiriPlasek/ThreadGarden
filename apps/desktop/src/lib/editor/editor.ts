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
import { Compartment, EditorState, Prec, Text, type Extension } from '@codemirror/state';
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
import { languageFor } from './languages';
import { createSaveKeys } from './save-keys';
import { editorHighlight, editorTheme } from './theme';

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
  /** Mod+K and no S (another key, or a second without one): the quick switcher. */
  onSwitcher: () => void;
  onCursor: (line: number, column: number) => void;
};

export type EditorHandle = {
  /** Shows new text (a reload, Revert), keeping the scroll position; undo history starts over. */
  setText: (text: string) => void;
  /**
   * Puts `text` in place of the editor's (a format), as one undo step: only
   * the parts that differ change, so the cursor and scroll stay where they were.
   */
  replaceAll: (text: string) => void;
  setWrap: (on: boolean) => void;
  setReadOnly: (on: boolean) => void;
  openSearch: () => void;
  gotoLine: () => void;
  focus: () => void;
  /** What to keep while the tab isn't shown. */
  saveState: () => unknown;
  scrollTop: number;
  destroy: () => void;
};

const readOnlyOf = (on: boolean): Extension => (on ? [EditorState.readOnly.of(true)] : []);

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
const basics = (): Extension => [
  PHRASES,
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  foldGutter({ openText: '⌄', closedText: '›' }),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  bracketMatching(),
  rectangularSelection(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  search({ top: true }),
  editorTheme,
  editorHighlight,
];

export const createEditor = async (o: EditorOptions): Promise<EditorHandle> => {
  const language = await languageFor(o.path);
  let callbacks = o;
  let wrap = o.wrap;
  let readOnly = o.readOnly;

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
      openSwitcher: () => callbacks.onSwitcher(),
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
        keydown: (e) => {
          if (!saveKeys.keydown(e)) return false;
          // Not the window's too: Mod+K there opens the quick switcher at once.
          e.preventDefault();
          e.stopPropagation();
          return true;
        },
      }),
    ),
  ];

  const stateFor = (text: string): EditorState =>
    EditorState.create({
      doc: text,
      extensions: [
        basics(),
        history(),
        keymap.of([
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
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
      ],
    });
  }
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  o.onCursor(line.number, head - line.from + 1);

  return {
    setText: (text) => {
      const top = view.scrollDOM.scrollTop;
      const at = view.state.selection.main.head;
      const next = stateFor(text);
      view.setState(next);
      view.dispatch({ selection: { anchor: Math.min(at, next.doc.length) } });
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
};

export type DiffHandle = {
  scrollTop: number;
  destroy: () => void;
};

/** A read-only diff: unified (one column, the old lines above the new) or side by side. */
export const createDiff = async (o: DiffOptions): Promise<DiffHandle> => {
  const language = await languageFor(o.path);
  const sideOf = (label: string): Extension => [
    basics(),
    language ?? [],
    EditorState.readOnly.of(true),
    EditorView.contentAttributes.of({ 'aria-label': label }),
  ];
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
                collapseUnchanged: COLLAPSE,
                diffConfig: DIFF_CONFIG,
              }),
        ],
      }),
    });
    return {
      get scrollTop() {
        return view.scrollDOM.scrollTop;
      },
      set scrollTop(v: number) {
        view.requestMeasure({ read: () => null, write: () => (view.scrollDOM.scrollTop = v) });
      },
      destroy: () => view.destroy(),
    };
  }
  const merge = new MergeView({
    parent: o.parent,
    a: { doc: o.before, extensions: sideOf(`${o.name} before`) },
    b: { doc: o.after, extensions: sideOf(`${o.name} now`) },
    gutter: true,
    highlightChanges: false,
    collapseUnchanged: COLLAPSE,
    diffConfig: DIFF_CONFIG,
  });
  // Merge views grow with their content; this one scrolls inside the tab.
  merge.dom.style.height = '100%';
  merge.dom.style.overflow = 'auto';
  return {
    get scrollTop() {
      return merge.dom.scrollTop;
    },
    set scrollTop(v: number) {
      requestAnimationFrame(() => (merge.dom.scrollTop = v));
    },
    destroy: () => merge.destroy(),
  };
};
