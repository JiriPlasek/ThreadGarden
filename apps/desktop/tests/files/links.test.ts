import { describe, expect, it } from 'vitest';
import {
  fileRefOf,
  findFileRefs,
  linkifyHtml,
  parseFileRef,
  projectPath,
  refLabel,
} from '../../src/lib/files/links';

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
});

describe('a whole path (inline code, a link target)', () => {
  it.each([
    ['package.json', 'package.json'],
    ['src/a.ts:12', 'src/a.ts:12'],
    ['Makefile', 'Makefile'],
    ['.gitignore', '.gitignore'],
    ['./src/a.ts#L4', 'src/a.ts:4'],
    ['file:///home/u/proj/src/a.ts', 'src/a.ts'],
  ])('takes %j', (raw, label) => {
    const ref = parseFileRef(raw, CWD);
    expect(ref && refLabel(ref)).toBe(label);
  });

  it.each(['npm test', 'https://x.dev/a.ts', 'src/', '/etc/passwd', 'foo()', '#anchor', ''])(
    'refuses %j',
    (raw) => {
      expect(parseFileRef(raw, CWD)).toBeNull();
    },
  );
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

  it('keeps text escaped', () => {
    const t = document.createElement('template');
    t.innerHTML = linkifyHtml('<p>a &lt;b&gt; src/a.ts</p>', CWD);
    expect(t.content.querySelector('p')!.textContent).toBe('a <b> src/a.ts');
    expect(t.content.querySelector('b')).toBeNull();
  });
});
