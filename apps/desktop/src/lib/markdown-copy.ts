/**
 * Copying a chat selection that includes rendered Markdown (`.md`, markdown.ts) puts
 * Markdown on the clipboard: Turndown with GFM keeps headings, lists, links, tables and
 * fenced code, and drops the code blocks' language label and Copy button, which are
 * Threadgarden's controls, not the message. A selection inside one code block copies just
 * that code. A selection without Markdown is left to the browser's own copy.
 */
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

/** Marks text copied as written: the chat shows it with its own line breaks. */
const VERBATIM = 'data-copy-verbatim';

const converter = new TurndownService({
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  headingStyle: 'atx',
});
converter.use(gfm);
converter.remove(['button']);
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

/** The selection inside `root` as Markdown; null when the browser's own copy should run. */
export const selectionMarkdown = (root: HTMLElement, selection: Selection): string | null => {
  if (selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const common = range.commonAncestorContainer;
  const parent = common instanceof Element ? common : common.parentElement;
  if (parent?.closest('.md pre')) return range.toString();
  // The selected content inside clones of its ancestors up to `root`, which give it
  // meaning: a list item's list, a code block's language, the message being Markdown.
  let fragment: Node = range.cloneContents();
  for (
    let ancestor = parent;
    ancestor && root.contains(ancestor);
    ancestor = ancestor.parentElement
  ) {
    const wrapper = ancestor.cloneNode(false);
    wrapper.appendChild(fragment);
    fragment = wrapper;
  }
  const box = document.createElement('div');
  box.append(fragment);
  if (!box.querySelector('.md')) return null;
  box.querySelectorAll('.code-head, button').forEach((node) => node.remove());
  // A user's message (or thinking, a notice) selected along with a reply: Turndown would
  // join its lines and escape what was typed.
  for (const element of box.querySelectorAll('.whitespace-pre-wrap')) {
    const pre = document.createElement('pre');
    pre.setAttribute(VERBATIM, '');
    pre.textContent = element.textContent;
    element.replaceWith(pre);
  }
  return converter.turndown(box) || null;
};

/** The chat's `copy` handler: synchronous, so Ctrl+C and the context menu both use it. */
export const copyMarkdownSelection = (event: ClipboardEvent): void => {
  if (event.defaultPrevented || !event.clipboardData) return;
  const selection = window.getSelection();
  if (!selection) return;
  const markdown = selectionMarkdown(event.currentTarget as HTMLElement, selection);
  if (markdown === null) return;
  event.clipboardData.setData('text/plain', markdown);
  event.preventDefault();
};
