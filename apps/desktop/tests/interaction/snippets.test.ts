import { describe, expect, it } from 'vitest';
import { Text } from '@codemirror/state';
import { attachedTags, renderEditor, wholeChips } from '../../src/lib/components/composer/editor';
import {
  addSnippet,
  emptyAttachments,
  outgoing,
  SNIPPET_MAX_LINES,
  snippetBlock,
  snippetLabel,
  type ChatSnippet,
} from '../../src/lib/components/composer/tags';
import { linesOf } from '../../src/lib/editor/selection';

const greet: ChatSnippet = {
  path: 'src/greet.ts',
  from: 5,
  to: 9,
  text: 'const who = name.trim();\nreturn `Hello, ${who}!`;',
};

describe('Add to chat: the snippet badge', () => {
  it('reads as the path and lines', () => {
    expect(snippetLabel(greet)).toBe('[src/greet.ts:5-9]');
    expect(snippetLabel({ ...greet, to: 5 })).toBe('[src/greet.ts:5]');
    expect(snippetLabel({ ...greet, side: 'before' })).toBe('[src/greet.ts:5-9 (before)]');
  });

  it('goes into the registry and is a chip in the box', () => {
    const { state, label } = addSnippet(emptyAttachments(), greet);
    expect(label).toBe('[src/greet.ts:5-9]');
    const text = `Why ${label} here?`;
    expect(attachedTags(text, state)).toEqual([
      { start: 4, end: 4 + label.length, label, number: 0, kind: 'snippet' },
    ]);
    // Without its registry entry the same text is just text.
    expect(attachedTags(text, emptyAttachments())).toEqual([]);
    // A selection inside the chip takes all of it.
    expect(wholeChips(text, state, { start: 6, end: 6 })).toEqual({
      start: 4,
      end: 4 + label.length,
    });
    const el = document.createElement('div');
    renderEditor(el, text, state);
    const chip = el.querySelector<HTMLElement>('[data-kind="snippet"]')!;
    expect(chip.textContent).toBe(label);
  });

  it('is cut to the first 200 lines, and its lines say so', () => {
    const long = Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join('\n');
    const { state, label } = addSnippet(emptyAttachments(), {
      path: 'a.ts',
      from: 11,
      to: 260,
      text: long,
    });
    expect(label).toBe(`[a.ts:11-${10 + SNIPPET_MAX_LINES}]`);
    const kept = state.snippets![label]!;
    expect(kept.text.split('\n')).toHaveLength(SNIPPET_MAX_LINES);
    expect(kept.text.endsWith('line 200')).toBe(true);
  });
});

describe('Add to chat: what is sent', () => {
  it('a quoted block headed by the path and lines, in a fence longer than any inside', () => {
    expect(snippetBlock(greet)).toBe(
      'src/greet.ts:5-9\n```ts\nconst who = name.trim();\nreturn `Hello, ${who}!`;\n```',
    );
    const fenced = snippetBlock({ path: 'README.md', from: 1, to: 3, text: '```js\nx\n```' });
    expect(fenced).toBe('README.md:1-3\n````md\n```js\nx\n```\n````');
    expect(snippetBlock({ ...greet, side: 'before' }).split('\n')[0]).toBe(
      'src/greet.ts:5-9 (before the changes)',
    );
    expect(snippetBlock({ path: 'Makefile', from: 2, to: 2, text: 'all:' })).toBe(
      'Makefile:2\n```\nall:\n```',
    );
  });

  it('replaces each badge in the message, beside pastes', () => {
    const { state, label } = addSnippet(emptyAttachments(), greet);
    state.pastes[1] = { text: 'log', id: 'abcd' };
    const sent = outgoing(`Look ${label} and [Pasted text #1 +1 lines]`, state);
    expect(sent.text).toBe(
      `Look \n\n${snippetBlock(greet)}\n\n and \n\n<pasted_content id="abcd">\nlog\n</pasted_content id="abcd">\n\n`,
    );
  });

  it('leaves a badge-looking text without an entry as typed', () => {
    expect(outgoing('see [src/a.ts:3]', emptyAttachments()).text).toBe('see [src/a.ts:3]');
  });
});

describe('Add to chat: which lines', () => {
  const doc = Text.of(['one', 'two', 'three', 'four']);
  const at = (line: number, col = 0): number => doc.line(line).from + col;

  it("takes the cursor's line when nothing is selected", () => {
    expect(linesOf(doc, at(2, 1), at(2, 1))).toEqual({ from: 2, to: 2, text: 'two' });
  });

  it('takes the selected text exactly, with its lines', () => {
    expect(linesOf(doc, at(2, 1), at(3, 2))).toEqual({ from: 2, to: 3, text: 'wo\nth' });
    // Backwards selections too.
    expect(linesOf(doc, at(3, 2), at(2, 1))).toEqual({ from: 2, to: 3, text: 'wo\nth' });
  });

  it('leaves out a last line the selection only reaches the start of', () => {
    expect(linesOf(doc, at(1), at(3))).toEqual({ from: 1, to: 2, text: 'one\ntwo\n' });
  });
});
