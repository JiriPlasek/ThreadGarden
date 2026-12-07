/**
 * `files.definition` (go to definition, spec "Go to definition", approach C):
 * exact for TypeScript and JavaScript through the project's own `typescript`
 * package, found by search for everything else.
 *
 * TypeScript: for `.ts .tsx .mts .cts .js .jsx .mjs .cjs` files, with a
 * `typescript` package in the project's `node_modules`, looked for by format
 * on save's trust rules (`projectCodeFolders`: the git-trusted top with
 * `safe.directory=` reset, the user's own folders, never above home). Its
 * language service runs in a worker thread (`ts-worker.ts`) for the nearest
 * tsconfig.json / jsconfig.json up to that top. A request waits at most
 * `TS_TIMEOUT_MS`; on a timeout, an error or no answer it falls back to
 * search, and the worker keeps building so the next one is exact. The worker
 * goes after `TS_IDLE_MS` unused, and one that hangs is stopped. A project
 * whose TypeScript hung, ran out of memory or crashed uses search for
 * `TS_BENCH_MS` (logged); the next request starts a new worker.
 *
 * `files.*` stays inside the chat's folder: targets outside it (a hoisted
 * package, a sibling folder, TypeScript's own `lib.*.d.ts`) are dropped, and
 * when only those remain the answer names where they are (`outside`).
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { totalmem } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  FILE_DEFINITION_MAX,
  FILE_TEXT_MAX,
  FILES_ERRORS,
  type FileDefinitionResult,
  type FileDefinitionTarget,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { foldersUp, projectCodeFolders, type ProjectLookup } from './format.js';
import type { FileIndex } from './file-index.js';
import { isInside, resolveInProject } from './project-path.js';
import { LINE_BREAK, SEARCH_TIMEOUT_MS, searchDefinition } from './search-definition.js';
import { TS_WORKER_SOURCE } from './ts-worker.js';

/** How long a TypeScript answer is waited for before search answers instead. */
export const TS_TIMEOUT_MS = 5_000;
/** An unused worker (and each of its services) goes after this. */
export const TS_IDLE_MS = 10 * 60_000;
/** Language services kept at once (each holds a whole project's program). */
export const TS_SERVICES_MAX = 2;
/** A request still unanswered after this means the worker hangs: it is stopped. */
export const TS_HANG_MS = 2 * 60_000;
/**
 * A project whose TypeScript hung, ran out of memory or crashed uses search
 * this long, rather than being built again on every F12.
 */
export const TS_BENCH_MS = 10 * 60_000;

const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const CONFIGS = ['tsconfig.json', 'jsconfig.json'];

export type DefinitionOptions = ProjectLookup & {
  /** The project's file list, for search outside git. */
  index: FileIndex;
  /** Read on each request (default `TS_TIMEOUT_MS`). */
  tsTimeoutMs?: number;
  searchTimeoutMs?: number;
  idleMs?: number;
  servicesMax?: number;
  hangMs?: number;
  benchMs?: number;
  /** Where a project's TypeScript is given up on for a while is told. */
  log?: (message: string) => void;
  /** Starts the TypeScript worker (tests: a fake). */
  spawn?: () => WorkerLike;
};

type TsDef = { file: string; line: number; column: number; preview: string };
type TsAnswer = { defs: TsDef[] } | { unsupported: true } | { error: string };
type TsRequest = {
  ts: string;
  config: string | null;
  dir: string;
  file: string;
  text: string;
  pos: number;
};

