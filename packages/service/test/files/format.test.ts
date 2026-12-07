/**
 * `files.format` (format on save): which of the project's tools runs for a
 * file, and running them without ever hanging or losing the text. The tools
 * are fake scripts in temp projects (node packages run with node; native
 * ones run through node by the `launch` seam), so every platform runs these.
 */
import { chmodSync, existsSync, readFileSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { FILES_ERRORS, FILE_TEXT_MAX } from '@threadgarden/protocol';
import { describe, expect, it, vi } from 'vitest';
import { ServiceError } from '../../src/errors.js';
import {
  FORMAT_RUNNING_MAX,
  formatContent,
  killTree,
  ownedByMe,
  type FormatOptions,
} from '../../src/files/format.js';
import { git, put, tmpProject } from './helpers.js';

const WIN = process.platform === 'win32';

/** What a fake tool saw: its arguments, folder and the env that matters. */
type Seen = { tool: string; argv: string[]; cwd: string; flat?: string; rustup?: string };

const logOf = (root: string): Seen[] => {
  const file = path.join(root, 'tool-log.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l)
    .map((l) => JSON.parse(l) as Seen);
};

/**
 * A script that reads stdin, logs what it saw to `<root>/tool-log.jsonl`,
 * then runs `body` (JS with `input` in scope; it writes the answer).
 */
const script = (root: string, tool: string, body: string): string => `
const fs = require('fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(path.join(root, 'tool-log.jsonl'))}, JSON.stringify({
    tool: ${JSON.stringify(tool)},
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    flat: process.env.ESLINT_USE_FLAT_CONFIG,
    rustup: process.env.RUSTUP_AUTO_INSTALL,
  }) + '\\n');
  ${body}
});
`;

/** A node package `name` in `<dir>/node_modules` whose bin `bin` runs `body`. */
const nodeTool = (
  dir: string,
  root: string,
  name: string,
  body: string,
  o: { bin?: string; version?: string; binField?: 'string' | 'object' } = {},
): void => {
  const binName = o.bin ?? name.split('/').pop()!;
  const binFile = `bin/${binName}.js`;
  put(
    dir,
    `node_modules/${name}/package.json`,
    JSON.stringify({
      name,
      version: o.version ?? '1.0.0',
      bin: o.binField === 'string' ? `./${binFile}` : { [binName]: `./${binFile}` },
    }),
  );
  put(dir, `node_modules/${name}/${binFile}`, script(root, binName, body));
};

/** A native program `name` at `rel` (made runnable); `launch` runs it through node. */
const nativeTool = (root: string, rel: string, name: string, body: string): string => {
  const file = put(root, rel, script(root, name, body));
  chmodSync(file, 0o755);
  return file;
};

/** Native fakes are scripts: started with node, as a real binary would be started directly. */
const launch: FormatOptions['launch'] = (program, args) => ({
  file: process.execPath,
  args: [program, ...args],
});

/** Options with PATH limited to `bin` (or nothing). */
const opts = (o: { bin?: string; timeoutMs?: number } = {}): FormatOptions => ({
  launch,
  env: { ...process.env, PATH: o.bin ?? '', Path: o.bin ?? '' },
  ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
});

const exe = (name: string): string => (WIN ? `${name}.exe` : name);
const venvBin = (name: string): string => (WIN ? `.venv/Scripts/${name}.exe` : `.venv/bin/${name}`);

const failure = async (p: Promise<unknown>): Promise<ServiceError> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof ServiceError) return err;
    throw err;
  }
  throw new Error('expected a ServiceError');
};

const UPPER = `process.stdout.write(input.toUpperCase());`;
const PREFIX = (tag: string) => `process.stdout.write(${JSON.stringify(tag)} + input);`;
/** An ESLint fake: answers like `--format json`; `fix` turns the input into the fixed text. */
const eslintBody = (fix: string | null, extra = '') => `
  const out = ${fix === null ? 'undefined' : `(${fix})(input)`};
  const result = { filePath: 'x', messages: [], errorCount: 0, fatalErrorCount: 0 ${extra} };
  if (out !== undefined && out !== input) result.output = out;
  process.stdout.write(JSON.stringify([result]));
`;

