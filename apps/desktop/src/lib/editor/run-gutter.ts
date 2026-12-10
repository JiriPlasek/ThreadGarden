/**
 * The ▶ beside each script of a package.json, Makefile, justfile or deno.json
 * (Processes spec, "▶ in the editor"): a gutter button on the script's line
 * that starts it, or, when it runs already, shows its output. The scripts and
 * their lines come from the service (`processes.detect`); this only draws
 * them and says which was clicked. Part of the editor, which loads lazily.
 */
import { isRunnableFile } from '../files/runnable';
import { RangeSet, type Extension } from '@codemirror/state';
import { EditorView, GutterMarker, ViewPlugin, gutter } from '@codemirror/view';

/** A script's ▶: its 1-based line, its name, and whether it runs now. */
export type RunMark = { line: number; name: string; running: boolean };

export { isRunnableFile };

const runTitle = (m: RunMark): string =>
  m.running ? `${m.name} is running: show output` : `Run ${m.name}`;

const SVG = 'http://www.w3.org/2000/svg';

/** Lucide's play, drawn here: the editor's DOM isn't Svelte's. */
const icon = (): SVGElement => {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M6 3l14 9-14 9z');
  svg.append(path);
  return svg;
};

class RunMarker extends GutterMarker {
  constructor(
    readonly mark: RunMark,
    readonly onRun: (name: string) => void,
  ) {
    super();
  }

  override eq(other: RunMarker): boolean {
    return (
      other.mark.name === this.mark.name &&
      other.mark.running === this.mark.running &&
      other.onRun === this.onRun
    );
  }

  override toDOM(): HTMLElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `cm-run-button${this.mark.running ? ' cm-run-running' : ''}`;
    b.dataset.run = this.mark.name;
    const title = runTitle(this.mark);
    b.title = title;
    b.setAttribute('aria-label', title);
    b.append(icon());
    // The click mustn't move the cursor or take the focus from the text.
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', (e) => {
      e.preventDefault();
      this.onRun(this.mark.name);
    });
    return b;
  }
}

/** Keeps the gutter as wide as its button on lines without one. */
class Spacer extends GutterMarker {
  override toDOM(): HTMLElement {
    const s = document.createElement('span');
    s.className = 'cm-run-button';
    return s;
  }
}

/** Sized in the editor's own `em`, a line high: it sits on its line at every font size. */
const runTheme = EditorView.baseTheme({
  '.cm-run-button': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '1.25em',
    height: '1.6em',
    padding: '0',
    border: 'none',
    borderRadius: '0.25rem',
    background: 'transparent',
    font: 'inherit',
    color: 'var(--muted-foreground)',
    cursor: 'pointer',
  },
  'span.cm-run-button': { visibility: 'hidden' },
  '.cm-run-button svg': {
    width: '0.85em',
    height: '0.85em',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '2',
    strokeLinejoin: 'round',
    opacity: '0.7',
  },
  'button.cm-run-button:hover, button.cm-run-running': { color: 'var(--success-500)' },
  'button.cm-run-button:hover svg, button.cm-run-running svg': {
    fill: 'currentColor',
    opacity: '1',
  },
  'button.cm-run-button:focus-visible': {
    outline: '2px solid color-mix(in oklab, var(--ring) 50%, transparent)',
    outlineOffset: '-2px',
  },
});

/** The run buttons must be heard: CodeMirror hides its gutters from screen readers, this one stays. */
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
        if (!g.classList.contains('cm-run-gutter')) g.setAttribute('aria-hidden', 'true');
      }
    }
  },
);

/** The ▶ gutter: a button per mark, on its line; a click calls `onRun` with the script's name. */
export const runGutter = (marks: RunMark[], onRun: (name: string) => void): Extension => {
  if (marks.length === 0) return [];
  return [
    gutter({
      class: 'cm-run-gutter',
      markers: (view) => {
        const doc = view.state.doc;
        return RangeSet.of(
          marks
            .filter((m) => m.line >= 1 && m.line <= doc.lines)
            .map((m) => new RunMarker(m, onRun).range(doc.line(m.line).from)),
          true,
        );
      },
      initialSpacer: () => new Spacer(),
    }),
    hearButtons,
    runTheme,
  ];
};
