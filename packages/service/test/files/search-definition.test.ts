/** Go to definition by search: git grep (or the folder walk) for definition patterns. */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileIndex } from '../../src/files/file-index.js';
import { identifierAt, searchDefinition } from '../../src/files/search-definition.js';
import { git, hasGit, put, tmpProject } from './helpers.js';

/** A git repo with `files`, all tracked. */
const repo = (files: Record<string, string>): string => {
  const root = tmpProject();
  git(root, 'init', '-q');
  for (const [rel, body] of Object.entries(files)) put(root, rel, body);
  git(root, 'add', '-A');
  return root;
};

/** Searches for the name at the first `@` in `text` (removed), as the file `rel`. */
const at = (root: string, rel: string, marked: string, index = new FileIndex()) => {
  const offset = marked.indexOf('@');
  const text = marked.slice(0, offset) + marked.slice(offset + 1);
  return searchDefinition(root, rel, text, offset, { index });
};

const paths = (targets: { path: string; line: number }[]) =>
  targets.map((t) => `${t.path}:${t.line}`);

describe('identifierAt', () => {
  it('takes the word around the offset, or null', () => {
    expect(identifierAt('foo(barBaz, 1)', 6)).toBe('barBaz');
    expect(identifierAt('foo(barBaz, 1)', 4)).toBe('barBaz');
    expect(identifierAt('foo(barBaz, 1)', 10)).toBe('barBaz');
    expect(identifierAt('a $store.x', 3)).toBe('$store');
    expect(identifierAt('x = 1', 1)).toBe('x');
    expect(identifierAt('x   = 1', 2)).toBeNull();
    expect(identifierAt('n = 42', 5)).toBeNull();
  });

  it('takes astral-plane letters whole (by code point)', () => {
    const text = 'let 𝒳y = 1'; // 𝒳 is two UTF-16 units, at 4 and 5
    for (const offset of [4, 5, 6, 7]) expect(identifierAt(text, offset)).toBe('𝒳y');
    expect(identifierAt('f(𝒳)', 4)).toBe('𝒳');
    expect(identifierAt('😀 x', 0)).toBeNull();
  });
});

describe('searchDefinition: lines as TypeScript counts them', () => {
  it('CR, CRLF, U+2028 and U+2029 each end a line of the open file', async () => {
    const text = 'y = 1\r\nz = 2\rdef tidy(s):\u2028    pass\u2029tidy(2)\n';
    const targets = await searchDefinition(
      tmpProject(),
      'main.py',
      text,
      text.lastIndexOf('tidy'),
      {
        index: new FileIndex(),
      },
    );
    expect(targets).toEqual([{ path: 'main.py', line: 3, column: 5, preview: 'def tidy(s):' }]);
  });
});

