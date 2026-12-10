/**
 * A stand-in for `src/lib/editor/load` in component tests (jsdom has no
 * layout for CodeMirror): the editor is a textarea, the diff a pair of
 * `<pre>`s. `vi.mock('../../src/lib/editor/load', () => import('./fake-editor'))`.
 * `editors` and `diffs` hold what was made, newest last.
 */
import type { FileBlame } from '@threadgarden/protocol';
import type { DiffOptions, EditorOptions } from '../../src/lib/editor/editor';
import type { RunMark } from '../../src/lib/editor/run-gutter';
import { definitionKeyOf } from '../../src/lib/editor/definition-keys';
import { createSaveKeys } from '../../src/lib/editor/save-keys';
import { hunkActionLabel } from '../../src/lib/git/hunks';

export type FakeEditor = {
  options: EditorOptions;
  textarea: HTMLTextAreaElement;
  wrap: boolean;
  readOnly: boolean;
  searches: number;
  gotos: number;
  /** Texts put in by `replaceAll` (a format: one undo step in the real editor). */
  replaced: string[];
  destroyed: boolean;
  /** The lines asked to be shown (`revealLines`), in order. */
  revealed: { from: number; to: number }[];
  /** Where the cursor was put (`revealAt`, a definition), in order. */
  revealedAt: { line: number; column: number }[];
  /** What `selectedLines` answers (null: the first line). */
  selection: { from: number; to: number; text: string } | null;
  /** The blame last given (`setBlame`), with the saved text it describes. */
  blame: { data: FileBlame; base: string } | null;
  blameInline: boolean;
  blameGutter: boolean;
  /** The ▶ marks last given (`setRunMarks`). */
  runMarks: RunMark[];
};

export type FakeDiff = {
  options: DiffOptions;
  destroyed: boolean;
  /** What `selectedLines` answers (null: the first line after). */
  selection: { side: 'before' | 'after'; from: number; to: number; text: string } | null;
};

export const editors: FakeEditor[] = [];
export const diffs: FakeDiff[] = [];

/** Alt+K (Windows and Linux), as the real editor and diff bind it (`add-to-chat-key.ts`). */
const addToChatKey = (e: KeyboardEvent): boolean =>
  e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyK';

/** While set, `createEditor` waits for it (as the real one waits for its language). */
export const editorGate: { hold: Promise<void> | null } = { hold: null };

export const resetFakes = (): void => {
  editors.length = 0;
  diffs.length = 0;
  editorGate.hold = null;
};

const createEditor = async (o: EditorOptions) => {
  if (editorGate.hold) await editorGate.hold;
  const textarea = document.createElement('textarea');
  textarea.setAttribute('aria-label', `Contents of ${o.name}`);
  textarea.value = o.text;
  textarea.readOnly = o.readOnly;
  const made: FakeEditor = {
    options: o,
    textarea,
    wrap: o.wrap,
    readOnly: o.readOnly,
    searches: 0,
    gotos: 0,
    replaced: [],
    destroyed: false,
    revealed: [],
    revealedAt: [],
    selection: null,
    blame: null,
    blameInline: o.blameInline ?? true,
    blameGutter: o.blameGutter ?? false,
    runMarks: [],
  };
  const changed = (): void =>
    // The real editor hands over its document; the file takes any text.
    o.onChange(
      textarea.value as unknown as Parameters<EditorOptions['onChange']>[0],
      textarea.value !== o.base(),
    );
  textarea.addEventListener('input', changed);
  // The save and format keys, as the real editor installs them (jsdom isn't a Mac).
  const saveKeys = createSaveKeys(
    {
      save: () => o.onSave(),
      saveUnformatted: () => o.onSaveUnformatted(),
      format: () => o.onFormat(),
      openSwitcher: (typed) => o.onSwitcher(typed),
    },
    { mac: false },
  );
  textarea.addEventListener('focusout', () => saveKeys.cancel());
  textarea.addEventListener('keydown', (e) => {
    if (saveKeys.keydown(e)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (addToChatKey(e) && o.onAddToChat) {
      e.preventDefault();
      o.onAddToChat();
      return;
    }
    // Go to definition's keys, as the real editor takes them (`definition.ts`).
    const which = o.onDefinition ? definitionKeyOf(e, 'other') : null;
    if (which === 'definition') {
      const before = textarea.value.slice(0, textarea.selectionStart).split('\n');
      o.onDefinition!(before.length, before.at(-1)!.length + 1);
    } else if (which === 'back') o.onBack?.();
    else if (which === 'forward') o.onForward?.();
    if (which) e.preventDefault();
  });
  o.parent.append(textarea);
  editors.push(made);
  return {
    revealLines: (from: number, to: number) => void made.revealed.push({ from, to }),
    revealAt: (line: number, column: number) => {
      made.revealedAt.push({ line, column });
      const lines = textarea.value.split('\n');
      const at = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1;
      textarea.setSelectionRange(at, at);
    },
    selectedLines: () =>
      made.selection ?? { from: 1, to: 1, text: textarea.value.split('\n')[0] ?? '' },
    setText: (text: string) => void (textarea.value = text),
    replaceAll: (text: string) => {
      made.replaced.push(text);
      textarea.value = text;
      changed();
    },
    setWrap: (on: boolean) => void (made.wrap = on),
    setReadOnly: (on: boolean) => {
      made.readOnly = on;
      textarea.readOnly = on;
    },
    setBlame: (data: FileBlame | null, base: string) =>
      void (made.blame = data ? { data, base } : null),
    setBlameInline: (on: boolean) => void (made.blameInline = on),
    setBlameGutter: (on: boolean) => void (made.blameGutter = on),
    setRunMarks: (marks: RunMark[]) => void (made.runMarks = marks),
    openSearch: () => void made.searches++,
    gotoLine: () => void made.gotos++,
    focus: () => textarea.focus(),
    saveState: () => ({ text: textarea.value }),
    scrollTop: 0,
    destroy: () => {
      saveKeys.cancel();
      made.destroyed = true;
      textarea.remove();
    },
  };
};

const createDiff = async (o: DiffOptions) => {
  const box = document.createElement('div');
  box.dataset.fakeDiff = o.layout;
  const before = document.createElement('pre');
  before.dataset.side = 'before';
  before.textContent = o.before;
  const after = document.createElement('pre');
  after.dataset.side = 'after';
  after.textContent = o.after;
  box.append(before, after);
  // A git diff's hunk buttons, named as the real gutter names them (`hunk-actions.ts`).
  for (const m of o.hunks?.marks ?? []) {
    for (const a of o.hunks!.actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-label', hunkActionLabel(a, m.line));
      b.addEventListener('click', () => o.hunks!.onAction(m.index, a));
      box.append(b);
    }
  }
  box.tabIndex = 0;
  box.addEventListener('keydown', (e) => {
    if (addToChatKey(e) && o.onAddToChat) {
      e.preventDefault();
      o.onAddToChat();
    }
  });
  o.parent.append(box);
  const made: FakeDiff = { options: o, destroyed: false, selection: null };
  diffs.push(made);
  return {
    selectedLines: () =>
      made.selection ?? {
        side: 'after' as const,
        from: 1,
        to: 1,
        text: o.after.split('\n')[0] ?? '',
      },
    scrollTop: 0,
    destroy: () => {
      made.destroyed = true;
      box.remove();
    },
  };
};

export const loadEditor = async () => ({ createEditor, createDiff });
