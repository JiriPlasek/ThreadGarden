/**
 * Blame in the real editor (CodeMirror): the faint line at the end of the
 * cursor's line after a short pause, "You · not committed yet" for a line
 * that differs from the saved file (unsaved edits mapped), the commit card
 * on hover, and the gutter (the first line of each run of a commit).
 */
import type { FileBlame } from '@threadgarden/protocol';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEditor, type EditorOptions } from '../../src/lib/editor/editor';
import { fullTime } from '../../src/lib/format/time';

const made: { destroy: () => void }[] = [];
afterEach(() => {
  for (const e of made.splice(0)) e.destroy();
  document.body.innerHTML = '';
});

const noRects = (): DOMRectList =>
  Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const DAY = 24 * 60 * 60 * 1000;
const ANA = 'a'.repeat(40);
const BO = 'b1c2d3e'.padEnd(40, '0');
const ANA_AT = Date.now() - 60 * DAY;
const BO_AT = Date.now() - 3 * DAY;

/** Ana wrote the first two lines, Bo the last two. */
const TEXT = 'one\ntwo\nthree\nfour\n';
const BLAME: FileBlame = {
  version: 'v0',
  lines: [{ commit: ANA }, { commit: ANA }, { commit: BO }, { commit: BO }],
  commits: {
    [ANA]: {
      author: 'Ana Wobble',
      authorMail: 'ana@example.com',
      time: ANA_AT,
      summary: 'Add greet',
      message: 'Add greet',
    },
    [BO]: {
      author: 'Bo Wobbletron',
      authorMail: 'bo@example.com',
      time: BO_AT,
      summary: 'Shout three',
      message: 'Shout three\n\nLouder is better.',
    },
  },
};

const editor = async (o: Partial<EditorOptions> = {}, text = TEXT) => {
  const parent = document.createElement('div');
  document.body.append(parent);
  const copied: string[] = [];
  const handle = await createEditor({
    parent,
    path: 'src/greet.ts',
    name: 'greet.ts',
    text,
    base: () => text,
    readOnly: false,
    wrap: false,
    onChange: () => {},
    onSave: () => {},
    onSaveUnformatted: () => {},
    onFormat: () => {},
    onSwitcher: () => {},
    onCursor: () => {},
    copyText: async (t) => void copied.push(t),
    ...o,
  });
  made.push(handle);
  const view = EditorView.findFromDOM(parent.querySelector<HTMLElement>('.cm-editor')!)!;
  handle.setBlame(BLAME, text);
  const cursorTo = (line: number, column = 0) =>
    view.dispatch({ selection: { anchor: view.state.doc.line(line).from + column } });
  const inline = () => [...parent.querySelectorAll<HTMLElement>('.cm-blame-inline')];
  /** The inline text once it shows, with the line it is on. */
  const shown = async () => {
    await vi.waitFor(() => expect(inline()).toHaveLength(1));
    const el = inline()[0]!;
    return { text: el.textContent, line: el.closest('.cm-line')?.textContent };
  };
  const markers = () =>
    [...parent.querySelectorAll<HTMLElement>('.cm-blame-gutter .cm-gutterElement')].filter(
      (el) => el.querySelector('.cm-blame-marker') !== null,
    );
  return { handle, view, parent, copied, cursorTo, inline, shown, markers };
};

