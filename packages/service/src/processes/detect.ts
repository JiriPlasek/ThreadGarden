/**
 * Finds what a folder can run: the scripts in its package.json, Makefile,
 * justfile, deno.json(c), Cargo.toml and pyproject.toml. Each entry carries
 * the command that runs it and, where the file has one, the 1-based line the
 * entry starts on (the editor's play gutter).
 *
 * No parser dependencies: JSON is read with JSON.parse plus a small scanner
 * for key lines, and the text formats with line scanners that only look at
 * table headers and `key =` lines.
 */
import { access, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { PROCESS_CONFIG_FILES, type ScriptEntry } from '@threadgarden/protocol';

export type Detected = { entries: ScriptEntry[]; notes: { file: string; message: string }[] };

/**
 * Names are typed into a shell: anything outside this is left out. A name
 * can't start with `-` (or `:`), so it never reaches npm or make as a flag.
 */
export const SAFE_NAME = /^[\w@./+][\w@:./+-]*$/;

type ConfigFile = ScriptEntry['file'];
type Manager = 'pnpm' | 'yarn' | 'bun' | 'npm';

/** What a file said, before the folder's other files shape the commands. */
type Item = { name: string; line?: number; tag?: 'pdm' | 'poe' | 'uv' };
type Parsed = { items: Item[]; pkg?: unknown; hasBin?: boolean };

type Cached = { mtimeMs: number; size: number; parsed: Parsed | null };
const cache = new Map<string, Cached>();

// ---------------------------------------------------------------- JSON

/**
 * Replaces comments with spaces (keeping newlines, so lines stay put) and
 * drops trailing commas. Comment markers inside strings are left alone.
 */
const stripJsonc = (text: string): string => {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      for (; i < stop; i++) out += text[i] === '\n' ? '\n' : ' ';
    } else {
      out += c;
      i++;
    }
  }
  // Trailing commas, now that comments are blanks.
  let result = '';
  for (let k = 0; k < out.length; k++) {
    const c = out[k]!;
    if (c === '"') {
      let j = k + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === '\\' ? 2 : 1;
      result += out.slice(k, j + 1);
      k = j;
    } else if (c === ',' && /^\s*[}\]]/.test(out.slice(k + 1))) {
      result += ' ';
    } else {
      result += c;
    }
  }
  return result;
};

/** The line (1-based) each key of the object at `at` starts on. */
const jsonKeyLines = (text: string, at: string[]): Map<string, number> => {
  const found = new Map<string, number>();
  // One entry per open bracket: the key path that led to it (null for arrays).
  const stack: (string[] | null)[] = [];
  let pending: string[] | null = null;
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\n') line++;
    else if (c === '{') {
      stack.push(pending ?? (stack.length === 0 ? [] : null));
      pending = null;
    } else if (c === '[') {
      stack.push(null);
      pending = null;
    } else if (c === '}' || c === ']') stack.pop();
    else if (c === '"') {
      const startLine = line;
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') j++;
        if (text[j] === '\n') line++;
        j++;
      }
      const key = JSON.parse(text.slice(i, j + 1)) as string;
      i = j;
      let k = i + 1;
      while (k < text.length && /\s/.test(text[k]!)) k++;
      const top = stack[stack.length - 1];
      if (text[k] === ':' && top) {
        const path = [...top, key];
        if (top.length === at.length && top.every((p, n) => p === at[n]) && !found.has(key)) {
          found.set(key, startLine);
        }
        pending = path;
      }
    }
  }
  return found;
};

const objectKeys = (value: unknown, at: string[]): string[] => {
  let cur = value;
  for (const key of at) {
    if (typeof cur !== 'object' || cur === null) return [];
    cur = (cur as Record<string, unknown>)[key];
  }
  if (typeof cur !== 'object' || cur === null || Array.isArray(cur)) return [];
  return Object.entries(cur)
    .filter(([, v]) => typeof v === 'string')
    .map(([k]) => k);
};

const parseJson = (text: string, at: string[]): Parsed => {
  const value: unknown = JSON.parse(text);
  const lines = jsonKeyLines(text, at);
  return {
    pkg: value,
    items: objectKeys(value, at).map((name) => ({ name, line: lines.get(name) })),
  };
};

// ---------------------------------------------------------------- Make and just

