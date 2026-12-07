/**
 * Go to definition: the project's own TypeScript (a real `typescript` package,
 * linked from the repo's node_modules into small temp projects), and the
 * fallback to search.
 */
import { existsSync, mkdirSync, realpathSync, symlinkSync, utimesSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Definitions, type DefinitionOptions } from '../../src/files/definition.js';
import { FileIndex } from '../../src/files/file-index.js';
import { git, hasGit, put, tmpProject } from './helpers.js';

// Building a language service takes a few seconds on a slow runner.
vi.setConfig({ testTimeout: 60_000 });

const TYPESCRIPT = path.dirname(createRequire(import.meta.url).resolve('typescript/package.json'));

/** Links the repo's `typescript` into `dir/node_modules`. */
const linkTypescript = (dir: string): void => {
  mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  symlinkSync(realpathSync(TYPESCRIPT), path.join(dir, 'node_modules', 'typescript'), 'junction');
};

/** A link from `dir/node_modules/<name>` to `target` (a monorepo's workspace package). */
const linkPackage = (dir: string, name: string, target: string): void => {
  const link = path.join(dir, 'node_modules', ...name.split('/'));
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(target, link, 'junction');
};

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'es2022',
    module: 'esnext',
    moduleResolution: 'bundler',
    lib: ['es2022'],
    types: [],
    strict: true,
    skipLibCheck: true,
  },
});

const made: Definitions[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) await d.close();
});

const definitions = (o: Partial<DefinitionOptions> = {}): Definitions => {
  const d = new Definitions({ index: new FileIndex(), tsTimeoutMs: 50_000, ...o });
  made.push(d);
  return d;
};

/** The 1-based line and column of the first `‸` in `marked`, and the text without it. */
const position = (marked: string) => {
  const at = marked.indexOf('‸');
  const before = marked.slice(0, at).split('\n');
  return {
    text: marked.slice(0, at) + marked.slice(at + 1),
    line: before.length,
    column: before.at(-1)!.length + 1,
  };
};

/** Asks where the name at `‸` in `marked` (the unsaved text of `rel`) is defined. */
const find = (d: Definitions, root: string, rel: string, marked: string) => {
  const p = position(marked);
  return d.find(root, rel, p.line, p.column, p.text);
};

