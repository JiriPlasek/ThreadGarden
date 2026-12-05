/**
 * Blame in the file editor (design: docs/superpowers/specs/2026-12-05-git-blame-design.md).
 * Part of the editor, which loads lazily.
 *
 * `files.blame` describes the file as saved (`base`); the editor's text may
 * have unsaved edits. The changes from the saved text to the editor's are
 * kept (a diff when blame comes, then each edit composed on). The lines
 * they touch are matched to the saved lines by a line diff, as git matches
 * them, so a line moved by edits keeps its commit, a deleted line takes
 * nothing from its neighbours, and a line that matches none of the saved
 * ones (typed, changed, or the second copy of a duplicated line) reads "not
 * committed yet".
 *
 * - Inline: faint text at the end of the cursor's line ("‹author›, ‹age› ·
 *   ‹title›"), after a short pause while the cursor moves.
 * - The gutter (left of the line numbers): author and age on the first line
 *   of each run of a commit, every line shaded by its commit's age.
 * - Hovering either shows the commit's card: short hash to copy, author and
 *   email, date and message. From the keyboard, `file-blame-card` (Alt+B,
 *   ⌥⌘B on macOS) opens it for the cursor's line with Copy focused; Esc
 *   goes back to the editor.
 */
import { diff } from '@codemirror/merge';
import {
  ChangeSet,
  Facet,
  Prec,
  StateEffect,
  StateField,
  Text,
  type EditorState,
  type Extension,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  gutter,
  keymap,
  showTooltip,
  type DecorationSet,
  type Tooltip,
  type ViewUpdate,
} from '@codemirror/view';
import type { BlameCommit, FileBlame } from '@threadgarden/protocol';
import { fullTime, relativeTime } from '../format/time';
import { currentPlatform } from '../shortcuts';

/** How long the cursor rests on a line before its blame shows. */
export const BLAME_PAUSE_MS = 150;
/** How long the card stays once the pointer leaves (to reach its copy button). */
const CARD_LINGER_MS = 250;
const DIFF_CONFIG = { scanLimit: 500, timeout: 400 };
const NOT_COMMITTED = 'You · not committed yet';

type Blame = {
  data: FileBlame;
  /** The saved text the blame describes. */
  base: Text;
  /** From `base` to the editor's text. */
  changes: ChangeSet;
};

/** What blame says of one line: its commit, not committed yet, or nothing known. */
type LineBlame = { id: string; commit: BlameCommit } | 'uncommitted' | null;

/** New blame (null: none) for the saved text `base`. */
export const setBlameEffect = StateEffect.define<{ data: FileBlame; base: string } | null>();

const changesBetween = (base: Text, doc: Text): ChangeSet => {
  if (base.length === doc.length && base.eq(doc)) return ChangeSet.empty(base.length);
  const a = base.toString();
  const b = doc.toString();
  const specs = diff(a, b, DIFF_CONFIG).map((c) => ({
    from: c.fromA,
    to: c.toA,
    insert: b.slice(c.fromB, c.toB),
  }));
  return ChangeSet.of(specs, base.length);
};

const blameField = StateField.define<Blame | null>({
  create: () => null,
  update(value, tr) {
    let v = value;
    if (v && tr.docChanged) {
      const doc = tr.state.doc;
      // Back to the saved text: nothing differs any more (an undo, say).
      const same = doc.length === v.base.length && doc.eq(v.base);
      v = { ...v, changes: same ? ChangeSet.empty(v.base.length) : v.changes.compose(tr.changes) };
    }
    for (const e of tr.effects) {
      if (!e.is(setBlameEffect)) continue;
      if (!e.value) v = null;
      else {
        const base = Text.of(e.value.base.split('\n'));
        v = { data: e.value.data, base, changes: changesBetween(base, tr.state.doc) };
      }
    }
    return v;
  },
});

/**
 * Which saved line each line of the editor's text is (0: none, a line not
 * committed yet). Lines before the first change and after the last one are
 * the saved ones, shifted; the stretch in between is matched line by line.
 */
type LineMap = {
  /** The editor's lines `first`…`last` (1-based) are matched in `inner`. */
  first: number;
  last: number;
  inner: Int32Array;
  /** Added to a line number after `last` for its saved line. */
  shift: number;
};

/** Distinct line texts as one character each, for a line diff (beyond this, none). */
const LINE_CODES_MAX = 0xd000;

