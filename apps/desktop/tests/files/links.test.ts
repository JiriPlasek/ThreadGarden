import { describe, expect, it } from 'vitest';
import {
  fileRefOf,
  findFileRefs,
  linkifyHtml,
  parseFileRef,
  projectPath,
  refLabel,
} from '../../src/lib/files/links';
import { renderMarkdown } from '../../src/lib/markdown';

const CWD = '/home/u/proj';
const WIN = 'C:\\Users\\me\\proj';

/** The refs found in prose, as labels. */
const found = (text: string, cwd = CWD): string[] =>
  findFileRefs(text, cwd).map((r) => refLabel(r.ref));

describe('paths in prose (Claude text and tool output)', () => {
  it.each([
    ['see src/greet.ts for it', 'src/greet.ts'],
    ['at src/greet.ts:12.', 'src/greet.ts:12'],
    ['lines src/greet.ts:5-9 here', 'src/greet.ts:5-9'],
    ['src/greet.ts#L5-9', 'src/greet.ts:5-9'],
    ['src/greet.ts#L5-L9', 'src/greet.ts:5-9'],
    ['src/greet.ts#L7', 'src/greet.ts:7'],
    ['src/greet.ts:12:5 (a column)', 'src/greet.ts:12'],
    ['/home/u/proj/src/a.ts:3', 'src/a.ts:3'],
    ['./src/a.ts', 'src/a.ts'],
    ['src/util/../a.ts', 'src/a.ts'],
    ['src/a.ts:12:const x = 1 (grep output)', 'src/a.ts:12'],
    ['(src/a.ts)', 'src/a.ts'],
    ['"src/a.ts", and', 'src/a.ts'],
    ['README.md:3 says', 'README.md:3'],
    ['mentioned @src/a.ts here', 'src/a.ts'],
    ['src/types.d.ts', 'src/types.d.ts'],
    ['.github/workflows/ci.yml', '.github/workflows/ci.yml'],
    ['src/a.ts(12,5): error TS2322', 'src/a.ts:12'],
    ['Program.cs(7): warning', 'Program.cs:7'],
  ])('links %j as %s', (text, label) => {
    expect(found(text)).toEqual([label]);
  });

  it.each([
    ['a bare name without a line', 'README.md is short'],
    ['words with dots', 'Node.js, e.g. this, i.e. that'],
    ['a URL', 'https://example.com/src/a.ts'],
    ['a URL with a port', 'http://localhost:3000/src/app.js'],
    ['a domain path', 'www.example.com/a.html and github.com/x/y.ts'],
    ['an email', 'mail a@b.com or me@x.org/a.ts'],
    ['an absolute path outside', '/etc/hosts.txt'],
    ['a sibling folder sharing the prefix', '/home/u/project2/a.ts'],
    ['a .. that leaves the folder', '../outside.ts and src/../../x.ts'],
    ['version numbers', 'v1.2.3 and 1.5/2.0'],
    ['a slash without a file', 'and/or, src/lib/'],
    ['a home path', '~/notes.md'],
    ['a call', 'call process.exit(1) to stop'],
    ['calls with numbers', 'Math.max(3) and Math.pow(2,3), then items.splice(0,1).'],
    ['a call at the end', 'it ends in arr.slice(1)'],
  ])('leaves %s alone', (_what, text) => {
    expect(found(text)).toEqual([]);
  });

  it('gives each match its place in the text', () => {
    const text = 'Edit src/a.ts:3 and src/b.ts.';
    const refs = findFileRefs(text, CWD);
    expect(refs.map((r) => text.slice(r.start, r.end))).toEqual(['src/a.ts:3', 'src/b.ts']);
  });

  it("takes a Windows chat's paths, either separator, any case", () => {
    expect(found('C:\\Users\\me\\proj\\src\\a.ts:4', WIN)).toEqual(['src/a.ts:4']);
    expect(found('c:/users/me/proj/src/a.ts', WIN)).toEqual(['src/a.ts']);
    expect(found('see src\\a.ts', WIN)).toEqual(['src/a.ts']);
    expect(found('D:\\other\\a.ts', WIN)).toEqual([]);
  });

  it('takes only relative paths when the folder is unknown', () => {
    expect(found('src/a.ts and /home/u/proj/b.ts', '')).toEqual(['src/a.ts']);
  });
  it("takes relative paths from a subfolder (a process's), as written from the folder the fallback", () => {
    expect(findFileRefs('src/a.ts:3', CWD, 'apps/web').map((r) => r.ref)).toEqual([
      { path: 'apps/web/src/a.ts', line: 3, fallback: 'src/a.ts' },
    ]);
    expect(
      findFileRefs('../lib/b.ts /home/u/proj/c.ts', CWD, 'apps/web').map((r) => r.ref),
    ).toEqual([{ path: 'apps/lib/b.ts' }, { path: 'c.ts' }]);
  });
});