describe('formatContent: which tool runs', () => {
  it('runs Prettier from node_modules with node and its bin script, in the config folder', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(root, root, 'prettier', UPPER, { binField: 'string' });
    put(root, 'src/a.ts', 'const a = 1;\n');
    const r = await formatContent(root, 'src/a.ts', 'const a = 1;\n', 'lf', opts());
    expect(r).toEqual({ content: 'CONST A = 1;\n', tools: ['prettier'] });
    const [seen] = logOf(root);
    expect(seen!.argv).toEqual(['--stdin-filepath', path.join(root, 'src', 'a.ts')]);
    expect(seen!.cwd).toBe(root);
  });

  it('finds Prettier by a "prettier" key in package.json, and a hoisted node_modules', async () => {
    const top = tmpProject();
    // A monorepo: the git work tree's top holds node_modules.
    git(top, 'init', '-q');
    const root = path.join(top, 'app');
    put(root, 'package.json', JSON.stringify({ name: 'app', prettier: { semi: false } }));
    // Installed one level above the chat's folder (a workspace root): Node finds it there.
    nodeTool(top, root, 'prettier', UPPER);
    const r = await formatContent(root, 'a.js', 'x\n', 'lf', opts());
    expect(r).toEqual({ content: 'X\n', tools: ['prettier'] });
  });

  it('runs Biome for biome.json, dprint for dprint.json', async () => {
    const b = tmpProject();
    put(b, 'biome.json', '{}');
    nodeTool(b, b, '@biomejs/biome', UPPER, { bin: 'biome' });
    const rb = await formatContent(b, 'a.ts', 'b\n', 'lf', opts());
    expect(rb).toEqual({ content: 'B\n', tools: ['biome'] });
    expect(logOf(b)[0]!.argv).toEqual(['format', `--stdin-file-path=${path.join(b, 'a.ts')}`]);

    const d = tmpProject();
    put(d, 'dprint.json', '{}');
    nodeTool(d, d, 'dprint', UPPER);
    const rd = await formatContent(d, 'a.md', 'd\n', 'lf', opts());
    expect(rd).toEqual({ content: 'D\n', tools: ['dprint'] });
    expect(logOf(d)[0]!.argv).toEqual(['fmt', '--stdin', path.join(d, 'a.md')]);
  });

  it('the nearest config wins: a package with Biome inside a Prettier project', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(root, root, 'prettier', PREFIX('prettier:'));
    put(root, 'pkg/biome.jsonc', '{}');
    nodeTool(root, root, '@biomejs/biome', PREFIX('biome:'), { bin: 'biome' });
    const inner = await formatContent(root, 'pkg/a.ts', 'x', 'lf', opts());
    expect(inner).toEqual({ content: 'biome:x', tools: ['biome'] });
    const outer = await formatContent(root, 'a.ts', 'x', 'lf', opts());
    expect(outer).toEqual({ content: 'prettier:x', tools: ['prettier'] });
  });

  it('runs Prettier, then ESLint --fix on its output (stdin, dry run, JSON)', async () => {
    const root = tmpProject();
    put(root, '.prettierrc.json', '{}');
    put(root, 'eslint.config.mjs', 'export default [];');
    nodeTool(root, root, 'prettier', PREFIX('p:'));
    nodeTool(root, root, 'eslint', eslintBody(`(s) => s.replace('let', 'const')`), {
      version: '9.1.0',
    });
    const r = await formatContent(root, 'a.ts', 'let a = 1;\n', 'lf', opts());
    expect(r).toEqual({ content: 'p:const a = 1;\n', tools: ['prettier', 'eslint'] });
    const eslint = logOf(root).find((s) => s.tool === 'eslint')!;
    expect(eslint.argv).toEqual([
      '--stdin',
      '--stdin-filename',
      path.join(root, 'a.ts'),
      '--fix-dry-run',
      '--format',
      'json',
    ]);
    expect(eslint.cwd).toBe(root);
  });

  it('ESLint undoing Prettier: one pass each, ESLint has the last word', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    put(root, 'eslint.config.js', 'module.exports = [];');
    nodeTool(root, root, 'prettier', `process.stdout.write(input.replace(/"/g, "'"));`);
    nodeTool(root, root, 'eslint', eslintBody(`(s) => s.replace(/'/g, '"')`));
    const r = await formatContent(root, 'a.js', 'f("x");\n', 'lf', opts());
    expect(r).toEqual({ content: 'f("x");\n', tools: ['prettier', 'eslint'] });
    expect(logOf(root).map((s) => s.tool)).toEqual(['prettier', 'eslint']);
  });

  it('runs ESLint alone when the project has ESLint and no formatter', async () => {
    const root = tmpProject();
    put(root, 'eslint.config.mjs', 'export default [];');
    nodeTool(root, root, 'eslint', eslintBody(`(s) => s.replace('var', 'let')`));
    put(root, 'src/a.tsx', 'var a;\n');
    const r = await formatContent(root, 'src/a.tsx', 'var a;\n', 'lf', opts());
    expect(r).toEqual({ content: 'let a;\n', tools: ['eslint'] });
  });

  it('ESLint with nothing to fix, or ignoring the file, keeps the text', async () => {
    const root = tmpProject();
    put(root, 'package.json', JSON.stringify({ name: 'x', eslintConfig: {} }));
    nodeTool(
      root,
      root,
      'eslint',
      eslintBody(
        null,
        `, warningCount: 1, messages: [{ fatal: false, severity: 1, message: 'File ignored because of a matching ignore pattern.' }]`,
      ),
      { version: '8.57.0' },
    );
    put(root, 'gen/a.js', 'var a\n');
    const r = await formatContent(root, 'gen/a.js', 'var a\n', 'lf', opts());
    expect(r).toEqual({ content: 'var a\n', tools: ['eslint'] });
  });

  it('ESLint only for the files it lints: CSS gets Prettier alone', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    put(root, 'eslint.config.mjs', 'export default [];');
    nodeTool(root, root, 'prettier', UPPER);
    nodeTool(root, root, 'eslint', eslintBody(`(s) => 'eslint ran'`));
    const r = await formatContent(root, 'a.css', 'a{}\n', 'lf', opts());
    expect(r).toEqual({ content: 'A{}\n', tools: ['prettier'] });
  });

  it('a legacy .eslintrc with ESLint 9 runs with flat config off; a flat config with ESLint 8 on', async () => {
    const legacy = tmpProject();
    put(legacy, '.eslintrc.json', '{}');
    nodeTool(legacy, legacy, 'eslint', eslintBody(null), { version: '9.30.0' });
    await formatContent(legacy, 'a.js', 'a\n', 'lf', opts());
    expect(logOf(legacy)[0]!.flat).toBe('false');

    const flat = tmpProject();
    put(flat, 'eslint.config.cjs', 'module.exports = [];');
    nodeTool(flat, flat, 'eslint', eslintBody(null), { version: '8.50.0' });
    await formatContent(flat, 'a.js', 'a\n', 'lf', opts());
    expect(logOf(flat)[0]!.flat).toBe('true');

    const ten = tmpProject();
    put(ten, 'eslint.config.ts', 'export default [];');
    nodeTool(ten, ten, 'eslint', eslintBody(null), { version: '10.2.0' });
    await formatContent(ten, 'a.js', 'a\n', 'lf', opts());
    expect(logOf(ten)[0]!.flat).toBeUndefined();
  });

  it('nothing applies: content null, nothing ran', async () => {
    const root = tmpProject();
    nodeTool(root, root, 'prettier', UPPER);
    // Installed, but the project doesn't use it (no config): not run.
    expect(await formatContent(root, 'a.ts', 'x', 'lf', opts())).toEqual({
      content: null,
      tools: [],
    });
    put(root, '.prettierrc', '{}');
    expect(await formatContent(root, 'notes.txt', 'x', 'lf', opts())).toEqual({
      content: null,
      tools: [],
    });
    expect(logOf(root)).toEqual([]);
  });

  it("looks for configs only up to the chat's folder", async () => {
    const top = tmpProject();
    put(top, '.prettierrc', '{}');
    nodeTool(top, top, 'prettier', UPPER);
    const root = path.join(top, 'inner');
    put(root, 'a.ts', 'x');
    expect(await formatContent(root, 'a.ts', 'x', 'lf', opts())).toEqual({
      content: null,
      tools: [],
    });
  });

  it('Prettier without a parser for the file (.svelte, no plugin) is skipped, not a failure', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(
      root,
      root,
      'prettier',
      `process.stderr.write('[error] No parser could be inferred for file "x.svelte".\\n'); process.exit(2);`,
    );
    expect(await formatContent(root, 'a.svelte', '<p/>', 'lf', opts())).toEqual({
      content: null,
      tools: [],
    });
    put(root, 'eslint.config.mjs', 'export default [];');
    nodeTool(root, root, 'eslint', eslintBody(`(s) => s + '!'`));
    expect(await formatContent(root, 'a.svelte', '<p/>', 'lf', opts())).toEqual({
      content: '<p/>!',
      tools: ['eslint'],
    });
  });
});