describe('blame on the cursor line', () => {
  it("shows the line's author, age and commit title after a short pause", async () => {
    const e = await editor();
    e.cursorTo(3);
    expect(await e.shown()).toEqual({
      text: 'Bo Wobbletron, 3d ago · Shout three',
      line: 'threeBo Wobbletron, 3d ago · Shout three',
    });
    // Moving on: gone at once, back for the new line after the pause.
    e.cursorTo(1);
    expect(e.inline()).toHaveLength(0);
    expect((await e.shown()).text).toBe('Ana Wobble, 1mo ago · Add greet');
  });

  it('a line that differs from the saved file reads "You · not committed yet"', async () => {
    const e = await editor();
    e.cursorTo(2);
    expect((await e.shown()).text).toBe('Ana Wobble, 1mo ago · Add greet');
    e.view.dispatch({ changes: { from: e.view.state.doc.line(2).to, insert: '!' } });
    await vi.waitFor(() => expect(e.inline()[0]?.textContent).toBe('You · not committed yet'));
    // Typed back to what is saved: its commit again.
    const end = e.view.state.doc.line(2).to;
    e.view.dispatch({ changes: { from: end - 1, to: end } });
    await vi.waitFor(() =>
      expect(e.inline()[0]?.textContent).toBe('Ana Wobble, 1mo ago · Add greet'),
    );
  });

  it('follows unsaved edits: lines typed above move their blame down', async () => {
    const e = await editor();
    e.view.dispatch({ changes: { from: 0, insert: 'zero\nhalf\n' } });
    e.cursorTo(1);
    expect((await e.shown()).text).toBe('You · not committed yet');
    e.cursorTo(5);
    expect(await e.shown()).toEqual({
      text: 'Bo Wobbletron, 3d ago · Shout three',
      line: 'threeBo Wobbletron, 3d ago · Shout three',
    });
    // A new line typed after a line (Enter at its end): the line keeps its commit.
    e.view.dispatch({ changes: { from: e.view.state.doc.line(5).to, insert: '\nnew' } });
    e.cursorTo(5);
    expect((await e.shown()).text).toBe('Bo Wobbletron, 3d ago · Shout three');
    e.cursorTo(6);
    expect((await e.shown()).text).toBe('You · not committed yet');
  });

  it('hovering the text shows the commit: short hash to copy, author, date, message', async () => {
    const e = await editor();
    e.cursorTo(4);
    await e.shown();
    e.inline()[0]!.dispatchEvent(new MouseEvent('mouseenter'));
    const card = await vi.waitFor(() => {
      const c = e.parent.querySelector<HTMLElement>('.cm-blame-card');
      expect(c).not.toBeNull();
      return c!;
    });
    expect(card.textContent).toContain('b1c2d3e');
    expect(card.textContent).not.toContain(BO);
    expect(card.textContent).toContain('Bo Wobbletron');
    expect(card.textContent).toContain('bo@example.com');
    expect(card.textContent).toContain(fullTime(BO_AT));
    expect(card.querySelector('.cm-blame-message')?.textContent).toBe(
      'Shout three\n\nLouder is better.',
    );
    card.querySelector<HTMLButtonElement>('button[aria-label="Copy commit hash"]')!.click();
    await vi.waitFor(() => expect(e.copied).toEqual([BO]));
  });

  it('turned off, never shows', async () => {
    const e = await editor({ blameInline: false });
    e.cursorTo(3);
    await new Promise((r) => setTimeout(r, 300));
    expect(e.inline()).toHaveLength(0);
    e.handle.setBlameInline(true);
    expect((await e.shown()).text).toBe('Bo Wobbletron, 3d ago · Shout three');
    e.handle.setBlameInline(false);
    expect(e.inline()).toHaveLength(0);
  });

  it('shows nothing without blame', async () => {
    const e = await editor();
    e.handle.setBlame(null, TEXT);
    e.cursorTo(3);
    await new Promise((r) => setTimeout(r, 300));
    expect(e.inline()).toHaveLength(0);
  });
});

describe('blame through line edits', () => {
  const BO_TEXT = 'Bo Wobbletron, 3d ago · Shout three';
  const ANA_TEXT = 'Ana Wobble, 1mo ago · Add greet';
  const at = async (e: Awaited<ReturnType<typeof editor>>, line: number) => {
    e.cursorTo(line);
    return (await e.shown()).text;
  };

  it('deleting a whole line leaves the next line its commit', async () => {
    const e = await editor();
    const doc = e.view.state.doc;
    e.view.dispatch({ changes: { from: doc.line(2).from, to: doc.line(3).from } });
    expect(await at(e, 2)).toBe(BO_TEXT);
    expect(await at(e, 1)).toBe(ANA_TEXT);
    expect(await at(e, 3)).toBe(BO_TEXT);
  });

  it('undo puts every line back with its commit', async () => {
    const e = await editor();
    const doc = e.view.state.doc;
    e.view.dispatch({ changes: { from: doc.line(2).from, to: doc.line(3).from } });
    e.view.dispatch({ changes: { from: 0, insert: 'new\n' } });
    undo(e.view);
    undo(e.view);
    expect(e.view.state.doc.toString()).toBe(TEXT);
    expect(await at(e, 2)).toBe(ANA_TEXT);
    expect(await at(e, 3)).toBe(BO_TEXT);
  });

  it('a duplicated line: one copy keeps the commit, the other is not committed yet', async () => {
    const e = await editor();
    e.view.dispatch({ changes: { from: e.view.state.doc.line(3).from, insert: 'three\n' } });
    const copies = [await at(e, 3), await at(e, 4)].sort();
    expect(copies).toEqual([BO_TEXT, 'You · not committed yet']);
    expect(await at(e, 5)).toBe(BO_TEXT);
  });
});

