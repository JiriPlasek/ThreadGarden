import { describe, expect, it } from 'vitest';
import {
  messagePreview,
  snippetBlocks,
  snippetBody,
  snippetRef,
  wrapSnippet,
  type FileSnippet,
} from '../src/index.js';

const greet: FileSnippet = {
  path: 'src/greet.ts',
  from: 5,
  to: 9,
  text: 'const who = name.trim();\nreturn `Hello, ${who}!`;',
};

describe('file snippets on the wire', () => {
  it('a body headed by the path and lines, in a fence longer than any inside', () => {
    expect(snippetBody(greet)).toBe(
      'src/greet.ts:5-9\n```ts\nconst who = name.trim();\nreturn `Hello, ${who}!`;\n```',
    );
    expect(snippetBody({ path: 'README.md', from: 1, to: 3, text: '```js\nx\n```' })).toBe(
      'README.md:1-3\n````md\n```js\nx\n```\n````',
    );
    expect(snippetBody({ ...greet, side: 'before' }).split('\n')[0]).toBe(
      'src/greet.ts:5-9 (before the changes)',
    );
    expect(snippetBody({ path: 'Makefile', from: 2, to: 2, text: 'all:' })).toBe(
      'Makefile:2\n```\nall:\n```',
    );
    expect(snippetRef(greet)).toBe('src/greet.ts:5-9');
  });

  it("an extension with a space or backtick doesn't break the fence, and reads back", () => {
    for (const path of ['notes.my file', 'a.x`y', 'a.c++ `x`']) {
      const s: FileSnippet = { path, from: 1, to: 1, text: 'hi' };
      const fenceLine = snippetBody(s).split('\n')[1]!;
      expect(fenceLine, path).toMatch(/^```[\w+#.-]*$/);
      const [block] = snippetBlocks(wrapSnippet('ab12', s));
      expect(block?.snippet, path).toEqual(s);
    }
    expect(snippetBody({ path: 'x.c++', from: 1, to: 1, text: 'y' }).split('\n')[1]).toBe('```c++');
  });

  it('reads back what it wrote, with the id, across paths with brackets', () => {
    const route: FileSnippet = {
      path: 'src/routes/[slug]/+page.svelte',
      from: 3,
      to: 3,
      text: '<h1>{data.title}</h1>',
      side: 'before',
    };
    const text = `Look${wrapSnippet('ab12', greet)}and${wrapSnippet('0f0f', route)}`;
    expect(snippetBlocks(text)).toEqual([
      { start: 4, end: 4 + wrapSnippet('ab12', greet).length, id: 'ab12', snippet: greet },
      expect.objectContaining({ id: '0f0f', snippet: route }),
    ]);
  });

  it('keeps empty text and text with fences intact', () => {
    for (const s of [
      { ...greet, text: '' },
      { ...greet, text: '```\ninner\n```\n\n' },
    ]) {
      expect(snippetBlocks(wrapSnippet('aaaa', s))[0]?.snippet).toEqual(s);
    }
  });

  it('leaves alone a block that is not one it wrote', () => {
    expect(snippetBlocks('<file_lines id="ab12">\nno header\n</file_lines id="ab12">')).toEqual([]);
    expect(snippetBlocks('<file_lines id="ab12">\nsrc/a.ts:1\n```\nx\n```')).toEqual([]);
  });

  it('previews a snippet as its path and lines', () => {
    expect(messagePreview(`Why\n\n${wrapSnippet('ab12', greet)}\n\nslow?`)).toBe(
      'Why\n\n[src/greet.ts:5-9]\n\nslow?',
    );
  });
});