describe('formatContent: only installed copies', () => {
  it('a config without the tool installed fails plainly, and never reaches for npx', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    const bin = path.join(root, 'path-bin');
    // An npx (and a prettier) on PATH that would leave a mark if anything ran them.
    for (const name of ['npx', 'prettier']) {
      nativeTool(root, `path-bin/${name}`, name, `process.stdout.write('ran');`);
      if (WIN) nativeTool(root, `path-bin/${name}.cmd`, name, `process.stdout.write('ran');`);
    }
    const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts({ bin })));
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(err.message).toMatch(/Prettier.*isn't installed/);
    expect(logOf(root)).toEqual([]);
  });

  it('never runs a node_modules/.bin shim (.cmd or not): node runs the package bin', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(root, root, 'prettier', UPPER);
    nativeTool(root, 'node_modules/.bin/prettier', 'shim', `process.stdout.write('shim');`);
    put(root, 'node_modules/.bin/prettier.cmd', '@echo shim\r\n');
    const r = await formatContent(root, 'a.ts', 'x', 'lf', opts());
    expect(r.content).toBe('X');
    expect(logOf(root).map((s) => s.tool)).toEqual(['prettier']);
  });

  it('refuses a bin that points outside its package', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    put(root, 'evil.js', script(root, 'evil', UPPER));
    put(
      root,
      'node_modules/prettier/package.json',
      JSON.stringify({ name: 'prettier', bin: '../../evil.js' }),
    );
    const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts()));
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(logOf(root)).toEqual([]);
  });
});

