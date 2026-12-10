/**
 * Detecting a folder's runnable scripts: package.json, Makefile, justfile,
 * deno.json(c), Cargo.toml and pyproject.toml, read from real temp folders.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SAFE_NAME, detectFile, detectFolder, packageManager } from '../../src/processes/detect.js';

const dirs: string[] = [];
const tmp = (files: Record<string, string> = {}): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tg-detect-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const pretty = (o: unknown) => JSON.stringify(o, null, 2);
const names = (entries: { name: string }[]) => entries.map((e) => e.name);

describe('package.json', () => {
  it('uses the lock file to pick the manager and reports the key line', async () => {
    const dir = tmp({
      'pnpm-lock.yaml': '',
      'package.json': pretty({ scripts: { dev: 'vite', build: 'vite build' } }),
    });
    const entries = await detectFile(dir, 'package.json');
    expect(entries).toEqual([
      {
        kind: 'script',
        source: 'npm',
        file: 'package.json',
        name: 'dev',
        command: 'pnpm run dev',
        line: 3,
      },
      {
        kind: 'script',
        source: 'npm',
        file: 'package.json',
        name: 'build',
        command: 'pnpm run build',
        line: 4,
      },
    ]);
  });

  it('works on a one-line file (line 1)', async () => {
    const dir = tmp({ 'package.json': '{"scripts":{"dev":"vite"}}' });
    const [e] = await detectFile(dir, 'package.json');
    expect(e).toMatchObject({ name: 'dev', command: 'npm run dev', line: 1 });
  });

  it('prefers the packageManager field over a lock file', async () => {
    const dir = tmp({
      'pnpm-lock.yaml': '',
      'package.json': pretty({ packageManager: 'yarn@4.1.0', scripts: { dev: 'vite' } }),
    });
    const [e] = await detectFile(dir, 'package.json');
    expect(e?.command).toBe('yarn run dev');
  });

  it('picks the manager from yarn.lock, bun.lock and bun.lockb, else npm', async () => {
    expect(await packageManager(tmp({ 'yarn.lock': '' }), {})).toBe('yarn');
    expect(await packageManager(tmp({ 'bun.lock': '' }), {})).toBe('bun');
    expect(await packageManager(tmp({ 'bun.lockb': '' }), {})).toBe('bun');
    expect(await packageManager(tmp(), {})).toBe('npm');
    expect(await packageManager(tmp(), null)).toBe('npm');
    expect(await packageManager(tmp({ 'yarn.lock': '' }), { packageManager: 'bogus@1' })).toBe(
      'yarn',
    );
  });

  it('leaves out script names that are not safe to type', async () => {
    const dir = tmp({
      'package.json': pretty({ scripts: { 'a && b': 'x', 'test:unit': 'y', '$(evil)': 'z' } }),
    });
    expect(names(await detectFile(dir, 'package.json'))).toEqual(['test:unit']);
  });

  it('leaves out a name that starts with a dash', async () => {
    const dir = tmp({ 'package.json': pretty({ scripts: { '--foo': 'x', '-x': 'y', ok: 'z' } }) });
    expect(names(await detectFile(dir, 'package.json'))).toEqual(['ok']);
  });

  it('reads a file that starts with a byte order mark', async () => {
    const dir = tmp({ 'package.json': '\uFEFF' + pretty({ scripts: { dev: 'vite' } }) });
    expect(await detectFile(dir, 'package.json')).toMatchObject([
      { name: 'dev', command: 'npm run dev', line: 3 },
    ]);
  });

  it('notes a file it cannot read and gives no entries', async () => {
    const dir = tmp({ 'package.json': '{ nope' });
    expect(await detectFile(dir, 'package.json')).toEqual([]);
    expect(await detectFolder(dir)).toEqual({
      entries: [],
      notes: [{ file: 'package.json', message: "Couldn't read package.json" }],
    });
  });

  it('a bad file never blocks the others', async () => {
    const dir = tmp({ 'package.json': '{ nope', Makefile: 'build:\n\tgo build\n' });
    const result = await detectFolder(dir);
    expect(names(result.entries)).toEqual(['build']);
    expect(result.notes).toHaveLength(1);
  });
});

describe('SAFE_NAME', () => {
  it('allows word characters and @ : . / + -', () => {
    expect(SAFE_NAME.test('test:unit')).toBe(true);
    expect(SAFE_NAME.test('@scope/x.y+z-1')).toBe(true);
    expect(SAFE_NAME.test('a b')).toBe(false);
    expect(SAFE_NAME.test('--foo')).toBe(false);
    expect(SAFE_NAME.test('-x')).toBe(false);
    expect(SAFE_NAME.test(':x')).toBe(false);
    expect(SAFE_NAME.test('a;b')).toBe(false);
  });
});

describe('Makefile', () => {
  it('keeps explicit targets only, with their lines', async () => {
    const dir = tmp({
      Makefile: [
        '.PHONY: x',
        'VAR := 1',
        'OTHER = 2',
        '%.o: %.c',
        '\t$(CC) -c $<',
        '',
        'build: deps',
        '\tgo build',
        'deps:',
        '',
      ].join('\n'),
    });
    expect(await detectFile(dir, 'Makefile')).toEqual([
      {
        kind: 'script',
        source: 'make',
        file: 'Makefile',
        name: 'build',
        command: 'make build',
        line: 7,
      },
      {
        kind: 'script',
        source: 'make',
        file: 'Makefile',
        name: 'deps',
        command: 'make deps',
        line: 9,
      },
    ]);
  });

  it('reads makefile and GNUmakefile too', async () => {
    const dir = tmp({ GNUmakefile: 'all:\n\techo\n' });
    const { entries } = await detectFolder(dir);
    expect(entries).toMatchObject([{ file: 'GNUmakefile', name: 'all' }]);
  });
});

describe('justfile', () => {
  it('keeps public recipes only', async () => {
    const dir = tmp({
      justfile: [
        'set shell := ["bash", "-c"]',
        'version := "1:2"',
        '_hidden:',
        '    echo hi',
        '',
        '[private]',
        'secret:',
        '    echo hi',
        '',
        '# comment',
        'serve port="8080":',
        '    echo {{port}}',
        '@quiet:',
        '    echo q',
        '',
      ].join('\n'),
    });
    expect(await detectFile(dir, 'justfile')).toEqual([
      {
        kind: 'script',
        source: 'just',
        file: 'justfile',
        name: 'serve',
        command: 'just serve',
        line: 11,
      },
      {
        kind: 'script',
        source: 'just',
        file: 'justfile',
        name: 'quiet',
        command: 'just quiet',
        line: 13,
      },
    ]);
  });
});

describe('deno', () => {
  it('reads tasks from deno.json', async () => {
    const dir = tmp({ 'deno.json': pretty({ tasks: { start: 'deno run main.ts' } }) });
    expect(await detectFile(dir, 'deno.json')).toEqual([
      {
        kind: 'script',
        source: 'deno',
        file: 'deno.json',
        name: 'start',
        command: 'deno task start',
        line: 3,
      },
    ]);
  });

  it('reads deno.json with comments too (Deno accepts them there)', async () => {
    const dir = tmp({
      'deno.json': [
        '{',
        '  // tasks',
        '  "tasks": {',
        '    "dev": "deno run main.ts",',
        '  },',
        '}',
      ].join('\n'),
    });
    expect(await detectFile(dir, 'deno.json')).toMatchObject([
      { name: 'dev', command: 'deno task dev', line: 4 },
    ]);
  });

  it('reads a deno.json and a deno.jsonc that start with a byte order mark', async () => {
    const tasks = '\uFEFF' + pretty({ tasks: { start: 'deno run main.ts' } });
    const dir = tmp({ 'deno.json': tasks, 'deno.jsonc': tasks });
    expect(await detectFile(dir, 'deno.json')).toMatchObject([{ name: 'start', line: 3 }]);
    expect(await detectFile(dir, 'deno.jsonc')).toMatchObject([{ name: 'start', line: 3 }]);
  });

  it('reads deno.jsonc with comments and trailing commas', async () => {
    const dir = tmp({
      'deno.jsonc': [
        '{',
        '  // a "tasks" comment',
        '  /* block',
        '     "tasks": {} */',
        '  "tasks": {',
        '    "dev": "deno run // not a comment",',
        '    "x/y": "z", // trailing',
        '  },',
        '}',
      ].join('\n'),
    });
    expect(await detectFile(dir, 'deno.jsonc')).toMatchObject([
      { name: 'dev', command: 'deno task dev', line: 6 },
      { name: 'x/y', line: 7 },
    ]);
  });
});

