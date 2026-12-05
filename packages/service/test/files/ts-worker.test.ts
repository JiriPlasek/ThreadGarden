/**
 * Go to definition's TypeScript worker, without TypeScript: its services (run
 * in-process with a stand-in `typescript`, fake timers for idling), and the
 * main side's worker handling (a stand-in worker: hangs, idling, running out
 * of memory, and giving a project up for a while).
 */
import { EventEmitter } from 'node:events';
import { readFileSync, utimesSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Definitions, TsWorker, tsHeapMb, type WorkerLike } from '../../src/files/definition.js';
import { FileIndex } from '../../src/files/file-index.js';
import { TS_WORKER_SOURCE } from '../../src/files/ts-worker.js';
import { put, tmpProject } from './helpers.js';

afterEach(() => {
  vi.useRealTimers();
});

const TS = '/fake/typescript.js';
const IDLE = 600_000;

type Made = {
  host: { getScriptVersion(f: string): string };
  disposed: boolean;
  versions: string[];
};

/** Enough of `typescript` for the worker's services: configs list their `files`. */
const fakeTs = () => {
  const made: Made[] = [];
  /** How many services were alive when each was made. */
  const aliveAtMake: number[] = [];
  const read = (f: string): string | undefined => {
    try {
      return readFileSync(f, 'utf8');
    } catch {
      return undefined;
    }
  };
  const ts = {
    sys: {
      useCaseSensitiveFileNames: true,
      readFile: read,
      fileExists: (f: string) => read(f) !== undefined,
      readDirectory: () => [],
      directoryExists: () => true,
      getDirectories: () => [],
      realpath: (p: string) => p,
    },
    readConfigFile: (f: string, r: (f: string) => string | undefined) => ({
      config: JSON.parse(r(f) ?? '{}'),
    }),
    parseJsonConfigFileContent: (config: { files?: string[] }, _sys: unknown, dir: string) => ({
      options: {},
      fileNames: (config.files ?? []).map((f) => path.resolve(dir, f)),
    }),
    resolveProjectReferencePath: (r: { path: string }) => r.path,
    flattenDiagnosticMessageText: (m: unknown) => String(m),
    ScriptTarget: { ES2022: 9, Latest: 99 },
    ModuleKind: { ESNext: 99 },
    ModuleResolutionKind: { Bundler: 100 },
    JsxEmit: { Preserve: 1 },
    getDefaultLibFilePath: () => '/lib.d.ts',
    ScriptSnapshot: { fromString: (t: string) => t },
    createDocumentRegistry: () => ({}),
    createLanguageService: (host: Made['host']) => {
      aliveAtMake.push(made.filter((m) => !m.disposed).length);
      const entry: Made = { host, disposed: false, versions: [] };
      made.push(entry);
      return {
        getDefinitionAtPosition: (file: string) => {
          entry.versions.push(host.getScriptVersion(file));
          return [];
        },
        getProgram: () => undefined,
        dispose: () => {
          entry.disposed = true;
        },
      };
    },
    getLineAndCharacterOfPosition: () => ({ line: 0, character: 0 }),
    getLineStarts: () => [0],
    createSourceFile: (_f: string, text: string) => ({ text }),
  };
  return { ts, made, aliveAtMake };
};

/** The worker's code run here, with the stand-in `typescript`. */
const workerCore = () => {
  const fake = fakeTs();
  const real = createRequire(import.meta.url);
  const mod = {
    exports: {} as { handle(m: unknown): unknown; services: Map<string, unknown> },
  };
  const req = (id: string): unknown =>
    id === 'node:worker_threads' ? { parentPort: null } : id === TS ? fake.ts : real(id);
  new Function('require', 'module', TS_WORKER_SOURCE)(req, mod);
  return { ...mod.exports, ...fake };
};