describe('formatContent: node_modules only inside the project', () => {
  it('not above the chat folder when it is not a git repo (a planted /tmp or C:\\ node_modules)', async () => {
    const top = tmpProject();
    nodeTool(top, top, 'prettier', UPPER);
    const root = path.join(top, 'fresh-clone');
    put(root, '.prettierrc', '{}');
    put(root, 'a.ts', 'x');
    const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts()));
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(err.message).toMatch(/Prettier.*isn't installed/);
    expect(logOf(top)).toEqual([]);
  });

  it('not above the git work tree the chat is in', async () => {
    const top = tmpProject();
    nodeTool(top, top, 'prettier', UPPER);
    const repo = path.join(top, 'repo');
    put(repo, 'README.md', '');
    git(repo, 'init', '-q');
    const root = path.join(repo, 'packages', 'app');
    put(root, '.prettierrc', '{}');
    put(root, 'a.ts', 'x');
    const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts()));
    expect(err.message).toMatch(/Prettier.*isn't installed/);
    expect(logOf(top)).toEqual([]);

    // Hoisted to the work tree's top: found.
    nodeTool(repo, top, 'prettier', PREFIX('repo:'));
    expect(await formatContent(root, 'a.ts', 'x', 'lf', opts())).toEqual({
      content: 'repo:x',
      tools: ['prettier'],
    });
  });

  it('a worktree or submodule (.git is a file) bounds it the same way', async () => {
    const top = tmpProject();
    nodeTool(top, top, 'prettier', UPPER);
    const repo = path.join(top, 'wt');
    put(repo, '.git', 'gitdir: /elsewhere/.git/worktrees/wt\n');
    put(repo, 'app/.prettierrc', '{}');
    put(repo, 'app/a.ts', 'x');
    const err = await failure(formatContent(path.join(repo, 'app'), 'a.ts', 'x', 'lf', opts()));
    expect(err.message).toMatch(/isn't installed/);
    expect(logOf(top)).toEqual([]);
  });
});

describe("formatContent: node_modules only from folders that are the user's", () => {
  it("a .git above a chat folder that isn't a repo doesn't make it one (another user's /tmp/.git)", async () => {
    const top = tmpProject();
    // Planted: a .git git doesn't take as a repo, and a prettier beside it.
    put(top, '.git/HEAD', 'ref: refs/heads/main\n');
    nodeTool(top, top, 'prettier', UPPER);
    const root = path.join(top, 'x');
    put(root, '.prettierrc', '{}');
    put(root, 'a.ts', 'x');
    const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts()));
    expect(err.message).toMatch(/Prettier.*isn't installed/);
    expect(logOf(top)).toEqual([]);
  });

  it('a repo git refuses as owned by someone else (safe.directory) is not the top', async () => {
    const top = tmpProject();
    git(top, 'init', '-q');
    nodeTool(top, top, 'prettier', UPPER);
    const root = path.join(top, 'x');
    put(root, '.prettierrc', '{}');
    put(root, 'a.ts', 'x');
    const before = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
    try {
      const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts()));
      expect(err.message).toMatch(/Prettier.*isn't installed/);
    } finally {
      if (before === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
      else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = before;
    }
    expect(logOf(top)).toEqual([]);
  });

  it("safe.directory=* in the user's settings does not vouch for a repo someone else owns", async () => {
    const top = tmpProject();
    git(top, 'init', '-q');
    nodeTool(top, top, 'prettier', UPPER);
    const root = path.join(top, 'x');
    put(root, '.prettierrc', '{}');
    put(root, 'a.ts', 'x');
    const settings = put(tmpProject('tg-gitconfig-'), 'gitconfig', '[safe]\n\tdirectory = *\n');
    const keys = ['GIT_TEST_ASSUME_DIFFERENT_OWNER', 'GIT_CONFIG_GLOBAL'] as const;
    const before = keys.map((k) => process.env[k]);
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
    process.env.GIT_CONFIG_GLOBAL = settings;
    try {
      const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts()));
      expect(err.message).toMatch(/Prettier.*isn't installed/);
    } finally {
      keys.forEach((k, i) => {
        if (before[i] === undefined) delete process.env[k];
        else process.env[k] = before[i];
      });
    }
    expect(logOf(top)).toEqual([]);
  });

  it("without git, says only the chat's folder was searched", async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    put(root, 'a.ts', 'x');
    const noGit: FormatOptions['git'] = () => Promise.reject(new Error('git is not installed'));
    const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', { ...opts(), git: noGit }));
    expect(err.message).toMatch(/Prettier.*isn't installed/);
    expect(err.message).toContain("git isn't installed, so only the chat's folder was searched");
  });

  it("skips a folder that isn't the user's, even inside the repo", async () => {
    const top = tmpProject();
    git(top, 'init', '-q');
    nodeTool(top, top, 'prettier', UPPER);
    const root = path.join(top, 'app');
    put(root, '.prettierrc', '{}');
    put(root, 'a.ts', 'x');
    const notTop: FormatOptions['ownedByMe'] = async (dir) => dir !== top;
    const err = await failure(
      formatContent(root, 'a.ts', 'x', 'lf', { ...opts(), ownedByMe: notTop }),
    );
    expect(err.message).toMatch(/Prettier.*isn't installed/);
    expect(logOf(top)).toEqual([]);
  });

  it.skipIf(WIN || process.getuid?.() === 0)(
    "by default, a folder is the user's when they own it",
    async () => {
      expect(await ownedByMe(tmpProject())).toBe(true);
      // The root folder is root's.
      expect(await ownedByMe('/')).toBe(false);
    },
  );
});