/** What `TsWorker` needs of a worker thread (a fake one in tests). */
export type WorkerLike = {
  on(event: 'message', fn: (m: TsAnswer & { id: number }) => void): unknown;
  on(event: 'error', fn: (err: Error & { code?: string }) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  postMessage(m: unknown): void;
  terminate(): Promise<number>;
  unref(): void;
};

/** Why a worker went with requests in flight: their projects use search for a while. */
export type TsLoss = 'hang' | 'memory' | 'crash';

/**
 * The heap a worker may use: a quarter of the machine's memory, between 512
 * MB and 1536 MB. Two big programs (the most kept) fit in 1536 MB; VS Code
 * gives its single tsserver 3 GB, but this runs beside the service on what
 * may be a small machine, where running out kills only the worker.
 */
export const tsHeapMb = (totalBytes: number = totalmem()): number =>
  Math.round(Math.min(1536, Math.max(512, totalBytes / 1024 / 1024 / 4)));

const spawnWorker = (): WorkerLike =>
  new Worker(TS_WORKER_SOURCE, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: tsHeapMb() },
  }) as unknown as WorkerLike;

export type TsWorkerOptions = {
  idleMs: number;
  servicesMax: number;
  /** A request unanswered this long means the worker hangs (default `TS_HANG_MS`). */
  hangMs?: number;
  /** Starts a worker (tests: a fake). */
  spawn?: () => WorkerLike;
  /** The worker went with requests for `projects` in flight. */
  onLost?: (projects: string[], why: TsLoss) => void;
};

/**
 * The worker running language services: started on first use, stopped when
 * idle, hung, out of memory or crashed. The next request starts a new one.
 */
export class TsWorker {
  private worker: WorkerLike | null = null;
  private seq = 0;
  private readonly pending = new Map<number, (a: TsAnswer) => void>();
  private idle: NodeJS.Timeout | null = null;
  private hang: NodeJS.Timeout | null = null;
  /** Requests still unanswered (timed out or not): when sent, and for which project. */
  private readonly sent = new Map<number, { at: number; project: string }>();

  constructor(private readonly o: TsWorkerOptions) {}

  /** The answer, or 'timeout' after `timeoutMs` (the worker carries on with it). */
  ask(req: TsRequest, timeoutMs: number, project = ''): Promise<TsAnswer | 'timeout'> {
    const worker = this.start();
    const id = ++this.seq;
    this.sent.set(id, { at: Date.now(), project });
    this.watch();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve('timeout');
      }, timeoutMs);
      this.pending.set(id, (a) => {
        clearTimeout(timer);
        resolve(a);
      });
      worker.postMessage({ id, ...req, servicesMax: this.o.servicesMax, idleMs: this.o.idleMs });
      this.rest();
    });
  }

  /** A worker is running. */
  get running(): boolean {
    return this.worker !== null;
  }

  async close(): Promise<void> {
    const w = this.worker;
    this.stop();
    if (w) await w.terminate().catch(() => {});
  }

  private start(): WorkerLike {
    if (this.worker) return this.worker;
    const w = (this.o.spawn ?? spawnWorker)();
    w.unref();
    w.on('message', (m) => {
      this.sent.delete(m.id);
      this.watch();
      this.pending.get(m.id)?.(m);
      this.pending.delete(m.id);
      this.rest();
    });
    const gone = (why: string, loss: TsLoss): void => {
      if (this.worker !== w) return;
      this.stop(why, loss);
    };
    w.on('error', (err) =>
      err.code === 'ERR_WORKER_OUT_OF_MEMORY'
        ? gone('TypeScript ran out of memory', 'memory')
        : gone(err.message, 'crash'),
    );
    w.on('exit', () => gone('TypeScript stopped', 'crash'));
    this.worker = w;
    return w;
  }

  /**
   * Forgets the worker (it is gone or going); what waits for it gets an
   * error. Lost (`loss`): the projects it was working on are reported.
   */
  private stop(why = 'TypeScript stopped', loss?: TsLoss): void {
    const w = this.worker;
    this.worker = null;
    if (this.idle) clearTimeout(this.idle);
    if (this.hang) clearTimeout(this.hang);
    this.idle = this.hang = null;
    const projects = [...new Set([...this.sent.values()].map((s) => s.project))];
    this.sent.clear();
    for (const answer of this.pending.values()) answer({ error: why });
    this.pending.clear();
    if (w) void w.terminate().catch(() => {});
    if (loss && projects.length > 0) this.o.onLost?.(projects, loss);
  }

  /** Stops the worker once nothing has used it for `idleMs`. */
  private rest(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.sent.size === 0) this.stop();
      else this.rest();
    }, this.o.idleMs);
    this.idle.unref();
  }

  /** Stops the worker when its oldest request has gone unanswered for `hangMs`. */
  private watch(): void {
    if (this.hang) clearTimeout(this.hang);
    this.hang = null;
    if (this.sent.size === 0) return;
    const oldest = Math.min(...[...this.sent.values()].map((s) => s.at));
    this.hang = setTimeout(
      () => this.stop('TypeScript took too long', 'hang'),
      Math.max(oldest + (this.o.hangMs ?? TS_HANG_MS) - Date.now(), 0),
    );
    this.hang.unref();
  }
}

