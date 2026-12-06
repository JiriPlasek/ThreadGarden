/**
 * The worker thread that runs a project's TypeScript language service for go
 * to definition. Building a service for a big project takes seconds of
 * synchronous work; in a worker it never blocks the service, and a request
 * that takes too long is answered by search while this keeps warming up.
 *
 * Its code is a string run with `eval`: the service ships as one bundled
 * file, with no worker file beside it. Plain CommonJS, no imports of ours.
 *
 * Requests (one at a time, in order): `{ id, ts, config, dir, file, text,
 * pos, servicesMax, idleMs }`: `ts` the project's `typescript` main file,
 * `config` its nearest tsconfig/jsconfig (null: an inferred project in
 * `dir`), `file` the open file with its unsaved `text`, `pos` the offset.
 * Answers: `{ id, defs: [{ file, line, column, preview }] }`,
 * `{ id, unsupported: true }` (no `createLanguageService`: TypeScript 7), or
 * `{ id, error }`.
 *
 * A solution-style config (`files: []` with `references`) is followed to the
 * referenced project that holds the file. tsconfig `plugins` are dropped (a
 * language service never loads them; tsserver would). One service per
 * config, at most `servicesMax`, the least recently used going first (before
 * a new one is built, so at most `servicesMax` programs are ever held), and
 * none kept past `idleMs` unused. A service whose tsconfig (or a tsconfig it
 * extends by a relative path) has changed on disk is built again. The open
 * file keeps its version while its text is the same: no needless rebuild.
 *
 * Outside a worker (`parentPort` null: the tests) it exports `handle` and
 * `services` instead of listening.
 */