const lineMapOf = (b: Blame, doc: Text): LineMap | null => {
  if (b.changes.empty) return null;
  let fromA = Infinity;
  let toA = -1;
  let fromB = Infinity;
  let toB = -1;
  b.changes.iterChangedRanges((fA, tA, fB, tB) => {
    fromA = Math.min(fromA, fA);
    toA = Math.max(toA, tA);
    fromB = Math.min(fromB, fB);
    toB = Math.max(toB, tB);
  });
  const baseFirst = b.base.lineAt(fromA).number;
  const baseLast = b.base.lineAt(toA).number;
  const first = doc.lineAt(fromB).number;
  const last = doc.lineAt(toB).number;
  const inner = new Int32Array(last - first + 1);
  const codes = new Map<string, string>();
  const encode = (text: Text, from: number, to: number): string | null => {
    let out = '';
    for (let n = from; n <= to; n++) {
      const t = text.line(n).text;
      let c = codes.get(t);
      if (c === undefined) {
        if (codes.size >= LINE_CODES_MAX) return null;
        c = String.fromCharCode(0x100 + codes.size);
        codes.set(t, c);
      }
      out += c;
    }
    return out;
  };
  const a = encode(b.base, baseFirst, baseLast);
  const d = encode(doc, first, last);
  if (a !== null && d !== null) {
    // Lines between the differences are the same saved lines, in order.
    let ia = 0;
    let id = 0;
    const same = (until: number) => {
      while (id < until) inner[id++] = baseFirst + ia++;
    };
    for (const c of diff(a, d, DIFF_CONFIG)) {
      same(c.fromB);
      ia = c.toA;
      id = c.toB;
    }
    same(d.length);
  }
  return { first, last, inner, shift: baseLast - last };
};

const mapCache = new WeakMap<Blame, LineMap | null>();
const lineCache = new WeakMap<Blame, Map<number, LineBlame>>();

/** The saved line that line `n` of the editor's text is; 0: none. */
const savedLine = (b: Blame, doc: Text, n: number): number => {
  let m = mapCache.get(b);
  if (m === undefined) mapCache.set(b, (m = lineMapOf(b, doc)));
  if (m === null || n < m.first) return n;
  if (n > m.last) return n + m.shift;
  return m.inner[n - m.first]!;
};

/** What blame says of line `n` (1-based) of the editor's text. */
const lineBlame = (state: EditorState, n: number): LineBlame => {
  const b = state.field(blameField, false);
  if (!b || b.data.noBlame) return null;
  let cache = lineCache.get(b);
  if (!cache) lineCache.set(b, (cache = new Map()));
  const known = cache.get(n);
  if (known !== undefined) return known;
  const baseLine = savedLine(b, state.doc, n);
  const entry = baseLine === 0 ? { commit: null } : b.data.lines[baseLine - 1];
  const found: LineBlame =
    entry === undefined
      ? null
      : entry.commit === null
        ? 'uncommitted'
        : b.data.commits[entry.commit]
          ? { id: entry.commit, commit: b.data.commits[entry.commit]! }
          : null;
  cache.set(n, found);
  return found;
};

/** "3d ago", "just now". */
const ago = (ms: number): string => {
  const r = relativeTime(ms);
  return r === 'now' ? 'just now' : `${r} ago`;
};

const inlineText = (b: Exclude<LineBlame, null>): string =>
  b === 'uncommitted'
    ? NOT_COMMITTED
    : `${b.commit.author}, ${ago(b.commit.time)} · ${b.commit.summary}`;

// ── The card ───────────────────────────────────────────────────────────────

/** `focus`: opened from the keyboard, so Copy (or the card) takes the focus. */
type Card = { pos: number; line: LineBlame; focus?: boolean };
const showCardEffect = StateEffect.define<Card | null>();