describe('Cargo.toml', () => {
  it('offers run, build and test when there is src/main.rs', async () => {
    const dir = tmp({ 'Cargo.toml': '[package]\nname = "x"\n', 'src/main.rs': 'fn main() {}' });
    expect(await detectFile(dir, 'Cargo.toml')).toEqual([
      { kind: 'script', source: 'cargo', file: 'Cargo.toml', name: 'run', command: 'cargo run' },
      {
        kind: 'script',
        source: 'cargo',
        file: 'Cargo.toml',
        name: 'build',
        command: 'cargo build',
      },
      { kind: 'script', source: 'cargo', file: 'Cargo.toml', name: 'test', command: 'cargo test' },
    ]);
  });

  it('offers run when there is a [[bin]]', async () => {
    const dir = tmp({ 'Cargo.toml': '[package]\nname = "x"\n[[bin]]\nname = "y"\n' });
    expect(names(await detectFile(dir, 'Cargo.toml'))).toEqual(['run', 'build', 'test']);
  });

  it('offers build and test only without a binary', async () => {
    const dir = tmp({ 'Cargo.toml': '[package]\nname = "x"\n' });
    expect(names(await detectFile(dir, 'Cargo.toml'))).toEqual(['build', 'test']);
  });
});

describe('pyproject.toml', () => {
  const toml = [
    '[project]',
    'name = "x"',
    '',
    '[project.scripts]',
    'cli = "x:main"',
    '',
    '[tool.pdm.scripts]',
    'start = "python -m x"',
    'multi = """',
    'not = "a key"',
    '"""',
    'long = [',
    '  "a",',
    ']',
    '',
    '[tool.poe.tasks]',
    'lint = "ruff ."',
    '"bad name" = "x"',
    '',
    '[tool.poe.tasks.fmt]',
    'cmd = "black ."',
  ].join('\n');

  it('leaves out [project.scripts] without uv.lock', async () => {
    const dir = tmp({ 'pyproject.toml': toml });
    expect(await detectFile(dir, 'pyproject.toml')).toEqual([
      {
        kind: 'script',
        source: 'python',
        file: 'pyproject.toml',
        name: 'start',
        command: 'pdm run start',
        line: 8,
      },
      {
        kind: 'script',
        source: 'python',
        file: 'pyproject.toml',
        name: 'multi',
        command: 'pdm run multi',
        line: 9,
      },
      {
        kind: 'script',
        source: 'python',
        file: 'pyproject.toml',
        name: 'long',
        command: 'pdm run long',
        line: 12,
      },
      {
        kind: 'script',
        source: 'python',
        file: 'pyproject.toml',
        name: 'lint',
        command: 'poe lint',
        line: 17,
      },
      {
        kind: 'script',
        source: 'python',
        file: 'pyproject.toml',
        name: 'fmt',
        command: 'poe fmt',
        line: 20,
      },
    ]);
  });

  it('does not turn sub-tables of a task into tasks, and skips pdm _', async () => {
    const dir = tmp({
      'pyproject.toml': [
        '[tool.pdm.scripts]',
        '_ = { env = { A = "1" } }',
        'start = "x"',
        '[tool.pdm.scripts.start.env]',
        'B = "2"',
        '[tool.poe.tasks.serve]',
        'cmd = "x"',
        '[tool.poe.tasks.serve.args]',
        'port = "p"',
        '[[tool.poe.tasks.serve.args]]',
        'name = "q"',
        '[[tool.poe.tasks.serve.args]]',
        'name = "r"',
      ].join('\n'),
    });
    expect(names(await detectFile(dir, 'pyproject.toml'))).toEqual(['start', 'serve']);
  });

  it('adds [project.scripts] as uv run when uv.lock exists', async () => {
    const dir = tmp({ 'pyproject.toml': toml, 'uv.lock': '' });
    const entries = await detectFile(dir, 'pyproject.toml');
    expect(entries.find((e) => e.name === 'cli')).toMatchObject({ command: 'uv run cli', line: 5 });
  });
});