/** A project folder with a tsconfig listing `a.ts`. */
const project = (config: unknown = { files: ['a.ts'] }) => {
  const dir = tmpProject();
  const tsconfig = put(dir, 'tsconfig.json', JSON.stringify(config));
  const file = put(dir, 'a.ts', 'export const a = 1;\n');
  return { dir, tsconfig, file };
};

const ask = (p: { dir: string; tsconfig: string; file: string }, text = 'x') => ({
  ts: TS,
  config: p.tsconfig,
  dir: p.dir,
  file: p.file,
  text,
  pos: 0,
  servicesMax: 2,
  idleMs: IDLE,
});

/** Moves a file's modification time on (as an edit would). */
const touch = (f: string, s: number) => utimesSync(f, new Date(), new Date(Date.now() + s * 1000));

describe('the TypeScript worker: its services', () => {
  it('keeps two, dropping the least recently used before building a third', () => {
    const w = workerCore();
    const [p1, p2, p3] = [project(), project(), project()];
    w.handle(ask(p1));
    w.handle(ask(p2));
    w.handle(ask(p3));
    // Never three programs at once: the first went before the third was built.
    expect(w.aliveAtMake).toEqual([0, 1, 1]);
    expect(w.made.map((m) => m.disposed)).toEqual([true, false, false]);
    w.handle(ask(p2)); // p2 is now the most recent: p3 goes for p1
    w.handle(ask(p1));
    expect(w.made.map((m) => m.disposed)).toEqual([true, false, true, false]);
    expect(w.services.size).toBe(2);
  });

  it('drops a service unused for the idle time', () => {
    vi.useFakeTimers();
    const w = workerCore();
    w.handle(ask(project()));
    vi.advanceTimersByTime(IDLE + 60_000);
    expect(w.made[0]!.disposed).toBe(true);
    expect(w.services.size).toBe(0);
  });

  it('keeps the open file at its version while its text is the same', () => {
    const w = workerCore();
    const p = project();
    w.handle(ask(p, 'one'));
    w.handle(ask(p, 'one'));
    w.handle(ask(p, 'two'));
    const [a, b, c] = w.made[0]!.versions;
    expect(a).toBe(b);
    expect(c).not.toBe(b);
  });

  it('builds again when the tsconfig, or one it extends, changed on disk', () => {
    const w = workerCore();
    const p = project({ extends: './base', files: ['a.ts'] });
    const base = put(p.dir, 'base.json', '{}');
    w.handle(ask(p));
    w.handle(ask(p));
    expect(w.made).toHaveLength(1);
    touch(p.tsconfig, 10);
    w.handle(ask(p));
    expect(w.made).toHaveLength(2);
    expect(w.made[0]!.disposed).toBe(true);
    touch(base, 20);
    w.handle(ask(p));
    expect(w.made).toHaveLength(3);
  });
});

/** A stand-in worker thread: `answer` decides what each request gets, if anything. */
class FakeWorker extends EventEmitter {
  posted: { id: number }[] = [];
  terminated = 0;
  constructor(private readonly answer?: (w: FakeWorker, m: { id: number }) => void) {
    super();
  }
  postMessage(m: { id: number }): void {
    this.posted.push(m);
    this.answer?.(this, m);
  }
  terminate(): Promise<number> {
    this.terminated++;
    return Promise.resolve(0);
  }
  unref(): void {}
}

const spawner = (answer?: (w: FakeWorker, m: { id: number }) => void) => {
  const workers: FakeWorker[] = [];
  const spawn = (): WorkerLike => {
    const w = new FakeWorker(answer);
    workers.push(w);
    return w as unknown as WorkerLike;
  };
  return { workers, spawn };
};

const REQ = { ts: TS, config: null, dir: '/p', file: '/p/a.ts', text: '', pos: 0 };