const cardField = StateField.define<Card | null>({
  create: () => null,
  update(value, tr) {
    let v = tr.docChanged ? null : value;
    for (const e of tr.effects) if (e.is(showCardEffect)) v = e.value;
    return v;
  },
  provide: (f) => showTooltip.from(f, (c) => (c ? cardTooltip(c) : null)),
});

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const cardTooltip = (c: Card): Tooltip => ({
  pos: c.pos,
  above: true,
  create: (view) => {
    const dom = el('div', 'cm-blame-card');
    dom.tabIndex = -1;
    const hover = view.plugin(cardPlugin);
    dom.addEventListener('mouseenter', () => hover?.stay());
    dom.addEventListener('mouseleave', () => hover?.leave());
    // Esc goes back to the editor; the focus leaving the card closes it.
    dom.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      hover?.hide();
      view.focus();
    });
    dom.addEventListener('focusout', (e) => {
      const to = (e as FocusEvent).relatedTarget;
      if (!(to instanceof Node) || !dom.contains(to)) hover?.hide();
    });
    const b = c.line;
    if (b === null || b === 'uncommitted') {
      dom.append(el('div', 'cm-blame-card-title', 'Not committed yet'));
      dom.append(el('div', 'cm-blame-card-muted', 'This line differs from the last commit.'));
      return { dom, mount: () => c.focus && dom.focus() };
    }
    const head = el('div', 'cm-blame-card-head');
    head.append(el('code', 'cm-blame-hash', b.id.slice(0, 7)));
    const copy = el('button', 'cm-blame-copy', 'Copy');
    copy.type = 'button';
    copy.setAttribute('aria-label', 'Copy commit hash');
    copy.addEventListener('click', () => {
      void (hover?.copy(b.id) ?? Promise.resolve()).then(
        () => (copy.textContent = 'Copied'),
        () => (copy.textContent = 'Not copied'),
      );
    });
    head.append(copy);
    const who = el('div', 'cm-blame-card-who');
    who.append(el('span', 'cm-blame-card-author', b.commit.author));
    if (b.commit.authorMail) who.append(el('span', 'cm-blame-card-muted', b.commit.authorMail));
    dom.append(
      head,
      who,
      el('div', 'cm-blame-card-muted', fullTime(b.commit.time)),
      el('div', 'cm-blame-message', b.commit.message || b.commit.summary),
    );
    return { dom, mount: () => c.focus && copy.focus() };
  },
});

/** Shows and hides the card for the pointer, with a short linger to reach it. */
const cardPlugin = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | undefined;
    constructor(readonly view: EditorView) {}
    show(pos: number, line: LineBlame): void {
      clearTimeout(this.timer);
      const now = this.view.state.field(cardField);
      if (now && now.pos === pos && now.line === line) return;
      this.view.dispatch({ effects: showCardEffect.of({ pos, line }) });
    }
    /** From the keyboard: the card of the cursor's line, focused. */
    showFocused(pos: number, line: LineBlame): void {
      clearTimeout(this.timer);
      this.view.dispatch({ effects: showCardEffect.of({ pos, line, focus: true }) });
    }
    hide(): void {
      clearTimeout(this.timer);
      if (this.view.state.field(cardField)) {
        this.view.dispatch({ effects: showCardEffect.of(null) });
      }
    }
    stay(): void {
      clearTimeout(this.timer);
    }
    leave(): void {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.hide(), CARD_LINGER_MS);
    }
    copy(text: string): Promise<void> {
      const write =
        this.view.state.facet(copyFacet) ?? ((t: string) => navigator.clipboard.writeText(t));
      return write(text);
    }
    destroy(): void {
      clearTimeout(this.timer);
    }
  },
);

/** How the card's Copy writes the clipboard (the editor's own; default: the browser's). */
const copyFacet = Facet.define<
  (text: string) => Promise<void>,
  ((text: string) => Promise<void>) | undefined
>({ combine: (values) => values.at(-1) });

export const blameCopy = (copy: (text: string) => Promise<void>): Extension => copyFacet.of(copy);

/**
 * `file-blame-card`: the commit card of the cursor's line, with Copy focused.
 * Alt+B on Windows and Linux, ⌥⌘B on macOS (B for blame), the way Add to
 * chat is Alt+K: never Ctrl+Alt+B, which is AltGr+B on Windows and types a
 * letter on many layouts (`{` on Czech); Option+B alone types `∫` on macOS.
 * Taken even with no blame, so it never types.
 */
export const blameCardKeymap = (mac: boolean = currentPlatform() === 'mac'): Extension =>
  Prec.highest(
    keymap.of([
      {
        key: mac ? 'Meta-Alt-b' : 'Alt-b',
        preventDefault: true,
        run: (view) => {
          const line = view.state.doc.lineAt(view.state.selection.main.head);
          const b = lineBlame(view.state, line.number);
          if (b !== null) view.plugin(cardPlugin)?.showFocused(line.to, b);
          return true;
        },
      },
    ]),
  );

/** What every file editor has for blame: the blame itself (kept through edits) and the card. */
export const blameCore = (): Extension => [blameField, cardField, cardPlugin, blameCardKeymap()];

// ── Inline ─────────────────────────────────────────────────────────────────

