/**
 * Go to definition by search (spec "Go to definition", approach C): for
 * files TypeScript doesn't cover, and when it can't answer. The name at the
 * position is looked for with definition patterns for the file's language
 * family (JS/TS/Svelte/Vue, Python, Rust, Go, Java/Kotlin/C#, C/C++, Ruby,
 * PHP, else generic ones): `git grep -E` over the tracked files of the chat's
 * folder (`safe.directory=` reset, as format on save asks git), or, outside
 * git (not a repo, or one git refuses), over the file index's list (its walk
 * and caps). The open file is searched in its unsaved text instead.
 *
 * Ranking: the open file first, then the files it imports, then by how far
 * their folder is from its folder. At most `FILE_DEFINITION_MAX`, within
 * `SEARCH_TIMEOUT_MS`. Fast and language-agnostic, sometimes wrong.
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { FILE_DEFINITION_MAX, type FileDefinitionTarget } from '@threadgarden/protocol';
import { cleanEnv } from '../power/push-check.js';
import type { FileIndex } from './file-index.js';
import { gitPath } from './git.js';

/** How long a search may take. */
export const SEARCH_TIMEOUT_MS = 3_000;
/** Larger files are skipped by the folder walk. */
const WALK_FILE_MAX = 1024 * 1024;
const PREVIEW_MAX = 200;

export type SearchOptions = {
  /** The project's file list, for a folder outside git. */
  index: FileIndex;
  timeoutMs?: number;
};

const WORD = /[\p{L}\p{N}_$]/u;

/** The identifier at `offset` (or just before it) in `text`; null when there is none. */
export const identifierAt = (text: string, offset: number): string | null => {
  let at = offset;
  if (!WORD.test(text[at] ?? '')) at--;
  if (at < 0 || !WORD.test(text[at] ?? '')) return null;
  let from = at;
  let to = at + 1;
  while (from > 0 && WORD.test(text[from - 1]!)) from--;
  while (to < text.length && WORD.test(text[to]!)) to++;
  const word = text.slice(from, to);
  return /^\p{N}/u.test(word) ? null : word;
};

/**
 * Patterns are written once for two dialects: `[~]` is a space or tab, and
 * `~` alone inside a bracket the same (POSIX ERE has no `\t`; git grep gets
 * `[:blank:]`, JavaScript ` \t`). `X` is the name, `END` the end of a word.
 */
const END = '([^A-Za-z0-9_$]|$)';
const forGit = (p: string): string => p.replaceAll('~', '[:blank:]');
const forJs = (p: string): RegExp => new RegExp(p.replaceAll('~', ' \\t'));

type Family = { exts: string[]; patterns: (x: string) => string[] };