const parseMake = (text: string): Parsed => {
  const items = new Map<string, Item>();
  text.split(/\r?\n/).forEach((raw, n) => {
    const m = /^([^\s#:=][^:=#]*?)\s*::?(?!=)/.exec(raw);
    if (!m) return;
    for (const name of m[1]!.split(/\s+/)) {
      if (name.startsWith('.') || items.has(name)) continue;
      items.set(name, { name, line: n + 1 });
    }
  });
  return { items: [...items.values()] };
};

const parseJust = (text: string): Parsed => {
  const items = new Map<string, Item>();
  let privateNext = false;
  text.split(/\r?\n/).forEach((raw, n) => {
    if (/^\s*#/.test(raw)) return;
    const attrs = /^\[(.*)\]\s*$/.exec(raw);
    if (attrs) {
      if (/\bprivate\b/.test(attrs[1]!)) privateNext = true;
      return;
    }
    const isPrivate = privateNext;
    privateNext = false;
    // Quoted defaults can hold colons and equals signs.
    const bare = raw.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
    const m = /^@?([A-Za-z_][\w-]*)\b([^:]*):(?!=)/.exec(bare);
    if (!m || isPrivate || m[1]!.startsWith('_')) return;
    // `name := value`, `set x := y`, `alias a := b`: not recipes.
    if (/:=/.test(bare) && !/^@?[A-Za-z_][\w-]*\b[^:=]*:(?!=)/.test(bare)) return;
    if (/^(set|alias|export|import|mod|unexport)\s/.test(raw) && /:=|^(import|mod)/.test(bare))
      return;
    if (!items.has(m[1]!)) items.set(m[1]!, { name: m[1]!, line: n + 1 });
  });
  return { items: [...items.values()] };
};

// ---------------------------------------------------------------- TOML

const stripToml = (line: string): string =>
  line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""').replace(/#.*$/, '');

/**
 * Table headers and keys, as `[table, key, line]` triples; the first key of
 * a header's own line is the header (key `''`). Multi-line strings, arrays
 * and inline tables are skipped over.
 */
const tomlKeys = (text: string): { table: string; key: string; line: number }[] => {
  const out: { table: string; key: string; line: number }[] = [];
  let table = '';
  let skipUntil: '"""' | "'''" | null = null;
  let depth = 0;
  text.split(/\r?\n/).forEach((raw, n) => {
    if (skipUntil) {
      if (raw.includes(skipUntil)) skipUntil = null;
      return;
    }
    if (depth > 0) {
      const s = stripToml(raw);
      depth += (s.match(/[[{]/g)?.length ?? 0) - (s.match(/[\]}]/g)?.length ?? 0);
      return;
    }
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(raw);
    if (header) {
      table = header[1]!.replace(/\s*\.\s*/g, '.').replace(/^"([^"]*)"$/, '$1');
      out.push({ table, key: '', line: n + 1 });
      return;
    }
    const kv = /^\s*(?:"([^"]+)"|'([^']+)'|([\w@:+-]+))\s*=(.*)$/.exec(raw);
    if (!kv) return;
    out.push({ table, key: kv[1] ?? kv[2] ?? kv[3]!, line: n + 1 });
    const value = kv[4]!.trim();
    const triple = value.startsWith('"""') ? '"""' : value.startsWith("'''") ? "'''" : null;
    if (triple) {
      if (!value.slice(3).includes(triple)) skipUntil = triple;
      return;
    }
    const s = stripToml(value);
    depth = Math.max(0, (s.match(/[[{]/g)?.length ?? 0) - (s.match(/[\]}]/g)?.length ?? 0));
  });
  return out;
};

const parseCargo = (text: string): Parsed => ({
  items: [],
  hasBin: tomlKeys(text).some((k) => k.key === '' && /^bin$/.test(k.table)),
});

const parsePyproject = (text: string): Parsed => {
  const items: Item[] = [];
  const groups: [string, Item['tag']][] = [
    ['tool.pdm.scripts', 'pdm'],
    ['tool.poe.tasks', 'poe'],
    ['project.scripts', 'uv'],
  ];
  for (const { table, key, line } of tomlKeys(text)) {
    for (const [prefix, tag] of groups) {
      let name = '';
      if (key !== '' && table === prefix) name = key;
      // `[tool.poe.tasks.fmt]`: a task given as its own table. Deeper tables
      // (`[tool.poe.tasks.fmt.args]`) belong to the task, they aren't tasks.
      else if (key === '' && table.startsWith(`${prefix}.`) && tag !== 'uv') {
        const rest = table.slice(prefix.length + 1);
        if (!rest.includes('.')) name = rest;
      }
      // pdm's `_` holds options shared by every script.
      if (name === '' || (tag === 'pdm' && name === '_')) continue;
      items.push({ name, line, tag });
    }
  }
  return { items };
};

// ---------------------------------------------------------------- Entries

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false,
  );

const MANAGERS = new Set<string>(['pnpm', 'yarn', 'bun', 'npm']);