describe('go to definition with TypeScript', () => {
  it('a local function, in the unsaved text', async () => {
    const root = tmpProject();
    linkTypescript(root);
    put(root, 'tsconfig.json', TSCONFIG);
    put(root, 'src/a.ts', '// saved without it\n');
    const r = await find(definitions(), root, 'src/a.ts', 'function greet() {}\n‸greet();\n');
    expect(r).toEqual({
      targets: [{ path: 'src/a.ts', line: 1, column: 10, preview: 'function greet() {}' }],
      via: 'typescript',
    });
  });

  it('an import from another file', async () => {
    const root = tmpProject();
    linkTypescript(root);
    put(root, 'tsconfig.json', TSCONFIG);
    put(root, 'src/b.ts', '// b\nexport const b = 1;\n');
    const text = "import { b } from './b';\nexport const a = ‸b + 1;\n";
    put(root, 'src/a.ts', text.replace('‸', ''));
    const r = await find(definitions(), root, 'src/a.ts', text);
    expect(r).toEqual({
      targets: [{ path: 'src/b.ts', line: 2, column: 14, preview: 'export const b = 1;' }],
      via: 'typescript',
    });
  });

  it('a JavaScript file with a jsconfig', async () => {
    const root = tmpProject();
    linkTypescript(root);
    put(root, 'jsconfig.json', JSON.stringify({ compilerOptions: { checkJs: false } }));
    put(root, 'lib/util.js', 'export function tidy(s) {\n  return s.trim();\n}\n');
    const text = "import { tidy } from './lib/util.js';\n‸tidy(' x ');\n";
    put(root, 'main.js', text.replace('‸', ''));
    const r = await find(definitions(), root, 'main.js', text);
    expect(r.via).toBe('typescript');
    expect(r.targets.map((t) => `${t.path}:${t.line}:${t.column}`)).toEqual(['lib/util.js:1:17']);
  });

  it("a monorepo: a sibling package's source, with the chat at the repo's root", async () => {
    const root = tmpProject();
    linkTypescript(root);
    put(root, 'package.json', JSON.stringify({ private: true }));
    put(
      root,
      'packages/lib/package.json',
      JSON.stringify({ name: '@wobble/lib', types: 'src/index.ts' }),
    );
    put(
      root,
      'packages/lib/src/index.ts',
      '\nexport function shared(): number {\n  return 1;\n}\n',
    );
    put(root, 'packages/app/tsconfig.json', TSCONFIG);
    linkPackage(
      path.join(root, 'packages', 'app'),
      '@wobble/lib',
      path.join(root, 'packages', 'lib'),
    );
    const text = "import { shared } from '@wobble/lib';\nexport const x = ‸shared();\n";
    put(root, 'packages/app/src/main.ts', text.replace('‸', ''));
    const r = await find(definitions(), root, 'packages/app/src/main.ts', text);
    expect(r).toEqual({
      targets: [
        {
          path: 'packages/lib/src/index.ts',
          line: 2,
          column: 17,
          preview: 'export function shared(): number {',
        },
      ],
      via: 'typescript',
    });
  });

  it('follows a solution-style tsconfig to the project that holds the file', async () => {
    const root = tmpProject();
    linkTypescript(root);
    put(
      root,
      'tsconfig.json',
      JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }] }),
    );
    put(
      root,
      'tsconfig.app.json',
      JSON.stringify({
        compilerOptions: { ...JSON.parse(TSCONFIG).compilerOptions, composite: true },
        include: ['src'],
      }),
    );
    put(root, 'src/b.ts', 'export const b = 1;\n');
    const text = "import { b } from './b';\nexport const a = ‸b;\n";
    put(root, 'src/a.ts', text.replace('‸', ''));
    const r = await find(definitions(), root, 'src/a.ts', text);
    expect(r.via).toBe('typescript');
    expect(r.targets.map((t) => `${t.path}:${t.line}`)).toEqual(['src/b.ts:1']);
  });

  /** An app that references a composite lib (`references`), importing it both ways. */
  const referencing = (built: boolean): string => {
    const root = tmpProject();
    linkTypescript(root);
    const options = JSON.parse(TSCONFIG).compilerOptions;
    put(
      root,
      'lib/tsconfig.json',
      JSON.stringify({
        compilerOptions: { ...options, composite: true, outDir: 'dist', rootDir: 'src' },
        include: ['src'],
      }),
    );
    put(
      root,
      'lib/package.json',
      JSON.stringify({ name: '@wobble/lib', types: 'dist/index.d.ts' }),
    );
    put(root, 'lib/src/index.ts', '\nexport function shared(): number {\n  return 1;\n}\n');
    if (built) put(root, 'lib/dist/index.d.ts', 'export declare function shared(): number;\n');
    put(
      root,
      'app/tsconfig.json',
      JSON.stringify({
        compilerOptions: options,
        include: ['src'],
        references: [{ path: '../lib' }],
      }),
    );
    linkPackage(path.join(root, 'app'), '@wobble/lib', path.join(root, 'lib'));
    return root;
  };

  for (const built of [false, true]) {
    it(`a project reference leads to its source (${built ? 'built' : 'not built'})`, async () => {
      const root = referencing(built);
      const d = definitions();
      const want = {
        targets: [
          {
            path: 'lib/src/index.ts',
            line: 2,
            column: 17,
            preview: 'export function shared(): number {',
          },
        ],
        via: 'typescript',
      };
      for (const from of ["'@wobble/lib'", "'../../lib/src/index'"]) {
        const text = `import { shared } from ${from};\nexport const x = ‸shared();\n`;
        put(root, 'app/src/main.ts', text.replace('‸', ''));
        expect(await find(d, root, 'app/src/main.ts', text)).toEqual(want);
      }
    });
  }

  it('reads the tsconfig again once it, or one it extends, has changed', async () => {
    const root = tmpProject();
    linkTypescript(root);
    const options = JSON.parse(TSCONFIG).compilerOptions;
    put(root, 'tsconfig.base.json', JSON.stringify({ compilerOptions: options }));
    put(
      root,
      'tsconfig.json',
      JSON.stringify({ extends: './tsconfig.base.json', include: ['src'] }),
    );
    put(root, 'src/b.ts', 'export const b = 1;\n');
    const text = "import { b } from '@x/b';\nexport const a = ‸b;\n";
    put(root, 'src/a.ts', text.replace('‸', ''));
    const d = definitions();
    // '@x/b' resolves nowhere yet: only the import itself.
    expect((await find(d, root, 'src/a.ts', text)).targets.map((t) => t.path)).not.toContain(
      'src/b.ts',
    );
    const base = put(
      root,
      'tsconfig.base.json',
      JSON.stringify({ compilerOptions: { ...options, paths: { '@x/*': ['./src/*'] } } }),
    );
    utimesSync(base, new Date(), new Date(Date.now() + 60_000));
    expect((await find(d, root, 'src/a.ts', text)).targets).toEqual([
      { path: 'src/b.ts', line: 1, column: 14, preview: 'export const b = 1;' },
    ]);
  });

  it("drops targets outside the chat's folder, and names where they are", async () => {
    const top = tmpProject();
    put(top, 'shared/far.ts', 'export const far = 1;\n');
    const root = path.join(top, 'app');
    linkTypescript(root);
    put(root, 'tsconfig.json', TSCONFIG);
    const text = "import { far } from '../shared/far';\nexport const a = ‸far;\n";
    put(root, 'a.ts', text.replace('‸', ''));
    const d = definitions();
    expect(await find(d, root, 'a.ts', text)).toEqual({
      targets: [],
      via: 'typescript',
      outside: 'far.ts',
    });
    // TypeScript's own declarations (in the linked package, outside the folder): by file name.
    expect(await find(d, root, 'a.ts', 'export const m = ‸Math.max(1, 2);\n')).toEqual({
      targets: [],
      via: 'typescript',
      outside: 'lib.es5.d.ts',
    });
  });
});

