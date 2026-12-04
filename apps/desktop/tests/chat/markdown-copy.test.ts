import { render } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import AssistantText from '../../src/lib/components/chat/items/AssistantText.svelte';
import { highlightMarkdown, renderMarkdown } from '../../src/lib/markdown';
import { copyMarkdownSelection, selectionMarkdown } from '../../src/lib/markdown-copy';

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

/** Selects `range`, or all of `root` (attached to the document first). */
const select = (root: HTMLElement, range?: Range): Selection => {
  if (!root.isConnected) document.body.append(root);
  const selected = range ?? document.createRange();
  if (!range) selected.selectNodeContents(root);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(selected);
  return selection;
};

/** A rendered assistant message, as AssistantText shows it. */
const message = (html: string): HTMLElement => {
  const root = document.createElement('div');
  root.className = 'md text-sm';
  root.innerHTML = html;
  return root;
};

/** Fires a copy event at `target` and returns what the handler put on the clipboard. */
const copy = (target: Element): { text: string | null; prevented: boolean } => {
  let text: string | null = null;
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { setData: (type: string, value: string) => type === 'text/plain' && (text = value) },
  });
  target.dispatchEvent(event);
  return { text, prevented: event.defaultPrevented };
};

const DATABASE =
  "## 2. Database\n\nUse a dedicated role.\n\n```sql\nCREATE ROLE umami LOGIN PASSWORD '<generated>';\nCREATE SCHEMA umami AUTHORIZATION umami;\n```";
const SQL =
  "```sql\nCREATE ROLE umami LOGIN PASSWORD '<generated>';\nCREATE SCHEMA umami AUTHORIZATION umami;\n```";

describe('copying a chat selection as Markdown', () => {
  it('copies a code block as a fence, without its language label or Copy button', () => {
    const { container } = render(AssistantText, {
      item: { id: 'm1', markdown: DATABASE, streaming: false },
    });
    const md = container.querySelector('.md') as HTMLElement;
    select(md);
    const { text, prevented } = copy(md);
    expect(prevented).toBe(true);
    expect(text).toContain('## 2\\. Database\n\nUse a dedicated role.\n\n' + SQL);
    expect(text).not.toContain('Copy');
  });

  it('does the same for a highlighted code block', async () => {
    const root = message(await highlightMarkdown(DATABASE));
    expect(root.querySelector('pre.shiki')).not.toBeNull();
    const md = selectionMarkdown(root, select(root))!;
    expect(md).toContain(SQL);
    expect(md).not.toContain('Copy');
  });

  it('keeps lists, links and headings, and fences code that contains backticks', () => {
    const root = message(
      renderMarkdown(
        '# Title\n\n- **one**\n- [docs](https://example.com)\n\n~~~ts\nconst x = `a`;\n~~~',
      ),
    );
    const md = selectionMarkdown(root, select(root))!;
    expect(md).toContain('# Title');
    expect(md).toMatch(/-\s+\*\*one\*\*/);
    expect(md).toContain('[docs](https://example.com)');
    expect(md).toContain('```ts\nconst x = `a`;\n```');
  });

  it('keeps GFM tables, task lists and code containing fences', () => {
    const root = message(
      renderMarkdown(
        '| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n\n~~~~md\n```ts\nx\n```\n~~~~',
      ),
    );
    const md = selectionMarkdown(root, select(root))!;
    expect(md).toMatch(/\| a\s*\| b\s*\|/);
    expect(md).toMatch(/\[x\]\s+done/);
    expect(md).toContain('````md\n```ts\nx\n```\n````');
  });

  it('copies only the selected words, with their formatting', () => {
    const root = message(renderMarkdown('before **selected words** after'));
    const text = root.querySelector('strong')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 8);
    expect(selectionMarkdown(root, select(root, range))).toBe('**selected**');
  });

  it('copies part of one code block as just that code', () => {
    const root = message(renderMarkdown(SQL));
    const code = root.querySelector('pre')!.firstChild!.firstChild!;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(code, 'CREATE ROLE umami'.length);
    expect(selectionMarkdown(root, select(root, range))).toBe('CREATE ROLE umami');
  });

  it('leaves a selection without Markdown to the browser', () => {
    const list = document.createElement('div');
    list.innerHTML = '<div class="whitespace-pre-wrap">a user\nmessage</div>';
    list.addEventListener('copy', copyMarkdownSelection);
    expect(selectionMarkdown(list, select(list))).toBeNull();
    expect(copy(list).prevented).toBe(false);
  });

  it('leaves a selection of just a code label to the browser', () => {
    const root = message(renderMarkdown(SQL));
    const range = document.createRange();
    range.selectNodeContents(root.querySelector('.code-lang')!);
    expect(selectionMarkdown(root, select(root, range))).toBeNull();
  });

  it('keeps a user message as written when the selection spans the reply too', () => {
    const list = document.createElement('div');
    list.innerHTML =
      '<div class="whitespace-pre-wrap">first line\nsecond *line*</div>' +
      `<div><div class="md">${renderMarkdown('- reply')}</div></div>`;
    list.addEventListener('copy', copyMarkdownSelection);
    select(list);
    const { text, prevented } = copy(list);
    expect(prevented).toBe(true);
    expect(text).toMatch(/^first line\nsecond \*line\*\n\n-\s+reply$/);
  });

  it('leaves collapsed or out-of-scope selections alone', () => {
    const root = message('abc');
    const selection = select(root);
    selection.collapse(root.firstChild, 1);
    expect(selectionMarkdown(root, selection)).toBeNull();
    expect(selectionMarkdown(message('x'), select(root))).toBeNull();
  });
});