const JS: Family = {
  exts: ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'svelte', 'vue', 'astro'],
  patterns: (x) => [
    `^[~]*(export[~]+)?(default[~]+)?(declare[~]+)?(async[~]+)?function[~]*\\*?[~]*${x}[~]*[(<]`,
    `^[~]*(export[~]+)?(declare[~]+)?(const|let|var)[~]+${x}[~]*[=:;]`,
    `^[~]*(export[~]+)?(default[~]+)?(declare[~]+)?(abstract[~]+)?(const[~]+)?(class|interface|type|enum|namespace|module)[~]+${x}${END}`,
    `^[~]*((public|private|protected|static|readonly|async|override|get|set)[~]+)*\\*?${x}[~]*(<[^>]*>)?\\([^)]*\\)[~]*(:[^{]*)?\\{[~]*$`,
    `^[~]*((public|private|protected|static|readonly)[~]+)*${x}[~]*[:=][~]*(async[~]*)?(\\([^)]*\\)|[A-Za-z0-9_$]+)[~]*=>`,
  ],
};
const PYTHON: Family = {
  exts: ['py', 'pyi'],
  patterns: (x) => [
    `^[~]*(async[~]+)?def[~]+${x}[~]*\\(`,
    `^[~]*class[~]+${x}[~]*[:(]`,
    `^${x}[~]*(:[^=]*)?=([^=]|$)`,
  ],
};
const VIS = '(pub(\\([^)]*\\))?[~]+)?';
const RUST: Family = {
  exts: ['rs'],
  patterns: (x) => [
    `^[~]*${VIS}((const|async|unsafe|extern[~]*("[^"]*")?)[~]+)*fn[~]+${x}[~]*[(<]`,
    `^[~]*${VIS}(struct|enum|trait|type|union|mod|const|static([~]+mut)?)[~]+${x}${END}`,
    `^[~]*macro_rules![~]*${x}${END}`,
  ],
};
const GO: Family = {
  exts: ['go'],
  patterns: (x) => [
    `^func[~]+(\\([^)]*\\)[~]*)?${x}[~]*[[(]`,
    `^[~]*type[~]+${x}${END}`,
    `^[~]*(var|const)[~]+${x}${END}`,
  ],
};
const JVM: Family = {
  exts: ['java', 'kt', 'kts', 'cs', 'scala', 'groovy'],
  patterns: (x) => [
    `(^|[^A-Za-z0-9_$])(class|interface|enum|record|struct|object|trait)[~]+${x}${END}`,
    `(^|[^A-Za-z0-9_$])fun[~]+(<[^>]*>[~]*)?([A-Za-z0-9_]+\\.)?${x}[~]*[(<]`,
    `(^|[^A-Za-z0-9_$])(val|var|def)[~]+${x}${END}`,
    `^[~]*((public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized|sealed|partial|extern|unsafe|open|suspend|inline)[~]+)+[A-Za-z0-9_<>,.?~]*[~]${x}[~]*[(<]`,
  ],
};
const C: Family = {
  exts: ['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'm', 'mm', 'ino'],
  patterns: (x) => [
    `^[~]*#[~]*define[~]+${x}${END}`,
    `^[~]*(typedef[~]+)?(struct|class|union|enum)([~]+class)?[~]+${x}[~]*($|[{:;])`,
    `typedef[~][^;]*[^A-Za-z0-9_]${x}[~]*;`,
    `^[A-Za-z_][A-Za-z0-9_~*&:<>,]*[~*&:]${x}[~]*\\([^;]*$`,
  ],
};
const RUBY: Family = {
  exts: ['rb', 'rake', 'gemspec'],
  patterns: (x) => [
    `^[~]*def[~]+(self\\.)?${x}${END}`,
    `^[~]*(class|module)[~]+([A-Za-z0-9_]+::)*${x}${END}`,
    `^[~]*${x}[~]*=([^=]|$)`,
    `attr_(reader|writer|accessor)[~].*:${x}${END}`,
  ],
};
const PHP: Family = {
  exts: ['php'],
  patterns: (x) => [
    `function[~]+&?${x}[~]*\\(`,
    `(^|[^A-Za-z0-9_$])(class|interface|trait|enum)[~]+${x}${END}`,
    `(^|[^A-Za-z0-9_$])const[~]+${x}${END}`,
    `define\\([~]*['"]${x}['"]`,
  ],
};
const GENERIC: Family = {
  exts: [],
  patterns: (x) => [
    `(^|[^A-Za-z0-9_$])(function|def|fn|func|fun|sub|proc|procedure|class|struct|interface|type|enum|trait|module|macro)[~]+${x}${END}`,
    `(^|[^A-Za-z0-9_$])(const|let|var|val|local)[~]+${x}[~]*=`,
  ],
};
const FAMILIES = [JS, PYTHON, RUST, GO, JVM, C, RUBY, PHP];

const extOf = (rel: string): string => path.posix.extname(rel).slice(1).toLowerCase();
const familyOf = (rel: string): Family =>
  FAMILIES.find((f) => f.exts.includes(extOf(rel))) ?? GENERIC;

/** `name` safe inside a pattern (only `$` of an identifier is special). */
const escaped = (name: string): string => name.replaceAll('$', '\\$');

type Hit = { path: string; line: number; text: string };

/** The lines of `text` that match, as hits in `rel`. */
const scan = (rel: string, text: string, res: RegExp[]): Hit[] => {
  const out: Hit[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, '');
    if (res.some((r) => r.test(line))) out.push({ path: rel, line: i + 1, text: line });
  }
  return out;
};