describe('the card from the keyboard', () => {
  const press = (target: Element, key: string, init: KeyboardEventInit = {}) =>
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );

  it("Alt+B opens the cursor line's card with Copy focused; Esc goes back to the editor", async () => {
    const e = await editor();
    e.cursorTo(3);
    e.handle.focus();
    const content = e.parent.querySelector('.cm-content')!;
    press(content, 'b', { code: 'KeyB', altKey: true });
    const copy = await vi.waitFor(() => {
      const b = e.parent.querySelector<HTMLButtonElement>(
        '.cm-blame-card button[aria-label="Copy commit hash"]',
      );
      expect(b).not.toBeNull();
      return b!;
    });
    expect(e.parent.querySelector('.cm-blame-card')?.textContent).toContain('Bo Wobbletron');
    await vi.waitFor(() => expect(document.activeElement).toBe(copy));
    press(copy, 'Escape');
    await vi.waitFor(() => expect(e.parent.querySelector('.cm-blame-card')).toBeNull());
    expect(e.view.hasFocus).toBe(true);
    // Never types into the file.
    expect(e.view.state.doc.toString()).toBe(TEXT);
  });
});

describe('the blame gutter', () => {
  it('shows each run of a commit on its first line, newest strongest', async () => {
    const e = await editor();
    expect(e.parent.querySelector('.cm-blame-gutter')).toBeNull();
    e.handle.setBlameGutter(true);
    await vi.waitFor(() => expect(e.markers().length).toBeGreaterThanOrEqual(4));
    const rows = e.markers().map((el) => el.textContent);
    expect(rows.slice(0, 4)).toEqual(['Ana Wobble1mo', '', 'Bo Wobbletron3d', '']);
    const age = (i: number) => [...e.markers()[i]!.classList].find((c) => /age/.test(c));
    expect(age(0)).toBe(age(1));
    expect(age(2)).toBe('cm-blame-age-4');
    expect(age(0)).not.toBe(age(2));
    // Left of the line numbers.
    const gutters = [...e.parent.querySelectorAll('.cm-gutter')].map((g) => g.className);
    expect(gutters.findIndex((c) => c.includes('cm-blame-gutter'))).toBeLessThan(
      gutters.findIndex((c) => c.includes('cm-lineNumbers')),
    );
    e.handle.setBlameGutter(false);
    expect(e.parent.querySelector('.cm-blame-gutter')).toBeNull();
  });

  it('hovering an entry shows its commit card', async () => {
    const e = await editor({ blameGutter: true });
    await vi.waitFor(() => expect(e.markers().length).toBeGreaterThanOrEqual(4));
    e.markers()[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await vi.waitFor(() =>
      expect(e.parent.querySelector('.cm-blame-card')?.textContent).toContain('Ana Wobble'),
    );
  });

  it('an edited line shows as not committed', async () => {
    const e = await editor({ blameGutter: true });
    e.view.dispatch({ changes: { from: e.view.state.doc.line(2).to, insert: '!' } });
    await vi.waitFor(() =>
      expect(
        e
          .markers()
          .map((el) => el.textContent)
          .slice(0, 4),
      ).toEqual(['Ana Wobble1mo', 'Not committed yet', 'Bo Wobbletron3d', '']),
    );
  });
});
