import { render } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import AssistantText from '../../src/lib/components/chat/items/AssistantText.svelte';
import { linkifyHtml } from '../../src/lib/files/links';
import { highlightMarkdown, renderMarkdown } from '../../src/lib/markdown';
import {
  copyMarkdownSelection,
  copyableText,
  markdownPlainText,
  selectionMarkdown,
} from '../../src/lib/markdown-copy';
import { settings } from '../../src/lib/state/settings.svelte';

afterEach(() => {
  settings.copyMarkdown = true;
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
const copy = (
  target: Element,
): { text: string | null; html: string | null; prevented: boolean } => {
  const data: Record<string, string> = {};
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { setData: (type: string, value: string) => (data[type] = value) },
  });
  target.dispatchEvent(event);
  return {
    text: data['text/plain'] ?? null,
    html: data['text/html'] ?? null,
    prevented: event.defaultPrevented,
  };
};

/** A range from the start of `from` to the end of `to`. */
const between = (from: Node, to: Node): Range => {
  const range = document.createRange();
  range.setStartBefore(from);
  range.setEndAfter(to);
  return range;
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
    const { text, html, prevented } = copy(md);
    expect(prevented).toBe(true);
    expect(text).toContain('## 2. Database\n\nUse a dedicated role.\n\n' + SQL);
    expect(text).not.toContain('Copy');
    // Rich editors get the same selection as HTML, without the controls.
    expect(html).toContain('<h2');
    expect(html).toContain('CREATE ROLE umami');
    expect(html).not.toContain('Copy');
    expect(html).not.toContain('code-head');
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

  it('copies what Claude wrote without escaping it', () => {
    const root = message(renderMarkdown('## 2. Steps\n\nRename snake_case to 1 + 2 * 3.'));
    expect(selectionMarkdown(root, select(root))).toBe(
      '## 2. Steps\n\nRename snake_case to 1 + 2 * 3.',
    );
  });

  it('copies a path made a link as the text Claude wrote', () => {
    const html = linkifyHtml(
      renderMarkdown('Edit src/a.ts:12 and `package.json`, see [docs](https://x.dev).'),
      '/home/u/proj',
    );
    const root = message(html);
    expect(root.querySelectorAll('a[data-file-path]')).toHaveLength(2);
    expect(selectionMarkdown(root, select(root))).toBe(
      'Edit src/a.ts:12 and `package.json`, see [docs](https://x.dev).',
    );
  });

  it('keeps tool rows and badges, which are buttons, when the selection spans them', () => {
    const list = document.createElement('div');
    list.innerHTML =
      '<div class="whitespace-pre-wrap">see <button>[Pasted text #1]</button></div>' +
      '<div><button><span>Read</span> <span>src/a.ts</span></button></div>' +
      `<div><div class="md">${renderMarkdown('Done.')}</div></div>`;
    list.addEventListener('copy', copyMarkdownSelection);
    select(list);
    const { text } = copy(list);
    expect(text).toContain('see [Pasted text #1]');
    expect(text).toContain('Read src/a.ts');
    expect(text).toContain('Done.');
  });

  it('copies some rows of a table as a Markdown table', () => {
    const root = message(renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | x\\|y |'));
    const rows = root.querySelectorAll('tbody tr');
    const md = selectionMarkdown(root, select(root, between(rows[0]!, rows[1]!)))!;
    expect(md).not.toContain('<');
    const lines = md.split('\n');
    expect(lines[1]).toMatch(/^\| --- \| --- \|$/);
    expect(lines.slice(2)).toEqual([
      expect.stringMatching(/^\| 1\s+\| 2\s+\|$/),
      expect.stringMatching(/^\| 3\s+\| x\\\|y \|$/),
    ]);
  });

  it('keeps the numbers of part of a numbered list', () => {
    const root = message(renderMarkdown('1. one\n2. two\n3. three\n4. four'));
    const items = root.querySelectorAll('li');
    expect(selectionMarkdown(root, select(root, between(items[2]!, items[3]!)))).toMatch(
      /^3\.\s+three\n4\.\s+four$/,
    );
    const word = document.createRange();
    word.selectNodeContents(items[2]!.firstChild!);
    expect(selectionMarkdown(root, select(root, word))).toMatch(/^3\.\s+three$/);
  });

  it('copies a diff as its lines, without line numbers or marks', () => {
    const row = (type: string, no: string, mark: string, text: string): string =>
      `<div class="flex" data-diff="${type}"><span class="select-none">${no}</span>` +
      `<span class="select-none" aria-hidden="true">${mark}</span>` +
      `<span class="whitespace-pre">${text}</span></div>`;
    const list = document.createElement('div');
    list.innerHTML =
      `<div class="md">${renderMarkdown('Changed it:')}</div>` +
      '<div data-diff-mode="unified"><div class="min-w-max">' +
      row('del', '12', '-', '  const a = 1;') +
      row('add', '12', '+', '  const a = 2; // *new*') +
      '</div></div><span class="sr-only">Edit, finished</span>';
    expect(selectionMarkdown(list, select(list))).toBe(
      'Changed it:\n\n  const a = 1;\n  const a = 2; // *new*',
    );
  });

  it('leaves collapsed or out-of-scope selections alone', () => {
    const root = message('abc');
    const selection = select(root);
    selection.collapse(root.firstChild, 1);
    expect(selectionMarkdown(root, selection)).toBeNull();
    expect(selectionMarkdown(message('x'), select(root))).toBeNull();
  });
});

describe('with "Copy replies as Markdown" off', () => {
  it('leaves a selection of a reply to the browser', () => {
    settings.copyMarkdown = false;
    const { container } = render(AssistantText, {
      item: { id: 'm1', markdown: DATABASE, streaming: false },
    });
    const md = container.querySelector('.md') as HTMLElement;
    select(md);
    expect(copy(md)).toEqual({ text: null, html: null, prevented: false });
  });

  it("copies a turn's text as plain text, without Markdown's marks or code block controls", () => {
    settings.copyMarkdown = false;
    expect(copyableText(DATABASE)).toBe(
      "2. Database\n\nUse a dedicated role.\n\nCREATE ROLE umami LOGIN PASSWORD '<generated>';\nCREATE SCHEMA umami AUTHORIZATION umami;",
    );
    settings.copyMarkdown = true;
    expect(copyableText(DATABASE)).toBe(DATABASE);
  });
});

describe('Markdown as plain text', () => {
  it('drops emphasis, code marks and link targets', () => {
    expect(
      markdownPlainText('Here is the **greeting** helper, with a `name` [link](https://x.test).'),
    ).toBe('Here is the greeting helper, with a name link.');
  });

  it('marks list items, numbered lists keep their numbers and nested items stay under theirs', () => {
    expect(markdownPlainText('- one\n- two\n  - inner\n\n3. three\n4. four')).toBe(
      '• one\n• two\n   • inner\n\n3. three\n4. four',
    );
  });

  it('separates table cells with tabs and keeps line breaks and task boxes', () => {
    expect(markdownPlainText('| a | b |\n| - | - |\n| 1 | 2 |\n\n- [x] done\n- [ ] todo')).toBe(
      'a\tb\n1\t2\n\n• [x] done\n• [ ] todo',
    );
  });
});