/** `git grep` output (`-z -n`): `path\0line\0text\n`, the path free to hold anything. */
const parseGrep = (out: string): Hit[] => {
  const hits: Hit[] = [];
  let i = 0;
  while (i < out.length) {
    const a = out.indexOf('\0', i);
    const b = a < 0 ? -1 : out.indexOf('\0', a + 1);
    if (b < 0) break;
    let end = out.indexOf('\n', b + 1);
    if (end < 0) end = out.length;
    hits.push({
      path: out.slice(i, a),
      line: Number(out.slice(a + 1, b)),
      text: out.slice(b + 1, end).replace(/\r$/, ''),
    });
    i = end + 1;
  }
  return hits;
};

/** git grep over the tracked files; null when git can't (not a repo, refused, missing). */
const gitGrep = (
  root: string,
  patterns: string[],
  exts: string[],
  timeoutMs: number,
): Promise<Hit[] | null> =>
  new Promise((resolve) => {
    // By its full path: a bare `git` on Windows may run a `git.exe` from the folder.
    const git = gitPath();
    if (!git) return resolve(null);
    const args = ['-c', 'safe.directory=', 'grep', '-n', '-z', '-I', '-E', '--no-color'];
    for (const p of patterns) args.push('-e', forGit(p));
    args.push('--', ...exts.map((e) => `*.${e}`));
    execFile(
      git,
      args,
      {
        cwd: root,
        timeout: timeoutMs,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        env: cleanEnv(),
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(parseGrep(stdout));
        const e = err as { killed?: boolean; code?: number | string };
        // 1 with nothing said: no line matched.
        if (e.code === 1 && !String(stderr ?? '').trim()) return resolve([]);
        // Timed out or too much: what came so far is not to be trusted; nothing.
        if (e.killed || e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve([]);
        resolve(null);
      },
    );
  });

/** The folder walk: the index's files of the family, read until the time is up. */
const walk = async (
  root: string,
  index: FileIndex,
  res: RegExp[],
  exts: string[],
  skip: string,
  deadline: number,
): Promise<Hit[]> => {
  const files = (await index.files(root)).filter(
    (f) => f !== skip && (exts.length === 0 || exts.includes(extOf(f))),
  );
  const hits: Hit[] = [];
  const BATCH = 16;
  for (let i = 0; i < files.length && Date.now() < deadline; i += BATCH) {
    const read = await Promise.all(
      files.slice(i, i + BATCH).map(async (rel) => {
        const abs = path.join(root, ...rel.split('/'));
        const s = await stat(abs).catch(() => null);
        if (!s?.isFile() || s.size > WALK_FILE_MAX) return [];
        const text = await readFile(abs, 'utf8').catch(() => null);
        return text === null || text.includes('\0') ? [] : scan(rel, text, res);
      }),
    );
    for (const r of read) hits.push(...r);
  }
  return hits;
};

const stripExt = (p: string): string => {
  const ext = path.posix.extname(p);
  return ext ? p.slice(0, -ext.length) : p;
};

/** What `text` (the file `rel`) imports: exact paths (no extension) and path endings. */
const importsOf = (rel: string, text: string): { exact: Set<string>; endings: string[] } => {
  const dir = path.posix.dirname(rel);
  const exact = new Set<string>();
  const endings: string[] = [];
  const relative = (spec: string): void => {
    if (!spec.startsWith('.')) return;
    const p = stripExt(path.posix.normalize(path.posix.join(dir, spec)));
    if (p.startsWith('..')) return;
    exact.add(p);
    exact.add(`${p}/index`);
    exact.add(`${p}/mod`);
  };
  for (const m of text.matchAll(
    /(?:\bfrom|\bimport|\brequire(?:_relative)?|\binclude(?:_once)?|\brequire_once)\s*\(?\s*['"]([^'"]+)['"]/g,
  )) {
    const spec = m[1]!;
    if (spec.startsWith('.')) relative(spec);
    else if (m[0].startsWith('require_relative')) relative(`./${spec}`);
  }
  for (const m of text.matchAll(/#\s*include\s*"([^"]+)"/g)) endings.push(stripExt(m[1]!));
  for (const m of text.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) {
    const mod = (m[1] ?? m[2])!;
    const dots = /^\.*/.exec(mod)![0].length;
    const asPath = mod.slice(dots).replaceAll('.', '/');
    if (dots > 0) {
      // `from .x import` is beside the file; each further dot is a folder up.
      relative(`./${'../'.repeat(dots - 1)}${asPath}`);
      relative(`./${'../'.repeat(dots - 1)}${asPath}/__init__`);
    } else {
      endings.push(asPath, `${asPath}/__init__`);
    }
  }
  for (const m of text.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm)) {
    relative(`./${m[1]!}`);
  }
  return { exact, endings };
};

/** How many folder steps apart two files' folders are. */
const distance = (a: string, b: string): number => {
  const pa = a.split('/').slice(0, -1);
  const pb = b.split('/').slice(0, -1);
  let common = 0;
  while (common < pa.length && common < pb.length && pa[common] === pb[common]) common++;
  return pa.length - common + (pb.length - common);
};

/** The column (1-based) of `name` as a whole word in `line`; 1 when not found. */
const columnOf = (line: string, name: string): number => {
  let at = line.indexOf(name);
  while (at >= 0) {
    const before = line[at - 1];
    const after = line[at + name.length];
    if (!(before && WORD.test(before)) && !(after && WORD.test(after))) return at + 1;
    at = line.indexOf(name, at + 1);
  }
  return 1;
};

/**
 * Where the name at `offset` of `text` (the open file `rel`, maybe unsaved)
 * is defined, by search inside the chat's folder `root` (a real path).
 */
export const searchDefinition = async (
  root: string,
  rel: string,
  text: string,
  offset: number,
  o: SearchOptions,
): Promise<FileDefinitionTarget[]> => {
  const name = identifierAt(text, offset);
  if (!name) return [];
  const timeoutMs = o.timeoutMs ?? SEARCH_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const family = familyOf(rel);
  const patterns = family.patterns(escaped(name));
  const res = patterns.map(forJs);
  const here = scan(rel, text, res);
  const others =
    (await gitGrep(root, patterns, family.exts, timeoutMs)) ??
    (await walk(root, o.index, res, family.exts, rel, deadline));
  const { exact, endings } = importsOf(rel, text);
  const imported = (p: string): boolean => {
    const s = stripExt(p);
    return exact.has(s) || endings.some((e) => s === e || s.endsWith(`/${e}`));
  };
  const ranked = [
    ...here.map((h) => ({ h, tier: 0, d: 0 })),
    ...others
      .filter((h) => h.path !== rel)
      .map((h) => ({ h, tier: imported(h.path) ? 1 : 2, d: distance(rel, h.path) })),
  ].sort(
    (a, b) =>
      a.tier - b.tier ||
      a.d - b.d ||
      (a.h.path < b.h.path ? -1 : a.h.path > b.h.path ? 1 : 0) ||
      a.h.line - b.h.line,
  );
  return ranked.slice(0, FILE_DEFINITION_MAX).map(({ h }) => ({
    path: h.path,
    line: h.line,
    column: columnOf(h.text, name),
    preview: h.text.trim().slice(0, PREVIEW_MAX),
  }));
};