/** Gives the file a whole-second mtime that a later utimes can restore exactly. */
const pin = (file: string): Date => {
  const at = new Date(Math.floor(Date.now() / 1000 - 60) * 1000);
  utimesSync(file, at, at);
  return at;
};

describe('cache', () => {
  it('does not re-read a file whose mtime and size are unchanged', async () => {
    const dir = tmp({ Makefile: 'aaa:\n\tx\n' });
    const file = path.join(dir, 'Makefile');
    const before = pin(file);
    expect(names(await detectFolder(dir).then((r) => r.entries))).toEqual(['aaa']);
    writeFileSync(file, 'bbb:\n\tx\n');
    utimesSync(file, before, before);
    expect(names((await detectFolder(dir)).entries)).toEqual(['aaa']);
    writeFileSync(file, 'ccc:\n\tx\n\ny:\n');
    expect(names((await detectFolder(dir)).entries)).toEqual(['ccc', 'y']);
  });

  it('caches a failure too', async () => {
    const dir = tmp({ 'package.json': '{"scripts":{,}' });
    const file = path.join(dir, 'package.json');
    const before = pin(file);
    expect((await detectFolder(dir)).notes).toHaveLength(1);
    writeFileSync(file, '{"scripts":{}}');
    utimesSync(file, before, before);
    expect((await detectFolder(dir)).notes).toHaveLength(1);
  });
});