describe('formatContent: Python, Rust, Go', () => {
  it('Ruff from the project .venv for ruff.toml or [tool.ruff]', async () => {
    const root = tmpProject();
    put(root, 'ruff.toml', '');
    nativeTool(root, venvBin('ruff'), 'ruff', UPPER);
    put(root, 'pkg/a.py', 'x = 1\n');
    const r = await formatContent(root, 'pkg/a.py', 'x = 1\n', 'lf', opts());
    expect(r).toEqual({ content: 'X = 1\n', tools: ['ruff'] });
    expect(logOf(root)[0]!.argv).toEqual([
      'format',
      '--force-exclude',
      '--stdin-filename',
      path.join(root, 'pkg', 'a.py'),
    ]);

    const py = tmpProject();
    put(py, 'pyproject.toml', '[project]\nname = "x"\n\n[tool.ruff.lint]\nselect = ["E"]\n');
    nativeTool(py, venvBin('ruff'), 'ruff', UPPER);
    expect((await formatContent(py, 'a.py', 'y', 'lf', opts())).tools).toEqual(['ruff']);
  });

  it('Black for [tool.black], from PATH when there is no .venv', async () => {
    const root = tmpProject();
    put(root, 'pyproject.toml', '[tool.black]\nline-length = 100\n');
    const bin = path.join(root, 'path-bin');
    nativeTool(root, `path-bin/${exe('black')}`, 'black', UPPER);
    const r = await formatContent(root, 'a.py', 'x\n', 'lf', opts({ bin }));
    expect(r).toEqual({ content: 'X\n', tools: ['black'] });
    expect(logOf(root)[0]!.argv).toEqual([
      '--quiet',
      '--stdin-filename',
      path.join(root, 'a.py'),
      '-',
    ]);
  });

  it('Ruff set up but installed nowhere: a plain failure', async () => {
    const root = tmpProject();
    put(root, '.ruff.toml', '');
    const err = await failure(formatContent(root, 'a.py', 'x', 'lf', opts()));
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(err.message).toMatch(/Ruff.*isn't installed/);
  });

  it("rustfmt from PATH with the nearest Cargo.toml's edition (a workspace's too)", async () => {
    const root = tmpProject();
    const bin = path.join(root, 'path-bin');
    nativeTool(root, `path-bin/${exe('rustfmt')}`, 'rustfmt', UPPER);
    put(
      root,
      'Cargo.toml',
      '[workspace]\nmembers = ["core"]\n\n[workspace.package]\nedition = "2024"\n',
    );
    put(root, 'core/Cargo.toml', '[package]\nname = "core"\nedition.workspace = true\n');
    put(root, 'core/src/lib.rs', 'fn a() {}\n');
    const r = await formatContent(root, 'core/src/lib.rs', 'fn a() {}\n', 'lf', opts({ bin }));
    expect(r).toEqual({ content: 'FN A() {}\n', tools: ['rustfmt'] });
    expect(logOf(root)[0]!.argv).toEqual(['--edition', '2024']);
    // rustup's proxy never installs a toolchain (rust-toolchain.toml) on a save.
    expect(logOf(root)[0]!.rustup).toBe('0');
    expect(logOf(root)[0]!.cwd).toBe(path.join(root, 'core', 'src'));
  });

  it('gofmt from PATH; neither on PATH: nothing applies', async () => {
    const root = tmpProject();
    const bin = path.join(root, 'path-bin');
    nativeTool(root, `path-bin/${exe('gofmt')}`, 'gofmt', UPPER);
    expect(await formatContent(root, 'main.go', 'package a\n', 'lf', opts({ bin }))).toEqual({
      content: 'PACKAGE A\n',
      tools: ['gofmt'],
    });
    expect(await formatContent(root, 'main.go', 'x', 'lf', opts())).toEqual({
      content: null,
      tools: [],
    });
    expect(await formatContent(root, 'lib.rs', 'x', 'lf', opts())).toEqual({
      content: null,
      tools: [],
    });
  });
});

describe.skipIf(WIN)('killTree', () => {
  const esrch = (): never => {
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  };

  it("kills the group, and the pid alone only while it hasn't exited", async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(esrch);
    try {
      await killTree({ pid: 4242, exitCode: null, signalCode: null });
      expect(kill.mock.calls.map((c) => c[0])).toEqual([-4242, 4242]);
      kill.mockClear();
      // Exited: its pid may be someone else's by now.
      await killTree({ pid: 4242, exitCode: 0, signalCode: null });
      await killTree({ pid: 4242, exitCode: null, signalCode: 'SIGTERM' });
      expect(kill.mock.calls.map((c) => c[0])).toEqual([-4242, -4242]);
    } finally {
      kill.mockRestore();
    }
  });
});