const wakeEffect = StateEffect.define<null>();

class InlineWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly line: LineBlame,
  ) {
    super();
  }
  eq(other: InlineWidget): boolean {
    return other.text === this.text && runKey(other.line) === runKey(this.line);
  }
  toDOM(view: EditorView): HTMLElement {
    const span = el('span', 'cm-blame-inline', this.text);
    span.setAttribute('aria-hidden', 'true');
    span.addEventListener('mouseenter', () => {
      view.plugin(cardPlugin)?.show(view.posAtDOM(span), this.line);
    });
    span.addEventListener('mouseleave', () => view.plugin(cardPlugin)?.leave());
    return span;
  }
}

/** Blame at the end of the cursor's line, once the cursor rests there. */
export const blameInline = (pauseMs = BLAME_PAUSE_MS): Extension =>
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      /** The line it shows for (1-based); null: none. */
      private line: number | null = null;
      private timer: ReturnType<typeof setTimeout> | undefined;

      constructor(readonly view: EditorView) {
        this.wait();
      }

      private headLine(state: EditorState): number {
        return state.doc.lineAt(state.selection.main.head).number;
      }

      private wait(): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(
          () => this.view.dispatch({ effects: wakeEffect.of(null) }),
          pauseMs,
        );
      }

      update(u: ViewUpdate): void {
        const woke = u.transactions.some((t) => t.effects.some((e) => e.is(wakeEffect)));
        const head = this.headLine(u.state);
        if (woke) this.line = head;
        else if (this.line !== null && u.docChanged) {
          const from = u.startState.doc.line(this.line).from;
          this.line = u.state.doc.lineAt(u.changes.mapPos(from, 1)).number;
        }
        if (this.line !== null && this.line !== head) {
          this.line = null;
          this.wait();
        } else if (this.line === null && (u.selectionSet || u.docChanged) && !woke) {
          this.wait();
        }
        const blameChanged =
          u.startState.field(blameField, false) !== u.state.field(blameField, false);
        if (woke || u.docChanged || u.selectionSet || blameChanged) this.decorations = this.build();
      }

      private build(): DecorationSet {
        if (this.line === null) return Decoration.none;
        const state = this.view.state;
        const b = lineBlame(state, this.line);
        if (b === null) return Decoration.none;
        const widget = new InlineWidget(inlineText(b), b);
        return Decoration.set([
          Decoration.widget({ widget, side: 1 }).range(state.doc.line(this.line).to),
        ]);
      }

      destroy(): void {
        clearTimeout(this.timer);
      }
    },
    { decorations: (p) => p.decorations },
  );

// ── The gutter ─────────────────────────────────────────────────────────────

const levelCache = new WeakMap<FileBlame, Map<string, number>>();
const LEVELS = 5;

/** A commit's shade: 0 (the file's oldest) to 4 (its newest), by rank. */
const levelOf = (data: FileBlame, id: string): number => {
  let levels = levelCache.get(data);
  if (!levels) {
    levels = new Map();
    const ids = Object.keys(data.commits).sort(
      (a, b) => data.commits[a]!.time - data.commits[b]!.time,
    );
    ids.forEach((c, i) =>
      levels!.set(
        c,
        ids.length === 1 ? LEVELS - 1 : Math.round((i / (ids.length - 1)) * (LEVELS - 1)),
      ),
    );
    levelCache.set(data, levels);
  }
  return levels.get(id) ?? 0;
};

class BlameMarker extends GutterMarker {
  constructor(
    readonly key: string,
    readonly author: string,
    readonly age: string,
    readonly elementClass: string,
  ) {
    super();
  }
  eq(other: BlameMarker): boolean {
    return (
      other.key === this.key &&
      other.author === this.author &&
      other.age === this.age &&
      other.elementClass === this.elementClass
    );
  }
  toDOM(): Node {
    const m = el('span', 'cm-blame-marker');
    if (this.author) m.append(el('span', 'cm-blame-author', this.author));
    if (this.age) m.append(el('span', 'cm-blame-age', this.age));
    return m;
  }
}

const runKey = (b: LineBlame): string =>
  b === null ? '' : b === 'uncommitted' ? 'uncommitted' : b.id;

