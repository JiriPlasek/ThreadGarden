/**
 * Copying a chat selection that includes rendered Markdown (`.md`, markdown.ts) puts
 * Markdown on the clipboard: Turndown with GFM keeps headings, lists, links, tables and
 * fenced code, and drops the code blocks' language label and Copy button, which are
 * Threadgarden's controls, not the message. The same cleaned selection goes along as
 * HTML, so rich editors still paste formatting. A selection inside one code block copies
 * just that code. A selection without Markdown is left to the browser's own copy.
 */
import TurndownService from 'turndown';
import { gfm } from '@joplin/turndown-plugin-gfm';

/** Marks text copied as written: the chat shows it with its own line breaks. */
const VERBATIM = 'data-copy-verbatim';

const converter = new TurndownService({
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  headingStyle: 'atx',
});
converter.use(gfm);
// Claude wrote the reply as Markdown without escapes; `2\.` or `snake\_case` would show
// their backslashes wherever the copy is pasted as plain text (a terminal, the composer).
converter.escape = (text: string): string => text;
converter.addRule('chatCode', {
  filter: 'pre',
  replacement: (_content, node) => {
    const element = node as HTMLElement;
    const text = element.textContent ?? '';
    if (element.hasAttribute(VERBATIM)) return `\n\n${text}\n\n`;
    const lang = element.closest('.code-block')?.getAttribute('data-lang') ?? '';
    const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
    const fence = '`'.repeat(longest + 1);
    return `\n\n${fence}${lang}\n${text.replace(/\n$/, '')}\n${fence}\n\n`;
  },
});

/** Text the browser's own copy leaves out: line numbers, diff marks, screen-reader text. */
const HIDDEN = '.select-none, .sr-only';

/** Replaces `element` with a block copied exactly as `text`. */
const verbatim = (element: Element, text: string): void => {
  const pre = document.createElement('pre');
  pre.setAttribute(VERBATIM, '');
  pre.textContent = text;
  element.replaceWith(pre);
};

/** The selection inside `root`, cleaned of the chat's controls; null when there is no Markdown in it. */
const selectedBox = (
  root: HTMLElement,
  range: Range,
  parent: Element | null,
): HTMLElement | null => {
  const content = range.cloneContents();
  content.querySelectorAll(HIDDEN).forEach((node) => node.remove());
  // The selected content inside clones of its ancestors up to `root`, which give it
  // meaning: a list item's list, a code block's language, the message being Markdown.
  let fragment: Node = content;
  for (
    let ancestor = parent;
    ancestor && root.contains(ancestor);
    ancestor = ancestor.parentElement
  ) {
    const wrapper = ancestor.cloneNode(false) as Element;
    // Part of a numbered list keeps its numbers: the clone holds only the selected items.
    if (ancestor instanceof HTMLOListElement) {
      const first = Array.from(ancestor.children).findIndex((li) => range.intersectsNode(li));
      if (first > 0) wrapper.setAttribute('start', String(ancestor.start + first));
    }
    wrapper.appendChild(fragment);
    fragment = wrapper;
  }
  const box = document.createElement('div');
  box.append(fragment);
  if (!box.querySelector('.md')) return null;
  box.querySelectorAll('.code-head, [data-copy-code]').forEach((node) => node.remove());
  // A path made a link (files/links.ts) is the reply's own text; its `#path` target only
  // means something inside Threadgarden.
  box.querySelectorAll('a[data-file-path]').forEach((a) => a.replaceWith(...a.childNodes));
  // An Edit's diff copies as its lines, one per row, indentation kept.
  for (const diff of box.querySelectorAll('[data-diff-mode]')) {
    const rows = Array.from(diff.querySelectorAll('[data-diff]:not([data-diff="empty"])'));
    verbatim(diff, rows.map((row) => row.textContent ?? '').join('\n'));
  }
  // A user's message (or thinking, a notice) selected along with a reply: Turndown would
  // join its lines.
  for (const element of box.querySelectorAll('.whitespace-pre-wrap')) {
    verbatim(element, element.textContent ?? '');
  }
  return box;
};

/** What a copy of the selection inside `root` puts on the clipboard; null for the browser's own copy. */
export const selectionCopy = (
  root: HTMLElement,
  selection: Selection,
): { markdown: string; html: string } | null => {
  if (selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const common = range.commonAncestorContainer;
  const parent = common instanceof Element ? common : common.parentElement;
  if (parent?.closest('.md pre')) return { markdown: range.toString(), html: '' };
  const box = selectedBox(root, range, parent);
  if (!box) return null;
  const html = box.innerHTML;
  const markdown = converter.turndown(box);
  return markdown ? { markdown, html } : null;
};

/** The selection inside `root` as Markdown; null when the browser's own copy should run. */
export const selectionMarkdown = (root: HTMLElement, selection: Selection): string | null =>
  selectionCopy(root, selection)?.markdown ?? null;

/** The chat's `copy` handler: synchronous, so Ctrl+C and the context menu both use it. */
export const copyMarkdownSelection = (event: ClipboardEvent): void => {
  if (event.defaultPrevented || !event.clipboardData) return;
  const selection = window.getSelection();
  if (!selection) return;
  const copied = selectionCopy(event.currentTarget as HTMLElement, selection);
  if (copied === null) return;
  event.clipboardData.setData('text/plain', copied.markdown);
  if (copied.html) event.clipboardData.setData('text/html', copied.html);
  event.preventDefault();
};