export const TS_WORKER_SOURCE = String.raw`
'use strict';
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');

const libs = new Map();
/** Services by key, least recently used first. */
const services = new Map();
let servicesMax = 2;
let idleMs = 600000;
let overlayVersion = 0;

const loadTs = (file) => {
  let ts = libs.get(file);
  if (!ts) {
    ts = require(file);
    libs.set(file, ts);
  }
  return ts;
};

const keyOf = (ts, f) => {
  const p = path.resolve(f);
  return ts.sys.useCaseSensitiveFileNames ? p : p.toLowerCase();
};

const readConfig = (ts, file) => {
  const read = ts.readConfigFile(file, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  return ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(file), undefined, file);
};

/** The config that holds 'file': the nearest, or a project it references (solution style). */
const pickConfig = (ts, nearest, file) => {
  const want = keyOf(ts, file);
  const seen = new Set();
  const visit = (config, depth) => {
    const k = keyOf(ts, config);
    if (seen.has(k) || depth > 4) return null;
    seen.add(k);
    let parsed;
    try {
      parsed = readConfig(ts, config);
    } catch (err) {
      if (depth === 0) throw err;
      return null;
    }
    if (parsed.fileNames.some((f) => keyOf(ts, f) === want)) return { config, parsed };
    for (const ref of parsed.projectReferences || []) {
      const found = visit(path.resolve(ts.resolveProjectReferencePath(ref)), depth + 1);
      if (found) return found;
    }
    return depth === 0 ? { config, parsed } : null;
  };
  return visit(nearest, 0);
};

const JS_FILE = /\.(js|jsx|mjs|cjs)$/i;

const makeService = (ts, picked, dir) => {
  const options = picked
    ? Object.assign({}, picked.parsed.options)
    : {
        allowJs: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.Preserve,
        skipLibCheck: true,
      };
  delete options.plugins;
  const roots = picked ? picked.parsed.fileNames.slice() : [];
  const rootKeys = new Set(roots.map((f) => keyOf(ts, f)));
  const overlay = new Map();
  const cwd = picked ? path.dirname(picked.config) : dir;
  const host = {
    getCompilationSettings: () => options,
    getScriptFileNames: () => roots,
    getProjectReferences: () => (picked ? picked.parsed.projectReferences : undefined),
    // As tsserver: a referenced project is read from its source, never its
    // built .d.ts (or a missing one), so F12 lands in lib/src, not lib/dist.
    useSourceOfProjectReferenceRedirect: () => true,
    getScriptVersion: (f) => {
      const o = overlay.get(keyOf(ts, f));
      if (o) return 'o' + o.version;
      try {
        return String(fs.statSync(f).mtimeMs);
      } catch {
        return '0';
      }
    },
    getScriptSnapshot: (f) => {
      const o = overlay.get(keyOf(ts, f));
      const text = o ? o.text : ts.sys.readFile(f);
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => cwd,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: (f) => overlay.has(keyOf(ts, f)) || ts.sys.fileExists(f),
    readFile: (f, enc) => {
      const o = overlay.get(keyOf(ts, f));
      return o ? o.text : ts.sys.readFile(f, enc);
    },
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  };
  const registry = ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, cwd);
  const service = ts.createLanguageService(host, registry);
  return { ts, service, options, roots, rootKeys, overlay, last: Date.now() };
};

const drop = (k) => {
  const s = services.get(k);
  services.delete(k);
  try {
    if (s) s.service.dispose();
  } catch {}
};

/** Drops the least recently used services past 'keep', and every one idle past 'idleMs'. */
const evict = (keep) => {
  const now = Date.now();
  for (const [k, s] of services) {
    if (services.size > keep || now - s.last > idleMs) drop(k);
  }
};
setInterval(() => evict(servicesMax), 60000).unref();

const mtimeOf = (f) => {
  try {
    return fs.statSync(f).mtimeMs;
  } catch {
    return -1;
  }
};

/** A config and the configs it extends by a path (a package's are left: they rarely change). */
const configChain = (ts, config) => {
  const out = [];
  const visit = (f, depth) => {
    if (depth > 8 || out.includes(f)) return;
    out.push(f);
    const read = ts.readConfigFile(f, ts.sys.readFile);
    const ext = read && read.config ? read.config.extends : undefined;
    for (const e of [].concat(ext || [])) {
      if (typeof e !== 'string' || !(e.startsWith('.') || path.isAbsolute(e))) continue;
      const p = path.resolve(path.dirname(f), e);
      visit(/\.json$/i.test(p) || fs.existsSync(p) ? p : p + '.json', depth + 1);
    }
  };
  visit(config, 0);
  return out;
};

/** What a service's configs were on disk when it was built: part of its key. */
const stampsOf = (ts, picked, nearest) => {
  if (!picked) return [];
  const files = configChain(ts, picked.config);
  if (nearest && !files.includes(nearest)) files.push(nearest);
  return files.map((f) => [f, mtimeOf(f)]);
};
const fresh = (s) => s.stamps.every(([f, m]) => mtimeOf(f) === m);

/** The service for a request: one that already holds the file, else its config's. */
const serviceFor = (ts, m) => {
  const want = keyOf(ts, m.file);
  for (const [k, s] of services) {
    if (s.ts === ts && s.rootKeys.has(want)) {
      if (!fresh(s)) {
        drop(k);
        break;
      }
      services.delete(k);
      services.set(k, s);
      return s;
    }
  }
  const picked = m.config ? pickConfig(ts, m.config, m.file) : null;
  const key = m.ts + '\0' + (picked ? keyOf(ts, picked.config) : 'inferred:' + keyOf(ts, m.dir));
  let s = services.get(key);
  if (s && !fresh(s)) {
    drop(key);
    s = undefined;
  }
  if (s) services.delete(key);
  else {
    // Room first: never more programs in memory than 'servicesMax', even while building.
    evict(servicesMax - 1);
    s = makeService(ts, picked, m.dir);
    s.stamps = stampsOf(ts, picked, m.config);
  }
  services.set(key, s);
  return s;
};

/** Line 'line' (0-based) of a source file, by TypeScript's own line starts. */
const lineAt = (ts, sf, line) => {
  const starts = ts.getLineStarts(sf);
  const from = starts[line];
  if (from === undefined) return '';
  const to = line + 1 < starts.length ? starts[line + 1] : sf.text.length;
  return sf.text.slice(from, to).replace(/[\r\n\u2028\u2029]+$/, '');
};

const handle = (m) => {
  servicesMax = m.servicesMax;
  idleMs = m.idleMs;
  const ts = loadTs(m.ts);
  if (typeof ts.createLanguageService !== 'function') return { unsupported: true };
  const s = serviceFor(ts, m);
  s.last = Date.now();
  const want = keyOf(ts, m.file);
  const prev = s.overlay.get(want);
  // The same text keeps its version: TypeScript reuses the program as it is.
  for (const k of Array.from(s.overlay.keys())) if (k !== want) s.overlay.delete(k);
  if (!prev || prev.text !== m.text) s.overlay.set(want, { text: m.text, version: ++overlayVersion });
  if (!s.rootKeys.has(want)) {
    s.roots.push(m.file);
    s.rootKeys.add(want);
  }
  if (JS_FILE.test(m.file) && !s.options.allowJs) s.options.allowJs = true;
  const defs = s.service.getDefinitionAtPosition(m.file, m.pos) || [];
  const program = s.service.getProgram();
  evict(servicesMax);
  return {
    defs: defs.slice(0, 50).map((d) => {
      const sf =
        (program && program.getSourceFile(d.fileName)) ||
        ts.createSourceFile(d.fileName, ts.sys.readFile(d.fileName) || '', ts.ScriptTarget.Latest);
      const lc = ts.getLineAndCharacterOfPosition(sf, d.textSpan.start);
      return {
        file: d.fileName,
        line: lc.line + 1,
        column: lc.character + 1,
        preview: lineAt(ts, sf, lc.line).trim().slice(0, 200),
      };
    }),
  };
};

if (parentPort) {
  parentPort.on('message', (m) => {
    let answer;
    try {
      answer = handle(m);
    } catch (err) {
      answer = { error: String((err && err.message) || err) };
    }
    parentPort.postMessage(Object.assign({ id: m.id }, answer));
  });
} else {
  module.exports = { handle, services };
}
`;