describe.skipIf(!hasGit)('searchDefinition with git grep', () => {
  it('Python: def and class', async () => {
    const root = repo({
      'pkg/util.py': 'import os\n\ndef parse_args(x):\n    return x\n\nclass Config:\n    pass\n',
      'main.py': 'from pkg.util import parse_args, Config\n',
    });
    const targets = await at(root, 'main.py', 'from pkg.util import parse_args\n@parse_args(1)\n');
    expect(targets).toEqual([
      { path: 'pkg/util.py', line: 3, column: 5, preview: 'def parse_args(x):' },
    ]);
    expect(paths(await at(root, 'main.py', 'c = @Config()\n'))).toEqual(['pkg/util.py:6']);
  });

  it('Rust: fn, struct, and a method in an impl', async () => {
    const root = repo({
      'src/lib.rs':
        'pub struct Thing;\n\nimpl Thing {\n    pub(crate) async fn size(&self) -> u8 { 1 }\n}\n\npub fn make_thing() -> Thing { Thing }\n',
    });
    expect(paths(await at(root, 'src/main.rs', 'let t = @make_thing();\n'))).toEqual([
      'src/lib.rs:7',
    ]);
    expect(paths(await at(root, 'src/main.rs', 'let t: @Thing;\n'))).toEqual(['src/lib.rs:1']);
    expect(paths(await at(root, 'src/main.rs', 't.@size();\n'))).toEqual(['src/lib.rs:4']);
  });

  it('Go: func, a method, a type', async () => {
    const root = repo({
      'server/server.go':
        'package server\n\ntype Server struct{}\n\nfunc (s *Server) Handle() {}\n\nfunc Serve(addr string) error { return nil }\n',
    });
    expect(paths(await at(root, 'main.go', 'server.@Serve(":80")\n'))).toEqual([
      'server/server.go:7',
    ]);
    expect(paths(await at(root, 'main.go', 's.@Handle()\n'))).toEqual(['server/server.go:5']);
    expect(paths(await at(root, 'main.go', 'var s server.@Server\n'))).toEqual([
      'server/server.go:3',
    ]);
  });

  it('Svelte and JS: function and const', async () => {
    const root = repo({
      'src/lib/format.js': 'export function formatDate(d) {\n  return d;\n}\n',
      'src/lib/consts.ts': '// limits\nexport const LIMIT = 5;\n',
      'src/lib/Card.svelte': '<script>\n  export let title = "";\n</script>\n',
    });
    const app = 'src/App.svelte';
    expect(paths(await at(root, app, '<p>{@formatDate(when)}</p>\n'))).toEqual([
      'src/lib/format.js:1',
    ]);
    expect(paths(await at(root, app, '<p>{@LIMIT}</p>\n'))).toEqual(['src/lib/consts.ts:2']);
    expect(paths(await at(root, app, '<Card @title="x" />\n'))).toEqual(['src/lib/Card.svelte:2']);
  });

  it('another language: the generic patterns', async () => {
    const root = repo({ 'scripts/util.lua': 'local x = 1\nfunction greet(name)\nend\n' });
    expect(paths(await at(root, 'scripts/main.lua', '@greet("a")\n'))).toEqual([
      'scripts/util.lua:2',
    ]);
  });

  it('ranks the same file first (its unsaved text), then what it imports, then the nearest', async () => {
    const root = repo({
      'far/deep/y/z.ts': 'export function helper() {}\n',
      'src/a/near.ts': 'export function helper() {}\n',
      'src/a/imported.ts': 'export function helper() {}\n',
      'src/a/x.ts': '// the saved text has no helper\n',
    });
    const text = "import { other } from './imported';\n\nfunction helper() {}\n@helper();\n";
    expect(paths(await at(root, 'src/a/x.ts', text))).toEqual([
      'src/a/x.ts:3',
      'src/a/imported.ts:1',
      'src/a/near.ts:1',
      'far/deep/y/z.ts:1',
    ]);
  });

  it('answers at most 20', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`m${String(i).padStart(2, '0')}.js`] = 'function dup() {}\n';
    const root = repo(files);
    expect(await at(root, 'main.js', '@dup()\n')).toHaveLength(20);
  });

  it('searches tracked files only', async () => {
    const root = repo({ 'a.py': 'x = 1\n' });
    put(root, 'scratch.py', 'def secret():\n    pass\n');
    expect(await at(root, 'main.py', '@secret()\n')).toEqual([]);
  });

  it('nothing for a position that is not on a name', async () => {
    const root = repo({ 'a.py': 'def f():\n    pass\n' });
    expect(await at(root, 'main.py', 'f(@ 1)\n')).toEqual([]);
  });

  it("is not changed by the user's grep settings", async () => {
    const top = repo({ 'app/pkg/util.py': 'def parse_args(x):\n    return x\n' });
    const loose = tmpProject();
    put(loose, 'lib/tools.py', 'def tidy(s):\n    return s\n');
    put(loose, 'node_modules/x/tools.py', 'def tidy(s):\n    pass\n');
    const config = path.join(tmpProject(), 'gitconfig');
    writeFileSync(
      config,
      '[grep]\n\tfullName = true\n\tcolumn = true\n\tfallbackToNoIndex = true\n',
    );
    const before = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      // The chat in a folder below the repo's top: paths from the chat's folder, no columns.
      expect(await at(path.join(top, 'app'), 'main.py', '@parse_args(1)\n')).toEqual([
        { path: 'pkg/util.py', line: 1, column: 5, preview: 'def parse_args(x):' },
      ]);
      // Not a repo: the file index's walk, never git searching every file (node_modules).
      expect(paths(await at(loose, 'main.py', '@tidy(1)\n'))).toEqual(['lib/tools.py:1']);
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = before;
    }
  });
});

describe('searchDefinition outside git', () => {
  it('walks the folder the way the file index does', async () => {
    const root = tmpProject();
    put(root, 'lib/tools.py', '\n\ndef tidy(s):\n    return s\n');
    put(root, 'node_modules/x/tools.py', 'def tidy(s):\n    pass\n');
    expect(paths(await at(root, 'main.py', '@tidy(" a ")\n'))).toEqual(['lib/tools.py:3']);
  });
});