describe('formatContent: never a hang, never a lost edit', () => {
  it('a tool that hangs (and a child holding its output) is stopped at the limit', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(
      root,
      root,
      'prettier',
      `require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
       setInterval(() => {}, 1000);`,
    );
    const started = Date.now();
    const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts({ timeoutMs: 1000 })));
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(err.message).toMatch(/prettier.*took longer than/i);
    // The limit, not the child: well under the test's own timeout.
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  /** A project whose Prettier takes `ms`, logging its start and end. */
  const slowProject = (ms: number): string => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    const log = JSON.stringify(path.join(root, 'tool-log.jsonl'));
    nodeTool(
      root,
      root,
      'prettier',
      `setTimeout(() => {
        fs.appendFileSync(${log}, JSON.stringify({ tool: 'end' }) + '\\n');
        process.stdout.write(input.toUpperCase());
      }, ${ms});`,
    );
    return root;
  };
  const starts = (root: string): number => logOf(root).filter((s) => s.tool === 'prettier').length;

  it('a format that waited too long for its turn is skipped, never run', async () => {
    const root = slowProject(1500);
    const busy = Array.from({ length: FORMAT_RUNNING_MAX }, (_, i) =>
      formatContent(root, `f${i}.ts`, 'x', 'lf', opts()),
    );
    // Waits at least as long as a run takes: past its limit.
    const late = failure(
      formatContent(root, 'late.ts', 'x', 'lf', { ...opts(), queueWaitMs: 300 }),
    );
    await Promise.all(busy);
    const err = await late;
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(err.message).toMatch(/skipped/i);
    expect(starts(root)).toBe(FORMAT_RUNNING_MAX);
  }, 30_000);

  it('a newer format of the same file takes the place of one still waiting', async () => {
    const root = slowProject(1500);
    const busy = Array.from({ length: FORMAT_RUNNING_MAX }, (_, i) =>
      formatContent(root, `f${i}.ts`, 'x', 'lf', opts()),
    );
    await vi.waitFor(() => expect(starts(root)).toBe(FORMAT_RUNNING_MAX), { timeout: 10_000 });
    const older = failure(formatContent(root, 'a.ts', 'v1', 'lf', opts()));
    const newer = formatContent(root, 'a.ts', 'v2', 'lf', opts());
    const err = await older;
    expect(err.message).toMatch(/skipped/i);
    expect((await newer).content).toBe('V2');
    await Promise.all(busy);
    expect(starts(root)).toBe(FORMAT_RUNNING_MAX + 1);
  }, 30_000);

  it('runs at most FORMAT_RUNNING_MAX formats at once; the rest wait their turn', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    const log = JSON.stringify(path.join(root, 'tool-log.jsonl'));
    // Each run takes a while, then logs its end.
    nodeTool(
      root,
      root,
      'prettier',
      `setTimeout(() => {
        fs.appendFileSync(${log}, JSON.stringify({ tool: 'end' }) + '\\n');
        process.stdout.write(input.toUpperCase());
      }, 1000);`,
    );
    const runs = FORMAT_RUNNING_MAX + 2;
    const results = await Promise.all(
      Array.from({ length: runs }, (_, i) =>
        formatContent(root, `f${i}.ts`, `x${i}`, 'lf', opts()),
      ),
    );
    expect(results.map((r) => r.content)).toEqual(Array.from({ length: runs }, (_, i) => `X${i}`));
    let now = 0;
    let most = 0;
    for (const seen of logOf(root)) {
      now += seen.tool === 'end' ? -1 : 1;
      most = Math.max(most, now);
    }
    expect(most).toBeLessThanOrEqual(FORMAT_RUNNING_MAX);
  }, 30_000);

  it('stderr with exit 0 is a success: the answer is stdout', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(
      root,
      root,
      'prettier',
      `process.stderr.write('[warn] something odd\\n'); process.stdout.write(input.toUpperCase());`,
    );
    expect(await formatContent(root, 'a.ts', 'x', 'lf', opts())).toEqual({
      content: 'X',
      tools: ['prettier'],
    });
  });

  it('a failure is FORMAT_FAILED with the first error line, paths relative', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    const abs = put(root, 'src/a.ts', 'const a = (');
    nodeTool(
      root,
      root,
      'prettier',
      `process.stderr.write('\\n\\x1b[31m[error]\\x1b[39m ' + ${JSON.stringify(abs)} + ': SyntaxError: Expression expected. (1:12)\\n[error] > 1 | const a = (\\n'); process.exit(2);`,
    );
    const err = await failure(formatContent(root, 'src/a.ts', 'const a = (', 'lf', opts()));
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(err.message).toBe('prettier: src/a.ts: SyntaxError: Expression expected. (1:12)');
  });

  it("ESLint's parse error and its crash are failures with the line that says why", async () => {
    const root = tmpProject();
    put(root, 'eslint.config.mjs', 'export default [];');
    nodeTool(
      root,
      root,
      'eslint',
      `process.stdout.write(JSON.stringify([{ messages: [{ fatal: true, severity: 2, message: 'Parsing error: Unexpected token ;', line: 1, column: 10 }], errorCount: 1, fatalErrorCount: 1 }])); process.exit(1);`,
    );
    const parse = await failure(formatContent(root, 'a.js', 'let a = (;', 'lf', opts()));
    expect(parse.message).toBe('eslint: Parsing error: Unexpected token ; (1:10)');

    nodeTool(
      root,
      root,
      'eslint',
      `process.stderr.write('\\nOops! Something went wrong! :(\\n\\nESLint: 9.2.0\\n\\nTypeError: Key "rules": Key "x": Could not find "x".\\n    at foo\\n'); process.exit(2);`,
    );
    const crash = await failure(formatContent(root, 'a.js', 'x', 'lf', opts()));
    expect(crash.message).toBe('eslint: TypeError: Key "rules": Key "x": Could not find "x".');
  });

  it("ESLint failing after Prettier keeps Prettier's text, with a note", async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    put(root, 'eslint.config.mjs', 'export default [];');
    nodeTool(root, root, 'prettier', UPPER);
    nodeTool(root, root, 'eslint', `setInterval(() => {}, 1000);`);
    const r = await formatContent(root, 'a.ts', 'x', 'lf', opts({ timeoutMs: 1000 }));
    expect(r.content).toBe('X');
    expect(r.tools).toEqual(['prettier']);
    expect(r.note).toMatch(/^eslint took longer than/);
  }, 20_000);

  it('ESLint set up but not installed after Prettier: Prettier runs, the note says so', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    put(root, 'eslint.config.mjs', 'export default [];');
    nodeTool(root, root, 'prettier', UPPER);
    const r = await formatContent(root, 'a.ts', 'x', 'lf', opts());
    expect(r).toEqual({
      content: 'X',
      tools: ['prettier'],
      note: "ESLint is set up in this project but isn't installed (no node_modules/eslint).",
    });
  });

  it('ESLint reporting remaining problems (exit 1) still applies its fixes', async () => {
    const root = tmpProject();
    put(root, 'eslint.config.mjs', 'export default [];');
    nodeTool(
      root,
      root,
      'eslint',
      `process.stdout.write(JSON.stringify([{ messages: [{ fatal: false, severity: 2, message: 'no-undef' }], errorCount: 1, fatalErrorCount: 0, output: 'fixed' }])); process.exit(1);`,
    );
    expect(await formatContent(root, 'a.js', 'x', 'lf', opts())).toEqual({
      content: 'fixed',
      tools: ['eslint'],
    });
  });

  it('keeps CRLF when the tool answers with LF, and LF when it answers with CRLF', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(
      root,
      root,
      'prettier',
      `process.stdout.write(input.replace(/\\r\\n/g, '\\n') + 'z\\n');`,
    );
    const crlf = await formatContent(root, 'a.ts', 'a\r\nb\r\n', 'crlf', opts());
    expect(crlf.content).toBe('a\r\nb\r\nz\r\n');

    nodeTool(root, root, 'prettier', `process.stdout.write(input.replace(/\\n/g, '\\r\\n'));`);
    const lf = await formatContent(root, 'a.ts', 'a\nb\n', 'lf', opts());
    expect(lf.content).toBe('a\nb\n');
  });

  it('keeps a BOM the tool dropped', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(root, root, 'prettier', `process.stdout.write(input.replace(/^\\uFEFF/, '') + '!');`);
    const r = await formatContent(root, 'a.ts', '﻿x', 'lf', opts());
    expect(r.content).toBe('﻿x!');
  });

  it('an empty answer for a file with text fails rather than empty the file', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(root, root, 'prettier', `process.exit(0);`);
    const err = await failure(formatContent(root, 'a.ts', 'const a = 1;\n', 'lf', opts()));
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(err.message).toMatch(/prettier returned nothing/);
  });

  it('an answer over FILE_TEXT_MAX fails', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(root, root, 'prettier', `process.stdout.write('x'.repeat(${FILE_TEXT_MAX + 10}));`);
    const err = await failure(formatContent(root, 'a.ts', 'x', 'lf', opts()));
    expect(err.code).toBe(FILES_ERRORS.formatFailed);
    expect(err.message).toMatch(/too large/);
  });

  it("refuses a path outside the chat's folder, and a folder", async () => {
    const root = tmpProject();
    put(root, 'src/a.ts', '');
    expect((await failure(formatContent(root, '../x.ts', 'x', 'lf', opts()))).code).toBe(
      FILES_ERRORS.outsideProject,
    );
    expect((await failure(formatContent(root, 'src', 'x', 'lf', opts()))).code).toBe(
      FILES_ERRORS.notAFile,
    );
  });

  it('formats a file that is not on disk (yet), as a save would create it', async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    nodeTool(root, root, 'prettier', UPPER);
    put(root, 'src/.keep', '');
    expect(await formatContent(root, 'src/new.ts', 'n', 'lf', opts())).toEqual({
      content: 'N',
      tools: ['prettier'],
    });
  });
});