/** The `packageManager` field first, else the lock file, else npm. */
export const packageManager = async (dir: string, pkg: unknown): Promise<Manager> => {
  const field = (pkg as { packageManager?: unknown } | null)?.packageManager;
  if (typeof field === 'string') {
    const name = field.split('@')[0]!;
    if (MANAGERS.has(name)) return name as Manager;
  }
  if (await exists(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (await exists(path.join(dir, 'yarn.lock'))) return 'yarn';
  if ((await exists(path.join(dir, 'bun.lock'))) || (await exists(path.join(dir, 'bun.lockb')))) {
    return 'bun';
  }
  return 'npm';
};

const parse = (file: ConfigFile, raw: string): Parsed => {
  // A byte order mark (some Windows editors write one) is no part of the text.
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  switch (file) {
    case 'package.json':
      return parseJson(text, ['scripts']);
    // Deno takes comments and trailing commas in deno.json as well.
    case 'deno.json':
    case 'deno.jsonc':
      return parseJson(stripJsonc(text), ['tasks']);
    case 'Makefile':
    case 'makefile':
    case 'GNUmakefile':
      return parseMake(text);
    case 'justfile':
      return parseJust(text);
    case 'Cargo.toml':
      return parseCargo(text);
    case 'pyproject.toml':
      return parsePyproject(text);
  }
};

const entry = (
  source: ScriptEntry['source'],
  file: ConfigFile,
  name: string,
  command: string,
  line?: number,
): ScriptEntry => ({
  kind: 'script',
  source,
  file,
  name,
  command,
  ...(line === undefined ? {} : { line }),
});

const entriesOf = async (dir: string, file: ConfigFile, parsed: Parsed): Promise<ScriptEntry[]> => {
  const safe = parsed.items.filter((i) => SAFE_NAME.test(i.name));
  switch (file) {
    case 'package.json': {
      const pm = await packageManager(dir, parsed.pkg);
      return safe.map((i) => entry('npm', file, i.name, `${pm} run ${i.name}`, i.line));
    }
    case 'deno.json':
    case 'deno.jsonc':
      return safe.map((i) => entry('deno', file, i.name, `deno task ${i.name}`, i.line));
    case 'Makefile':
    case 'makefile':
    case 'GNUmakefile':
      return safe.map((i) => entry('make', file, i.name, `make ${i.name}`, i.line));
    case 'justfile':
      return safe.map((i) => entry('just', file, i.name, `just ${i.name}`, i.line));
    case 'Cargo.toml': {
      const bin = parsed.hasBin || (await exists(path.join(dir, 'src', 'main.rs')));
      return [...(bin ? ['run'] : []), 'build', 'test'].map((n) =>
        entry('cargo', file, n, `cargo ${n}`),
      );
    }
    case 'pyproject.toml': {
      const uv = await exists(path.join(dir, 'uv.lock'));
      return safe.flatMap((i) => {
        if (i.tag === 'pdm') return [entry('python', file, i.name, `pdm run ${i.name}`, i.line)];
        if (i.tag === 'poe') return [entry('python', file, i.name, `poe ${i.name}`, i.line)];
        return uv ? [entry('python', file, i.name, `uv run ${i.name}`, i.line)] : [];
      });
    }
  }
};

/** Parsed contents of one file, from the cache when its mtime and size match. */
const load = async (dir: string, file: ConfigFile): Promise<Parsed | null> => {
  const full = path.join(dir, file);
  const info = await stat(full);
  const hit = cache.get(full);
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.parsed;
  let parsed: Parsed | null;
  try {
    parsed = parse(file, await readFile(full, 'utf8'));
  } catch {
    parsed = null;
  }
  cache.set(full, { mtimeMs: info.mtimeMs, size: info.size, parsed });
  return parsed;
};

/** One file's entries, with lines. A missing or unreadable file gives none. */
export const detectFile = async (dir: string, file: string): Promise<ScriptEntry[]> => {
  if (!(PROCESS_CONFIG_FILES as readonly string[]).includes(file)) return [];
  const parsed = await load(dir, file as ConfigFile).catch(() => null);
  return parsed ? entriesOf(dir, file as ConfigFile, parsed) : [];
};

/**
 * What a package.json script or a deno task runs, read from the file now and
 * not from the cache: an agent's approval binds to it. The `pre` and `post`
 * scripts npm runs around a script are part of it. Undefined for the other
 * files, whose recipes aren't parsed, and for a file that can't be read.
 */
export const scriptBody = async (
  dir: string,
  file: string,
  name: string,
): Promise<string | undefined> => {
  const deno = file === 'deno.json' || file === 'deno.jsonc';
  if (file !== 'package.json' && !deno) return undefined;
  try {
    const raw = await readFile(path.join(dir, file), 'utf8');
    const text = raw.startsWith('﻿') ? raw.slice(1) : raw;
    const value: unknown = JSON.parse(deno ? stripJsonc(text) : text);
    const table = (value as Record<string, unknown> | null)?.[deno ? 'tasks' : 'scripts'];
    if (typeof table !== 'object' || table === null) return undefined;
    const at = (key: string): string | undefined => {
      const body = (table as Record<string, unknown>)[key];
      return typeof body === 'string' ? body : undefined;
    };
    const main = at(name);
    if (main === undefined || deno) return main;
    const around = [`pre${name}`, name, `post${name}`].filter((key) => at(key) !== undefined);
    return around.length === 1 ? main : around.map((key) => `${key}: ${at(key)}`).join('\n');
  } catch {
    return undefined;
  }
};

/** Every config file in `dir`. A file that can't be read is noted, not fatal. */
export const detectFolder = async (dir: string): Promise<Detected> => {
  const result: Detected = { entries: [], notes: [] };
  const present = new Set(await readdir(dir).catch(() => [] as string[]));
  for (const file of PROCESS_CONFIG_FILES) {
    if (!present.has(file)) continue;
    const parsed = await load(dir, file).catch(() => null);
    if (parsed) result.entries.push(...(await entriesOf(dir, file, parsed)));
    else result.notes.push({ file, message: `Couldn't read ${file}` });
  }
  return result;
};