describe('the TypeScript worker: the main side', () => {
  it('stops a worker that hangs, says which project, and starts a new one next time', async () => {
    vi.useFakeTimers();
    const { workers, spawn } = spawner();
    const onLost = vi.fn();
    const tw = new TsWorker({ idleMs: IDLE, servicesMax: 2, hangMs: 120_000, spawn, onLost });
    const first = tw.ask(REQ, 5_000, 'p1');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toBe('timeout');
    expect(workers[0]!.terminated).toBe(0); // still building, for next time
    await vi.advanceTimersByTimeAsync(115_000);
    expect(workers[0]!.terminated).toBe(1);
    expect(onLost).toHaveBeenCalledWith(['p1'], 'hang');
    void tw.ask(REQ, 5_000, 'p1');
    expect(workers).toHaveLength(2);
    await tw.close();
  });

  it('stops an idle worker, never one still working', async () => {
    vi.useFakeTimers();
    const { workers, spawn } = spawner((w, m) =>
      queueMicrotask(() => w.emit('message', { id: m.id, defs: [] })),
    );
    const tw = new TsWorker({ idleMs: IDLE, servicesMax: 2, spawn });
    expect(await tw.ask(REQ, 5_000)).toEqual({ id: 1, defs: [] });
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(tw.running).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(tw.running).toBe(false);
    expect(workers[0]!.terminated).toBe(1);
  });

  it('a worker out of memory: an error now, the project reported, a new worker next', async () => {
    const { workers, spawn } = spawner((w) =>
      queueMicrotask(() =>
        w.emit('error', Object.assign(new Error('heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' })),
      ),
    );
    const onLost = vi.fn();
    const tw = new TsWorker({ idleMs: IDLE, servicesMax: 2, spawn, onLost });
    expect(await tw.ask(REQ, 5_000, 'big')).toEqual({ error: 'TypeScript ran out of memory' });
    expect(onLost).toHaveBeenCalledWith(['big'], 'memory');
    void tw.ask(REQ, 5_000, 'other');
    expect(workers).toHaveLength(2);
    await tw.close();
  });

  it('gives a worker a quarter of the memory, from 512 MB to 1536 MB', () => {
    const gb = 1024 ** 3;
    expect(tsHeapMb(2 * gb)).toBe(512);
    expect(tsHeapMb(4 * gb)).toBe(1024);
    expect(tsHeapMb(32 * gb)).toBe(1536);
  });
});

describe('go to definition gives up on a project for a while', () => {
  const setup = () => {
    const root = tmpProject();
    // Only found, never loaded: the worker is a stand-in.
    put(root, 'node_modules/typescript/package.json', '{"main":"index.js"}');
    put(root, 'node_modules/typescript/index.js', '');
    put(root, 'tsconfig.json', '{}');
    put(root, 'b.ts', 'export function helper() {}\n');
    return root;
  };

  for (const [what, answer, said] of [
    ['hangs', undefined, 'took too long'],
    [
      'runs out of memory',
      (w: FakeWorker) =>
        queueMicrotask(() =>
          w.emit('error', Object.assign(new Error('heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' })),
        ),
      'ran out of memory',
    ],
  ] as const) {
    it(`when its TypeScript ${what}: search, and it is not asked again`, async () => {
      const root = setup();
      const { workers, spawn } = spawner(answer);
      const log = vi.fn();
      const d = new Definitions({
        index: new FileIndex(),
        tsTimeoutMs: 20,
        hangMs: 100,
        spawn,
        log,
      });
      try {
        const first = await d.find(root, 'a.ts', 1, 1, 'helper();\n');
        expect(first.via).toBe('search');
        await vi.waitFor(() => expect(log).toHaveBeenCalledOnce(), { timeout: 2_000 });
        expect(log.mock.calls[0]![0]).toContain(said);
        expect(log.mock.calls[0]![0]).toContain('search answers there for 10 min');
        const next = await d.find(root, 'a.ts', 1, 1, 'helper();\n');
        expect(next.targets.map((t) => t.path)).toEqual(['b.ts']);
        expect(workers.flatMap((w) => w.posted)).toHaveLength(1);
      } finally {
        await d.close();
      }
    });
  }
});