/**
 * The offset (UTF-16) of a 1-based line and column in `text`, kept inside
 * it. Lines end as TypeScript's do (CRLF, CR, LF, U+2028, U+2029).
 */
const offsetOf = (text: string, line: number, column: number): number => {
  const breaks = new RegExp(LINE_BREAK.source, 'g');
  let at = 0;
  for (let i = 1; i < line; i++) {
    breaks.lastIndex = at;
    const m = breaks.exec(text);
    if (!m) return text.length;
    at = m.index + m[0].length;
  }
  breaks.lastIndex = at;
  const lineEnd = breaks.exec(text)?.index ?? text.length;
  return Math.min(at + column - 1, lineEnd);
};

/** The main file of an installed `typescript` in one of `folders`' node_modules, or null. */
const findTypescript = async (folders: string[]): Promise<string | null> => {
  for (const dir of folders) {
    const pkgDir = path.join(dir, 'node_modules', 'typescript');
    const pkg = await readFile(path.join(pkgDir, 'package.json'), 'utf8')
      .then((t) => JSON.parse(t) as { main?: unknown })
      .catch(() => null);
    if (!pkg) continue;
    const main = path.resolve(pkgDir, typeof pkg.main === 'string' ? pkg.main : 'index.js');
    // Its own file, never somewhere else.
    if (!isInside(pkgDir, main) || main === pkgDir) return null;
    return (await stat(main).catch(() => null))?.isFile() ? main : null;
  }
  return null;
};

/** The nearest tsconfig.json / jsconfig.json from `from` up to `top`, or null. */
const findConfig = async (from: string, top: string): Promise<string | null> => {
  for (const dir of foldersUp(from, top)) {
    for (const name of CONFIGS) {
      const p = path.join(dir, name);
      if ((await stat(p).catch(() => null))?.isFile()) return p;
    }
  }
  return null;
};

/** How a place outside the folder is named: its package, or TypeScript's lib file, or its file. */
const outsideName = (file: string): string => {
  const parts = path.resolve(file).split(path.sep);
  const base = parts.at(-1) ?? file;
  if (/^lib\..*\.d\.ts$/.test(base)) return base;
  const nm = parts.lastIndexOf('node_modules');
  if (nm >= 0 && parts[nm + 1]) {
    const name = parts[nm + 1]!;
    return name.startsWith('@') && parts[nm + 2] ? `${name}/${parts[nm + 2]}` : name;
  }
  return base;
};

const LOSSES: Record<TsLoss, string> = {
  hang: 'took too long',
  memory: 'ran out of memory',
  crash: 'stopped',
};

export class Definitions {
  private readonly worker: TsWorker;
  /** Projects (`typescript` + config, or folder) that use search until a time. */
  private readonly benched = new Map<string, number>();

