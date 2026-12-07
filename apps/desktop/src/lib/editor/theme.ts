/**
 * The editor's look, from the app's tokens: every colour is a CSS custom
 * property (`--background`, `--foreground`, `--code-*` …), so a change of
 * look or theme carries through without rebuilding anything. Part of the
 * editor, which loads lazily.
 */
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

const mix = (token: string, percent: number): string =>
  `color-mix(in oklab, var(${token}) ${percent}%, transparent)`;

const control = {
  height: '1.5rem',
  fontSize: '0.75rem',
  fontFamily: 'var(--font-sans)',
  borderRadius: 'calc(var(--radius) * 0.6)',
  border: '1px solid var(--border)',
  backgroundColor: 'var(--background)',
  color: 'var(--foreground)',
  backgroundImage: 'none',
  margin: '0 0.25rem 0 0',
  verticalAlign: 'middle',
};

const focusRing = {
  outline: `2px solid ${mix('--ring', 50)}`,
  outlineOffset: '0',
};

export const editorTheme: Extension = EditorView.theme({
  '&': {
    color: 'var(--code-foreground, var(--foreground))',
    backgroundColor: 'var(--background)',
    height: '100%',
    fontSize: '0.8125rem',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.6',
  },
  '.cm-content': {
    caretColor: 'var(--foreground)',
    padding: '0.5rem 0 2rem',
  },
  '.cm-line': { padding: '0 1rem 0 0.75rem' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--foreground)', borderLeftWidth: '2px' },
  '.cm-selectionBackground, ::selection': { backgroundColor: `${mix('--ring', 30)} !important` },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: `${mix('--ring', 40)} !important`,
  },
  '.cm-activeLine': { backgroundColor: mix('--muted', 45) },
  '.cm-gutters': {
    backgroundColor: 'var(--background)',
    color: 'var(--muted-foreground)',
    border: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 0.25rem 0 0.75rem',
    minWidth: '2.75rem',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--foreground)' },
  '.cm-foldGutter .cm-gutterElement': { padding: '0 0.25rem', opacity: '0.7' },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--muted)',
    border: '1px solid var(--border)',
    color: 'var(--muted-foreground)',
    padding: '0 0.25rem',
  },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: mix('--ring', 25),
    outline: `1px solid ${mix('--ring', 60)}`,
  },
  '.cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket': {
    backgroundColor: mix('--danger-500', 25),
  },
  '.cm-selectionMatch': { backgroundColor: mix('--ring', 18) },
  '.cm-searchMatch': {
    backgroundColor: mix('--needs-you-400', 30),
    outline: `1px solid ${mix('--needs-you-500', 60)}`,
  },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: mix('--needs-you-500', 55) },
  '.cm-specialChar': { color: 'var(--danger-500)' },

  // Search, replace and Go to line: the app's own small fields and buttons.
  '.cm-panels': {
    backgroundColor: 'var(--background)',
    color: 'var(--foreground)',
    fontFamily: 'var(--font-sans)',
  },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border)' },
  '.cm-panel': { padding: '0.375rem 0.5rem', fontSize: '0.75rem' },
  '.cm-panel.cm-search': { padding: '0.375rem 2rem 0.375rem 0.5rem' },
  '.cm-panel.cm-search label': {
    fontSize: '0.75rem',
    color: 'var(--muted-foreground)',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.25rem',
    marginRight: '0.5rem',
  },
  '.cm-panel.cm-search input[type=checkbox]': { accentColor: 'var(--primary)', margin: '0' },
  '.cm-textfield': {
    ...control,
    padding: '0 0.375rem',
    borderColor: 'var(--input)',
  },
  '.cm-textfield:focus': focusRing,
  '.cm-button': {
    ...control,
    padding: '0 0.5rem',
    cursor: 'pointer',
  },
  '.cm-button:hover': { backgroundColor: 'var(--muted)' },
  '.cm-button:active': { backgroundImage: 'none', backgroundColor: 'var(--accent)' },
  '.cm-button:focus-visible': focusRing,
  '.cm-panel button[name=close]': {
    color: 'var(--muted-foreground)',
    fontSize: '1rem',
    top: '0.3rem',
    right: '0.5rem',
    cursor: 'pointer',
  },
  '.cm-panel button[name=close]:hover': { color: 'var(--foreground)' },

  '.cm-tooltip': {
    backgroundColor: 'var(--popover)',
    color: 'var(--popover-foreground)',
    border: '1px solid var(--border)',
    borderRadius: 'calc(var(--radius) * 0.8)',
  },

  // Diffs (@codemirror/merge): the chat's own diff colours, whole lines (as the chat's diffs).
  '.cm-changedLine, .cm-inlineChangedLine': {
    backgroundColor: `${mix('--success-500', 12)} !important`,
  },
  '&.cm-merge-a .cm-changedLine, .cm-deletedChunk': {
    backgroundColor: `${mix('--danger-500', 12)} !important`,
  },
  '.cm-changedText': {
    background: `${mix('--success-500', 30)} !important`,
    borderRadius: '2px',
  },
  '&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText': {
    background: `${mix('--danger-500', 30)} !important`,
    borderRadius: '2px',
  },
  '.cm-deletedChunk': { paddingLeft: '0 !important' },
  '.cm-deletedChunk .cm-deletedLine': { padding: '0 1rem 0 0.75rem' },
  '&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter': {
    background: 'var(--danger-500) !important',
  },
  '&.cm-merge-b .cm-changedLineGutter, .cm-changedLineGutter': {
    background: 'var(--success-500) !important',
  },
  '.cm-collapsedLines': {
    color: 'var(--muted-foreground) !important',
    background: `${mix('--muted', 60)} !important`,
    fontFamily: 'var(--font-sans)',
    fontSize: '0.75rem',
    padding: '0.125rem 0.75rem !important',
  },
  '.cm-collapsedLines:hover': { color: 'var(--foreground) !important' },
});

/** Syntax colours: one of the look's code colours per kind of token. */
const highlightStyle = HighlightStyle.define([
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
    color: 'var(--code-comment)',
    fontStyle: 'italic',
  },
  {
    tag: [
      t.keyword,
      t.controlKeyword,
      t.definitionKeyword,
      t.moduleKeyword,
      t.operatorKeyword,
      t.modifier,
      t.self,
      t.tagName,
      t.heading,
    ],
    color: 'var(--code-keyword)',
  },
  { tag: t.heading, fontWeight: '600' },
  {
    tag: [t.string, t.special(t.string), t.regexp, t.character, t.inserted, t.monospace],
    color: 'var(--code-string)',
  },
  {
    tag: [t.number, t.bool, t.null, t.atom, t.constant(t.name), t.escape, t.unit, t.deleted],
    color: 'var(--code-number)',
  },
  {
    tag: [
      t.function(t.variableName),
      t.function(t.propertyName),
      t.function(t.definition(t.variableName)),
      t.attributeName,
      t.labelName,
      t.macroName,
      t.link,
    ],
    color: 'var(--code-function)',
  },
  {
    tag: [t.typeName, t.className, t.namespace, t.definition(t.typeName), t.annotation],
    color: 'var(--code-type)',
  },
  {
    tag: [t.propertyName, t.definition(t.propertyName), t.special(t.variableName)],
    color: 'var(--code-property)',
  },
  { tag: t.link, textDecoration: 'underline' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '600' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.invalid, color: 'var(--danger-500)' },
]);

export const editorHighlight: Extension = syntaxHighlighting(highlightStyle);