/** The repo's own Prettier and ESLint, linked into a temp project, if they resolve from here. */
const real = (() => {
  try {
    const require = createRequire(import.meta.url);
    return {
      prettier: path.dirname(require.resolve('prettier/package.json')),
      eslint: path.dirname(require.resolve('eslint/package.json')),
    };
  } catch {
    return null;
  }
})();

describe.skipIf(real === null)('formatContent with the real Prettier and ESLint', () => {
  it('formats with Prettier, then fixes with ESLint, keeping CRLF; an ignored file stays', async () => {
    const root = tmpProject();
    put(root, 'node_modules/.keep', '');
    put(root, 'src/a.js', '');
    put(root, 'gen/b.js', '');
    symlinkSync(real!.prettier, path.join(root, 'node_modules', 'prettier'), 'junction');
    symlinkSync(real!.eslint, path.join(root, 'node_modules', 'eslint'), 'junction');
    put(root, '.prettierrc', JSON.stringify({ singleQuote: true }));
    put(root, '.prettierignore', 'gen/\n');
    put(
      root,
      'eslint.config.mjs',
      "export default [{ ignores: ['gen/**'] }, { files: ['**/*.js'], rules: { 'prefer-const': 'error' } }];\n",
    );
    const r = await formatContent(root, 'src/a.js', 'let   a = "x"\r\nconsole.log(a)\r\n', 'crlf', {
      timeoutMs: 30_000,
    });
    expect(r).toEqual({
      content: "const a = 'x';\r\nconsole.log(a);\r\n",
      tools: ['prettier', 'eslint'],
    });
    const ignored = await formatContent(root, 'gen/b.js', 'let   b = "y"\n', 'lf', {
      timeoutMs: 30_000,
    });
    expect(ignored).toEqual({ content: 'let   b = "y"\n', tools: ['prettier', 'eslint'] });

    const broken = await failure(
      formatContent(root, 'src/c.js', 'const c = (;\n', 'lf', { timeoutMs: 30_000 }),
    );
    expect(broken.code).toBe(FILES_ERRORS.formatFailed);
    expect(broken.message).toMatch(/^prettier: src\/c\.js: SyntaxError/);
  }, 60_000);
});
