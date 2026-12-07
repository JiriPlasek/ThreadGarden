/**
 * A git diff tab's hunk buttons (Git panel spec, "Diff tabs from the
 * panel"): Stage, Unstage or Discard beside each of git's hunks, in a gutter
 * of the new side (the one column of the unified view, the right side of the
 * side-by-side one). The hunks and their lines come from the service
 * (`hunks.ts`); this only draws them and says which was clicked. Part of
 * the editor, which loads lazily.
 */
import { RangeSet, type Extension } from '@codemirror/state';
import { EditorView, GutterMarker, ViewPlugin, gutter } from '@codemirror/view';
import {
  hunkActionLabel,
  hunkActionTitle,
  type HunkAction,
  type HunkButtons,
  type HunkMark,
} from '../git/hunks';

const SVG = 'http://www.w3.org/2000/svg';

/** Lucide's plus, minus and undo-2, drawn here: the editor's DOM isn't Svelte's. */
const ICONS: Record<HunkAction, string[]> = {
  stage: ['M5 12h14', 'M12 5v14'],
  unstage: ['M5 12h14'],
  discard: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11'],
};

const icon = (a: HunkAction): SVGElement => {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICONS[a]) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
};

/** Whether a click's action is still running: every button of the view waits. */
type Busy = { on: boolean };

const setDisabled = (view: EditorView, on: boolean): void => {
  for (const b of view.dom.querySelectorAll<HTMLButtonElement>('button.cm-hunk-button')) {
    b.disabled = on;
  }
};

class HunkMarker extends GutterMarker {
  constructor(
    readonly mark: HunkMark,
    readonly o: HunkButtons,
    readonly busy: Busy,
  ) {
    super();
  }

  override eq(other: HunkMarker): boolean {
    return (
      other.mark.index === this.mark.index &&
      other.mark.line === this.mark.line &&
      other.o === this.o
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('div');
    box.className = 'cm-hunk-actions';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', `Change at line ${this.mark.line}`);
    for (const a of this.o.actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `cm-hunk-button cm-hunk-${a}`;
      b.dataset.hunk = String(this.mark.index);
      b.dataset.hunkAction = a;
      b.title = hunkActionTitle(a);
      b.setAttribute('aria-label', hunkActionLabel(a, this.mark.line));
      b.append(icon(a));
      // Drawn again while an action runs (scrolled into view): it waits too.
      b.disabled = this.busy.on;
      // The view is read-only: the click mustn't move a cursor or take the focus away.
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', (e) => {
        e.preventDefault();
        if (this.busy.on) return;
        // Every hunk waits until the action settles: done, refused, or a confirm cancelled.
        this.busy.on = true;
        setDisabled(view, true);
        let done: void | Promise<void>;
        try {
          done = this.o.onAction(this.mark.index, a);
        } catch {
          done = undefined;
        }
        void Promise.resolve(done)
          .catch(() => {})
          .finally(() => {
            this.busy.on = false;
            setDisabled(view, false);
          });
      });
      box.append(b);
    }
    return box;
  }
}

/** Keeps the gutter as wide as its buttons on lines without any. */
class Spacer extends GutterMarker {
  constructor(readonly count: number) {
    super();
  }
  override eq(other: Spacer): boolean {
    return other.count === this.count;
  }
  override toDOM(): HTMLElement {
    const box = document.createElement('div');
    box.className = 'cm-hunk-actions';
    for (let i = 0; i < this.count; i++) {
      const s = document.createElement('span');
      s.className = 'cm-hunk-button';
      box.append(s);
    }
    return box;
  }
}

const hunkTheme = EditorView.baseTheme({
  '.cm-hunk-gutter .cm-gutterElement': { padding: '0 0.125rem' },
  '.cm-hunk-actions': { display: 'flex', gap: '0.125rem', alignItems: 'center', height: '100%' },
  '.cm-hunk-button': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '1.125rem',
    height: '1.125rem',
    padding: '0',
    border: '1px solid transparent',
    borderRadius: '0.25rem',
    background: 'transparent',
    color: 'var(--muted-foreground)',
    cursor: 'pointer',
  },
  'span.cm-hunk-button': { visibility: 'hidden' },
  'button.cm-hunk-button': {
    borderColor: 'var(--border)',
    backgroundColor: 'var(--background)',
  },
  '.cm-hunk-button svg': {
    width: '0.75rem',
    height: '0.75rem',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '2.5',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  },
  'button.cm-hunk-stage:hover, button.cm-hunk-unstage:hover': {
    color: 'var(--success-500)',
    borderColor: 'var(--success-500)',
  },
  'button.cm-hunk-discard:hover': {
    color: 'var(--destructive)',
    borderColor: 'var(--destructive)',
  },
  'button.cm-hunk-button:focus-visible': {
    outline: '2px solid color-mix(in oklab, var(--ring) 50%, transparent)',
    outlineOffset: '0',
  },
  'button.cm-hunk-button:disabled': { opacity: '0.4', cursor: 'default' },
});

/**
 * CodeMirror hides its gutters from screen readers (line numbers are noise);
 * the hunk buttons must be heard, so only the other gutters stay hidden.
 */
const hearButtons = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      this.sync(view);
    }
    update(u: { view: EditorView }): void {
      this.sync(u.view);
    }
    sync(view: EditorView): void {
      const gutters = view.dom.querySelector('.cm-gutters-before');
      if (!gutters?.hasAttribute('aria-hidden')) return;
      gutters.removeAttribute('aria-hidden');
      for (const g of gutters.children) {
        if (!g.classList.contains('cm-hunk-gutter')) g.setAttribute('aria-hidden', 'true');
      }
    }
  },
);

/**
 * The gutter of hunk buttons: one group per hunk, on its line (`o.marks`),
 * with a button per action (`o.actions`); a click calls `o.onAction` with
 * the hunk's index. Nothing when there are no actions (a commit's diff).
 */
export const hunkActions = (o: HunkButtons): Extension => {
  if (o.actions.length === 0 || o.marks.length === 0) return [];
  const busy: Busy = { on: false };
  return [
    gutter({
      class: 'cm-hunk-gutter',
      markers: (view) => {
        const doc = view.state.doc;
        return RangeSet.of(
          o.marks
            .filter((m) => m.line >= 1 && m.line <= doc.lines)
            .map((m) => new HunkMarker(m, o, busy).range(doc.line(m.line).from)),
          true,
        );
      },
      initialSpacer: () => new Spacer(o.actions.length),
    }),
    hearButtons,
    hunkTheme,
  ];
};