describe('route paths with brackets in prose', () => {
  it.each([
    ['see src/routes/[slug]/+page.svelte for it', 'src/routes/[slug]/+page.svelte'],
    ['edit pages/[id].tsx now', 'pages/[id].tsx'],
    ['app/[...slug]/page.tsx', 'app/[...slug]/page.tsx'],
    ['app/[[...slug]]/page.tsx', 'app/[[...slug]]/page.tsx'],
    ['pages/blog/[...all].tsx.', 'pages/blog/[...all].tsx'],
    ['src/routes/[slug]/+page.svelte:12-20', 'src/routes/[slug]/+page.svelte:12-20'],
    ['src/routes/[slug]/+page.svelte#L4', 'src/routes/[slug]/+page.svelte:4'],
    ['(see src/routes/[slug]/+page.svelte)', 'src/routes/[slug]/+page.svelte'],
    ['[see pages/[id].tsx]', 'pages/[id].tsx'],
    ['[src/routes/[slug]/+page.svelte:2-3]', 'src/routes/[slug]/+page.svelte:2-3'],
    ['[src/a.ts]', 'src/a.ts'],
    ['/home/u/proj/src/routes/[slug]/+page.svelte:3', 'src/routes/[slug]/+page.svelte:3'],
  ])('links %j as %s', (text, label) => {
    expect(found(text)).toEqual([label]);
  });

  it('links only the path, not the punctuation around it', () => {
    const text = '(see src/routes/[slug]/+page.svelte) and [pages/[id].tsx].';
    const refs = findFileRefs(text, CWD);
    expect(refs.map((r) => text.slice(r.start, r.end))).toEqual([
      'src/routes/[slug]/+page.svelte',
      'pages/[id].tsx',
    ]);
  });

  it("takes a Windows chat's route paths", () => {
    expect(found('src\\routes\\[slug]\\+page.svelte:2', WIN)).toEqual([
      'src/routes/[slug]/+page.svelte:2',
    ]);
  });

  it.each([
    ['an index', 'array[i].length'],
    ['a citation', 'see [1] and [2]'],
    ['an index with an extension', 'items[0].ts'],
    ['an index with a line', 'items[0].ts:3'],
    ['a folder only', 'src/routes/[slug]/'],
    ['unbalanced brackets', 'src/a]b.ts and src/[a.ts'],
  ])('leaves %s alone', (_what, text) => {
    expect(found(text)).toEqual([]);
  });
});

describe('a whole path (inline code, a link target)', () => {
  it.each([
    ['package.json', 'package.json'],
    ['src/a.ts:12', 'src/a.ts:12'],
    ['Makefile', 'Makefile'],
    ['.gitignore', '.gitignore'],
    ['./src/a.ts#L4', 'src/a.ts:4'],
    ['file:///home/u/proj/src/a.ts', 'src/a.ts'],
    ['src/routes/[slug]/+page.svelte:5', 'src/routes/[slug]/+page.svelte:5'],
    ['pages/[id].tsx', 'pages/[id].tsx'],
  ])('takes %j', (raw, label) => {
    const ref = parseFileRef(raw, CWD);
    expect(ref && refLabel(ref)).toBe(label);
  });

  it.each([
    'npm test',
    'https://x.dev/a.ts',
    'src/',
    '/etc/passwd',
    'foo()',
    '#anchor',
    '',
    'items[0].ts',
    '[id].tsx',
    'console.log(1)',
    'Math.pow(2,3)',
    // tsc's form only before its colon, in output.
    'src/a.ts(12,5)',
  ])('refuses %j', (raw) => {
    expect(parseFileRef(raw, CWD)).toBeNull();
  });
});

