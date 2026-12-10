import { describe, expect, it } from 'vitest';
import { Text } from '@codemirror/state';
import { wrapSnippet } from '@threadgarden/protocol';
import { attachedTags, renderEditor, wholeChips } from '../../src/lib/components/composer/editor';
import {
  addSnippet,
  emptyAttachments,
  importMessage,
  keepNumbers,
  outgoing,
  restoreMessage,
  SNIPPET_MAX_LINES,
  snippetBlock,
  snippetLabel,
  snippetOf,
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
      {
        start: 4,
        end: 4 + label.length,
        label,
        number: 0,
        kind: 'snippet',
        id: expect.any(String),
      },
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
    const kept = snippetOf(state, label)!;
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

  it('replaces each badge in the message with its marked block, beside pastes', () => {
    const { state, label } = addSnippet(emptyAttachments(), greet);
    const id = Object.keys(state.snippets!)[0]!;
    state.pastes[1] = { text: 'log', id: 'abcd' };
    const sent = outgoing(`Look ${label} and [Pasted text #1 +1 lines]`, state);
    expect(sent.text).toBe(
      `Look \n\n${wrapSnippet(id, greet)}\n\n and \n\n<pasted_content id="abcd">\nlog\n</pasted_content id="abcd">\n\n`,
    );
    expect(wrapSnippet(id, greet)).toContain(snippetBlock(greet));
  });

  it('leaves a badge-looking text without an entry as typed', () => {
    expect(outgoing('see [src/a.ts:3]', emptyAttachments()).text).toBe('see [src/a.ts:3]');
  });

  it('takes paths with brackets (route folders) as chips and sends their code', () => {
    const route: ChatSnippet = {
      path: 'src/routes/[slug]/+page.svelte',
      from: 2,
      to: 4,
      text: '<h1>{data.title}</h1>',
    };
    const { state, label } = addSnippet(emptyAttachments(), route);
    expect(label).toBe('[src/routes/[slug]/+page.svelte:2-4]');
    const text = `See ${label}`;
    expect(attachedTags(text, state)).toEqual([
      expect.objectContaining({ start: 4, end: text.length, label, kind: 'snippet' }),
    ]);
    expect(outgoing(text, state).text).toContain('<h1>{data.title}</h1>');
  });

  it('keeps two snippets of the same lines apart', () => {
    const first = addSnippet(emptyAttachments(), greet);
    const edited = { ...greet, text: 'changed' };
    const second = addSnippet(first.state, edited);
    expect(second.label).toBe('[src/greet.ts:5-9 #2]');
    const sent = outgoing(`${first.label} ${second.label}`, second.state).text;
    expect(sent).toContain('Hello, ${who}!');
    expect(sent).toContain('changed');
    // The same lines with the same text again are the same badge.
    expect(addSnippet(second.state, { ...greet }).label).toBe(first.label);
  });
});

describe('Add to chat: a sent or saved snippet comes back as its badge', () => {
  const route: ChatSnippet = {
    path: 'src/routes/[slug]/+page.svelte',
    from: 1,
    to: 1,
    text: 'x',
    side: 'before',
  };

  it('restores the badges of a draft or a sent message', () => {
    let state = emptyAttachments();
    const a = addSnippet(state, greet);
    const b = addSnippet(a.state, { ...greet, text: 'changed' });
    const c = addSnippet(b.state, route);
    state = c.state;
    state.pastes[1] = { text: 'log', id: 'abcd' };
    const text = `Why ${a.label} and ${b.label}, ${c.label} [Pasted text #1 +1 lines]?`;
    const restored = restoreMessage(outgoing(text, state).text);
    expect(restored.text).toBe(text);
    expect(attachedTags(restored.text, restored.attachments).map((t) => t.kind)).toEqual([
      'snippet',
      'snippet',
      'snippet',
      'paste',
    ]);
    // And sent again, it is the same message.
    expect(outgoing(restored.text, restored.attachments).text).toBe(outgoing(text, state).text);
  });

  it('keeps a snippet whose text holds a paste marker as a snippet', () => {
    const odd = { ...greet, text: '<pasted_content id="abcd">\nx\n</pasted_content id="abcd">' };
    const { state, label } = addSnippet(emptyAttachments(), odd);
    const restored = restoreMessage(outgoing(label, state).text);
    expect(restored.text).toBe(label);
    expect(Object.keys(restored.attachments.pastes)).toEqual([]);
  });

  it('keeps meaning the same lines next to a registry that has other ones (phone, import)', () => {
    const mine = addSnippet(emptyAttachments(), greet);
    const theirs = restoreMessage(
      outgoing(mine.label, addSnippet(emptyAttachments(), { ...greet, text: 'old' }).state).text,
    );
    const kept = keepNumbers(theirs, mine.state);
    expect(kept.text).toBe('[src/greet.ts:5-9 #2]');
    expect(outgoing(`${mine.label} ${kept.text}`, kept.attachments).text).toContain('old');
    expect(outgoing(mine.label, kept.attachments).text).toContain('Hello, ${who}!');

    const wire = outgoing(
      mine.label,
      addSnippet(emptyAttachments(), { ...greet, text: 'old' }).state,
    ).text;
    const imported = importMessage(wire, [], mine.label, mine.state);
    expect(imported.text).toBe('[src/greet.ts:5-9 #2]');
    expect(outgoing(imported.text, imported.attachments).text).toContain('old');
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

describe('Add to chat: process output', () => {
  const lines = (n: number): string =>
    Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
  const dev: ChatSnippet = {
    kind: 'output',
    name: 'dev',
    command: 'pnpm dev',
    folder: '',
    text: lines(40),
  };

  it('reads as the name and the number of lines', () => {
    expect(snippetLabel(dev)).toBe('[dev output · 40 lines]');
    expect(snippetLabel({ ...dev, text: 'one' })).toBe('[dev output · 1 line]');
  });

  it('gives a second output of the same name its own badge', () => {
    const first = addSnippet(emptyAttachments(), dev);
    const second = addSnippet(first.state, { ...dev, text: lines(39) + '\nother' });
    expect(first.label).toBe('[dev output · 40 lines]');
    expect(second.label).toBe('[dev output · 40 lines #2]');
    // The same output again is the badge already there.
    expect(addSnippet(second.state, dev).label).toBe(first.label);
  });

  it('is cut to its last 200 lines', () => {
    const { state, label } = addSnippet(emptyAttachments(), { ...dev, text: lines(300) });
    expect(label).toBe('[dev output · 200 lines]');
    const kept = snippetOf(state, label)!;
    expect(kept.text.split('\n')[0]).toBe('line 101');
    expect(kept.text.split('\n').at(-1)).toBe('line 300');
  });

  it('goes out as a process_output block and reads back as its badge', () => {
    const { state, label } = addSnippet(emptyAttachments(), { ...dev, folder: 'api' });
    const wire = outgoing(`See ${label}`, state).text;
    expect(wire).toContain('<process_output id="');
    expect(wire).toContain('dev · pnpm dev · api');
    const restored = restoreMessage(wire);
    expect(restored.text).toBe(`See ${label}`);
    expect(Object.values(restored.attachments.snippets!)[0]).toMatchObject({
      kind: 'output',
      name: 'dev',
      folder: 'api',
      text: lines(40),
    });
  });
});