const markerFor = (state: EditorState, n: number): BlameMarker | null => {
  const b = lineBlame(state, n);
  if (b === null) return null;
  const first = n === 1 || runKey(lineBlame(state, n - 1)) !== runKey(b);
  const data = state.field(blameField)!.data;
  const cls = b === 'uncommitted' ? 'cm-blame-uncommitted' : `cm-blame-age-${levelOf(data, b.id)}`;
  if (!first) return new BlameMarker(runKey(b), '', '', cls);
  return b === 'uncommitted'
    ? new BlameMarker(runKey(b), 'Not committed yet', '', cls)
    : new BlameMarker(runKey(b), b.commit.author, relativeTime(b.commit.time), cls);
};

/** The blame gutter, left of the line numbers (it goes before them). */
export const blameGutter = (): Extension =>
  gutter({
    class: 'cm-blame-gutter',
    lineMarker: (view, line) => markerFor(view.state, view.state.doc.lineAt(line.from).number),
    lineMarkerChange: (u) =>
      u.startState.field(blameField, false) !== u.state.field(blameField, false),
    domEventHandlers: {
      mouseover: (view, line) => {
        const n = view.state.doc.lineAt(line.from).number;
        const b = lineBlame(view.state, n);
        const card = view.plugin(cardPlugin);
        if (b === null) card?.leave();
        else card?.show(line.from, b);
        return false;
      },
      mouseleave: (view) => {
        view.plugin(cardPlugin)?.leave();
        return false;
      },
    },
  });

// ── The look ───────────────────────────────────────────────────────────────

const mix = (token: string, percent: number): string =>
  `color-mix(in oklab, var(${token}) ${percent}%, transparent)`;

const shades = Object.fromEntries(
  [18, 32, 48, 66, 88].map((bar, i) => [
    `.cm-blame-gutter .cm-gutterElement.cm-blame-age-${i}`,
    { borderLeftColor: mix('--primary', bar), backgroundColor: mix('--primary', 2 + i * 2) },
  ]),
);

export const blameTheme: Extension = EditorView.theme({
  '.cm-blame-inline': {
    color: 'var(--muted-foreground)',
    fontFamily: 'var(--font-sans)',
    fontSize: '0.75rem',
    marginLeft: '2.5rem',
    whiteSpace: 'pre',
    userSelect: 'none',
    cursor: 'default',
  },
  '.cm-blame-gutter .cm-gutterElement': {
    boxSizing: 'border-box',
    width: '12rem',
    padding: '0 0.5rem 0 0.5rem',
    borderLeft: '3px solid transparent',
    fontFamily: 'var(--font-sans)',
    fontSize: '0.7rem',
    cursor: 'default',
  },
  '.cm-blame-marker': { display: 'flex', gap: '0.5rem', justifyContent: 'space-between' },
  '.cm-blame-author': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  '.cm-blame-age': { flexShrink: '0', opacity: '0.8' },
  ...shades,
  '.cm-blame-gutter .cm-gutterElement.cm-blame-uncommitted': {
    borderLeftColor: mix('--needs-you-500', 80),
    fontStyle: 'italic',
  },
  '.cm-tooltip:has(.cm-blame-card)': {
    boxShadow: '0 4px 16px rgb(0 0 0 / 0.18)',
  },
  '.cm-blame-card': {
    display: 'grid',
    gap: '0.25rem',
    maxWidth: '28rem',
    padding: '0.5rem 0.625rem',
    fontFamily: 'var(--font-sans)',
    fontSize: '0.75rem',
    lineHeight: '1.4',
  },
  '.cm-blame-card-head': { display: 'flex', alignItems: 'center', gap: '0.5rem' },
  '.cm-blame-hash': { fontFamily: 'var(--font-mono)', color: 'var(--foreground)' },
  '.cm-blame-copy': {
    height: '1.25rem',
    padding: '0 0.375rem',
    fontSize: '0.7rem',
    fontFamily: 'var(--font-sans)',
    borderRadius: 'calc(var(--radius) * 0.6)',
    border: '1px solid var(--border)',
    backgroundColor: 'var(--background)',
    color: 'var(--foreground)',
    cursor: 'pointer',
  },
  '.cm-blame-copy:hover': { backgroundColor: 'var(--muted)' },
  '.cm-blame-card-who': { display: 'flex', flexWrap: 'wrap', gap: '0 0.5rem' },
  '.cm-blame-card-author, .cm-blame-card-title': { fontWeight: '600' },
  '.cm-blame-card-muted': { color: 'var(--muted-foreground)' },
  '.cm-blame-message': {
    marginTop: '0.25rem',
    paddingTop: '0.375rem',
    borderTop: '1px solid var(--border)',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    maxHeight: '12rem',
    overflowY: 'auto',
  },
});