  constructor(private readonly o: DefinitionOptions) {
    this.worker = new TsWorker({
      idleMs: o.idleMs ?? TS_IDLE_MS,
      servicesMax: o.servicesMax ?? TS_SERVICES_MAX,
      ...(o.hangMs === undefined ? {} : { hangMs: o.hangMs }),
      ...(o.spawn ? { spawn: o.spawn } : {}),
      onLost: (projects, why) => {
        const ms = o.benchMs ?? TS_BENCH_MS;
        for (const p of projects) {
          this.benched.set(p, Date.now() + ms);
          o.log?.(
            `go to definition: TypeScript ${LOSSES[why]} for ${p.split('\0')[1]}; ` +
              `search answers there for ${Math.round(ms / 60_000)} min`,
          );
        }
      },
    });
  }

  close(): Promise<void> {
    return this.worker.close();
  }

  /**
   * Where the name at `line`/`column` (1-based) of `rel` in the chat's folder
   * `cwd` is defined; `content` is the file's unsaved text.
   */
  async find(
    cwd: string,
    rel: string,
    line: number,
    column: number,
    content?: string,
  ): Promise<FileDefinitionResult> {
    const where = await resolveInProject(cwd, rel, { allowMissing: content !== undefined });
    let text = content;
    if (text === undefined) {
      const s = await stat(where.abs);
      if (!s.isFile()) throw new ServiceError(FILES_ERRORS.notAFile, `${where.rel} is not a file`);
      if (s.size > FILE_TEXT_MAX) throw new ServiceError(FILES_ERRORS.tooLarge, 'Too large');
      text = await readFile(where.abs, 'utf8');
    }
    const offset = offsetOf(text, line, column);
    // Search runs alongside TypeScript: a fallback is ready when TypeScript's time is up.
    const searching = searchDefinition(where.root, where.rel, text, offset, {
      index: this.o.index,
      timeoutMs: this.o.searchTimeoutMs ?? SEARCH_TIMEOUT_MS,
    }).then(
      (targets): FileDefinitionResult => ({ targets, via: 'search' }),
      (err: unknown) => ({ err }),
    );
    if (TS_EXTS.has(path.extname(where.abs).toLowerCase())) {
      const deadline = Date.now() + (this.o.tsTimeoutMs ?? TS_TIMEOUT_MS);
      const exact = await this.typescript(where.abs, where.root, text, offset, deadline).catch(
        () => null,
      );
      if (exact) return exact;
    }
    const found = await searching;
    if ('err' in found) throw found.err;
    return found;
  }

  /**
   * The project's TypeScript's answer by `deadline` (finding it included);
   * null when it has none in time (search answers then).
   */
  private async typescript(
    abs: string,
    root: string,
    text: string,
    pos: number,
    deadline: number,
  ): Promise<FileDefinitionResult | null> {
    const dir = path.dirname(abs);
    const { top, folders } = await projectCodeFolders(dir, root, this.o);
    const ts = await findTypescript(folders);
    if (!ts) return null;
    const config = await findConfig(dir, top);
    const project = `${ts}\0${config ?? dir}`;
    const until = this.benched.get(project);
    if (until !== undefined) {
      if (Date.now() < until) return null;
      this.benched.delete(project);
    }
    const answer = await this.worker.ask(
      { ts, config, dir, file: abs, text, pos },
      Math.max(deadline - Date.now(), 0),
      project,
    );
    if (answer === 'timeout' || !('defs' in answer)) return null;
    const targets: FileDefinitionTarget[] = [];
    const seen = new Set<string>();
    let outside: string | null = null;
    for (const d of answer.defs) {
      const p = path.resolve(d.file);
      const real = await realpath(p).catch(() => p);
      if (!isInside(root, real)) {
        outside ??= outsideName(real);
        continue;
      }
      const rel = path.relative(root, real).split(path.sep).join('/');
      const key = `${rel}:${d.line}:${d.column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ path: rel, line: d.line, column: d.column, preview: d.preview });
    }
    if (targets.length > 0) {
      return { targets: targets.slice(0, FILE_DEFINITION_MAX), via: 'typescript' };
    }
    return outside === null ? null : { targets: [], via: 'typescript', outside };
  }
}