describe('go to definition falls back to search', () => {
  it('a broken tsconfig', async () => {
    const root = tmpProject();
    linkTypescript(root);
    put(root, 'tsconfig.json', '{ "compilerOptions": ');
    put(root, 'src/b.ts', 'export function helper() {}\n');
    const r = await find(
      definitions(),
      root,
      'src/a.ts',
      "import { helper } from './b';\n‸helper();\n",
    );
    expect(r.via).toBe('search');
    expect(r.targets.map((t) => `${t.path}:${t.line}`)).toEqual(['src/b.ts:1']);
  });

  it('a project without typescript', async () => {
    const root = tmpProject();
    put(root, 'tsconfig.json', TSCONFIG);
    put(root, 'src/b.ts', 'export function helper() {}\n');
    const r = await find(definitions(), root, 'src/a.ts', '‸helper();\n');
    expect(r.via).toBe('search');
    expect(r.targets.map((t) => t.path)).toEqual(['src/b.ts']);
  });

  it('finds the position by lines as TypeScript counts them', async () => {
    const root = tmpProject();
    const text = 'y = 1\rdef tidy(s):\u2028    pass\u2029tidy(2)\n';
    // Line 4, column 1: `tidy` only when CR, U+2028 and U+2029 each end a line.
    const r = await definitions().find(root, 'main.py', 4, 1, text);
    expect(r.targets.map((t) => `${t.path}:${t.line}`)).toEqual(['main.py:2']);
  });

  it('other languages always search', async () => {
    const root = tmpProject();
    linkTypescript(root);
    put(root, 'tools.py', 'def tidy(s):\n    return s\n');
    const r = await find(definitions(), root, 'main.py', '‸tidy(" a ")\n');
    expect(r).toEqual({
      targets: [{ path: 'tools.py', line: 1, column: 5, preview: 'def tidy(s):' }],
      via: 'search',
    });
  });

  it('a typescript without a language service (TypeScript 7) is loaded, then search', async () => {
    const root = tmpProject();
    const marker = path.join(root, 'loaded');
    put(
      root,
      'node_modules/typescript/package.json',
      JSON.stringify({ name: 'typescript', main: 'index.js' }),
    );
    put(
      root,
      'node_modules/typescript/index.js',
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');\nmodule.exports = {};\n`,
    );
    put(root, 'tsconfig.json', TSCONFIG);
    put(root, 'b.ts', 'export function helper() {}\n');
    const r = await find(definitions(), root, 'a.ts', '‸helper();\n');
    expect(existsSync(marker)).toBe(true);
    expect(r.via).toBe('search');
    expect(r.targets.map((t) => t.path)).toEqual(['b.ts']);
  });

  it.skipIf(!hasGit)("never loads the TypeScript of a repo git doesn't trust", async () => {
    const top = tmpProject();
    git(top, 'init', '-q');
    const marker = path.join(top, 'loaded');
    put(
      top,
      'node_modules/typescript/package.json',
      JSON.stringify({ name: 'typescript', main: 'index.js' }),
    );
    put(
      top,
      'node_modules/typescript/index.js',
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');\nmodule.exports = {};\n`,
    );
    const root = path.join(top, 'app');
    put(root, 'tsconfig.json', TSCONFIG);
    put(root, 'b.ts', 'export function helper() {}\n');
    const before = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
    try {
      const r = await find(definitions(), root, 'a.ts', '‸helper();\n');
      expect(r.via).toBe('search');
      expect(r.targets.map((t) => t.path)).toEqual(['b.ts']);
    } finally {
      if (before === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
      else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = before;
    }
    expect(existsSync(marker)).toBe(false);
  });

  it('a timeout: search now, and TypeScript keeps warming up for the next time', async () => {
    const root = tmpProject();
    linkTypescript(root);
    put(root, 'tsconfig.json', TSCONFIG);
    put(root, 'src/b.ts', 'export function helper() {}\n');
    const text = "import { helper } from './b';\n‸helper();\n";
    put(root, 'src/a.ts', text.replace('‸', ''));
    const opts: DefinitionOptions = { index: new FileIndex(), tsTimeoutMs: 1 };
    const d = new Definitions(opts);
    made.push(d);
    const first = await find(d, root, 'src/a.ts', text);
    expect(first.via).toBe('search');
    expect(first.targets.map((t) => t.path)).toEqual(['src/b.ts']);
    opts.tsTimeoutMs = 50_000;
    const next = await find(d, root, 'src/a.ts', text);
    expect(next.via).toBe('typescript');
  });
});