describe('projectPath', () => {
  it('keeps paths inside the folder and refuses the rest', () => {
    expect(projectPath('src/a.ts', CWD)).toBe('src/a.ts');
    expect(projectPath('/home/u/proj/src/a.ts', CWD)).toBe('src/a.ts');
    expect(projectPath('/home/u/proj', CWD)).toBeNull();
    expect(projectPath('/home/u/proj2/a.ts', CWD)).toBeNull();
    expect(projectPath('a/../../b.ts', CWD)).toBeNull();
    expect(projectPath('src/\0a.ts', CWD)).toBeNull();
  });
});

describe('linkifyHtml', () => {
  const links = (html: string): { text: string; ref: string | null }[] => {
    const t = document.createElement('template');
    t.innerHTML = linkifyHtml(html, CWD);
    return [...t.content.querySelectorAll('a')].map((a) => {
      const ref = fileRefOf(a);
      return { text: a.textContent ?? '', ref: ref && refLabel(ref) };
    });
  };

  it('links paths in text and whole inline code', () => {
    expect(links('<p>In <code>src/a.ts:3</code> and src/b.ts.</p>')).toEqual([
      { text: 'src/a.ts:3', ref: 'src/a.ts:3' },
      { text: 'src/b.ts', ref: 'src/b.ts' },
    ]);
    expect(links('<p>Open <code>package.json</code></p>')).toEqual([
      { text: 'package.json', ref: 'package.json' },
    ]);
  });

  it('leaves a call in inline code alone', () => {
    expect(links('<p>Run <code>console.log(1)</code> or process.exit(1).</p>')).toEqual([]);
  });

  it('never links inside code blocks or existing links', () => {
    expect(links('<pre><code>import x from "src/a.ts";\n</code></pre>')).toEqual([]);
    expect(links('<p><a href="https://x.dev">src/a.ts</a></p>')).toEqual([
      { text: 'src/a.ts', ref: null },
    ]);
  });

  it('turns a link to a path of the folder into a file link', () => {
    expect(links('<p><a href="src/a.ts#L4">here</a></p>')).toEqual([
      { text: 'here', ref: 'src/a.ts:4' },
    ]);
  });

  it('links route paths in rendered markdown prose', () => {
    expect(
      links(renderMarkdown('Edit src/routes/[slug]/+page.svelte:12-20 and pages/[id].tsx.')),
    ).toEqual([
      { text: 'src/routes/[slug]/+page.svelte:12-20', ref: 'src/routes/[slug]/+page.svelte:12-20' },
      { text: 'pages/[id].tsx', ref: 'pages/[id].tsx' },
    ]);
    expect(
      links(renderMarkdown('In `app/[...slug]/page.tsx` (see [1]) or array[i].length')),
    ).toEqual([{ text: 'app/[...slug]/page.tsx', ref: 'app/[...slug]/page.tsx' }]);
  });

  it('leaves markdown links with brackets as they were', () => {
    expect(links(renderMarkdown('[src/routes/[slug]/+page.svelte](https://x.dev)'))).toEqual([
      { text: 'src/routes/[slug]/+page.svelte', ref: null },
    ]);
    // Rendering keeps only http(s) targets, so a relative one is a plain link.
    expect(links(renderMarkdown('[the page](pages/[id].tsx)'))).toEqual([
      { text: 'the page', ref: null },
    ]);
    expect(links(renderMarkdown('see [1] and [src/a.ts]'))).toEqual([
      { text: 'src/a.ts', ref: 'src/a.ts' },
    ]);
  });

  it('turns a link to a route path of the folder into a file link', () => {
    expect(links('<p><a href="pages/%5Bid%5D.tsx#L3">here</a></p>')).toEqual([
      { text: 'here', ref: 'pages/[id].tsx:3' },
    ]);
  });

  it('keeps text escaped', () => {
    const t = document.createElement('template');
    t.innerHTML = linkifyHtml('<p>a &lt;b&gt; src/a.ts</p>', CWD);
    expect(t.content.querySelector('p')!.textContent).toBe('a <b> src/a.ts');
    expect(t.content.querySelector('b')).toBeNull();
  });
});
