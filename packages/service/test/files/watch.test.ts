import { EventEmitter } from 'node:events';
import { mkdirSync, renameSync, rmSync, writeFileSync, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { EventMsg } from '@threadgarden/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveInProject } from '../../src/files/project-path.js';
import { FileWatches, type FileWatchesDeps } from '../../src/files/watch.js';
import { PROBE, probeBeside, untilWatchLive, writer } from '../watch-live.js';
import { put, tmpProject } from './helpers.js';

const until = async (check: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

let watches: FileWatches | undefined;
afterEach(() => {
  watches?.close();
  watches = undefined;
});

/**
 * A connection's `send` for tests of real file events: the probe's notices go
 * to `probes`, every other to `got`.
 */
const collect = () => {
  const got: EventMsg[] = [];
  const probes: EventMsg[] = [];
  const send = (e: EventMsg): void => {
    const probe = path.posix.basename((e.data as { path: string }).path) === PROBE;
    (probe ? probes : got).push(e);
  };
  return { got, probes, send };
};

/** Waits until the watch of `rel`'s folder is live: its probe (watched too) is heard of. */
const live = (root: string, rel: string, probes: EventMsg[]) =>
  untilWatchLive(writer(path.join(root, ...probeBeside(rel).split('/'))), () => probes.length > 0);

const newWatches = (o: Partial<FileWatchesDeps> = {}) => {
  watches = new FileWatches({
    resolve: (cwd, rel) => resolveInProject(cwd, rel, { allowMissing: true }),
    debounceMs: 20,
    // Linux's way, a watch per folder; the one recursive watch is tested below.
    recursive: false,
    ...o,
  });
  return watches;
};

describe('FileWatches', () => {
  it('tells the connection when a watched file changes, is deleted and comes back', async () => {
    const root = tmpProject();
    const file = put(root, 'src/a.ts', 'one\n');
    const { got, probes, send } = collect();
    const w = newWatches();
    await w.set('c1', send, 's1', root, ['src/a.ts', probeBeside('src/a.ts')]);
    expect(w.watchedFolders()).toEqual([path.dirname(file)]);
    await live(root, 'src/a.ts', probes);

    writeFileSync(file, 'two\n');
    await until(() => got.length >= 1);
    expect(got[0]).toMatchObject({
      event: 'files.changed',
      data: { sessionId: 's1', path: 'src/a.ts', version: expect.stringMatching(/:4:/) },
    });

    rmSync(file);
    await until(() => got.some((e) => (e.data as { version: unknown }).version === null));

    writeFileSync(file, 'three!\n');
    await until(() => (got.at(-1)?.data as { version: string | null }).version !== null);
    expect((got.at(-1)?.data as { version: string }).version).toMatch(/:7:/);
  });

  it("lists a chat's open paths across its connections, once each", async () => {
    const root = tmpProject();
    put(root, 'a/x.ts');
    put(root, 'b/y.ts');
    const w = newWatches();
    await w.set('c1', () => {}, 's1', root, ['a/x.ts', 'b/y.ts']);
    await w.set('c2', () => {}, 's1', root, ['a/x.ts', 'missing/z.ts']);
    await w.set('c2', () => {}, 's2', root, ['b/y.ts']);
    expect(w.openPaths('s1')).toEqual(['a/x.ts', 'b/y.ts']);
    expect(w.openPaths('s2')).toEqual(['b/y.ts']);
    expect(w.openPaths('s3')).toEqual([]);
    w.drop('c1');
    expect(w.openPaths('s1')).toEqual(['a/x.ts']);
  });

  it('watches a file that does not exist yet, but refuses a path outside the folder', async () => {
    const root = tmpProject();
    put(root, 'src/.keep');
    const { got, probes, send } = collect();
    const w = newWatches();
    await w.set('c1', send, 's1', root, ['src/new.ts', probeBeside('src/new.ts')]);
    await live(root, 'src/new.ts', probes);
    writeFileSync(path.join(root, 'src', 'new.ts'), 'x');
    await until(() => got.length === 1);
    await expect(w.set('c1', () => {}, 's1', root, ['../x'])).rejects.toMatchObject({
      code: 'OUTSIDE_PROJECT',
    });
    // The refused call changed nothing.
    expect(w.watchedFolders()).toHaveLength(1);
  });

  it('stops watching what a new set leaves out, and everything when the connection goes', async () => {
    const root = tmpProject();
    put(root, 'a/x.ts');
    put(root, 'b/y.ts');
    const w = newWatches();
    await w.set('c1', () => {}, 's1', root, ['a/x.ts', 'b/y.ts']);
    await w.set('c2', () => {}, 's1', root, ['a/x.ts']);
    expect(w.watchedFolders().sort()).toEqual([path.join(root, 'a'), path.join(root, 'b')]);
    await w.set('c1', () => {}, 's1', root, ['a/x.ts']);
    expect(w.watchedFolders()).toEqual([path.join(root, 'a')]);
    w.drop('c1');
    // c2 still watches a/x.ts.
    expect(w.watchedFolders()).toEqual([path.join(root, 'a')]);
    w.drop('c2');
    expect(w.watchedFolders()).toEqual([]);
  });

  it('sends only to the connections that watch the file', async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', '1');
    put(root, 'b.ts', '1');
    const { got: one, probes, send } = collect();
    const two: EventMsg[] = [];
    const w = newWatches();
    await w.set('c1', send, 's1', root, ['a.ts', probeBeside('a.ts')]);
    await w.set('c2', (e) => two.push(e), 's1', root, ['b.ts']);
    await live(root, 'a.ts', probes);
    writeFileSync(file, '22');
    await until(() => one.length === 1);
    // b.ts did not change: c2 heard nothing (the same folder's check ran for it).
    expect(two).toEqual([]);
  });
});

/** A watch the test fires by hand: `fire(dir, filename)`. */
const fakeWatch = () => {
  const open = new Map<string, { recursive: boolean; onChange: (f: string | null) => void }>();
  return {
    open,
    watch: (dir: string, recursive: boolean, onChange: (f: string | null) => void) => {
      open.set(dir, { recursive, onChange });
      const w = new EventEmitter() as EventEmitter & { close(): void };
      w.close = () => void open.delete(dir);
      return w as unknown as FSWatcher;
    },
    fire: (dir: string, file: string | null) => open.get(dir)?.onChange(file),
  };
};

describe('FileWatches: overlapping calls and limits', () => {
  // Two quick `files.watch` calls of one connection: the first one's watches must not leak.
  it('leaves nothing watched after overlapping sets and a drop', async () => {
    const root = tmpProject();
    put(root, 'a/x.ts');
    put(root, 'b/y.ts');
    const w = newWatches({
      // Slow enough that the two calls overlap.
      version: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return 'v';
      },
    });
    await Promise.all([
      w.set('c1', () => {}, 's1', root, ['a/x.ts']),
      w.set('c1', () => {}, 's1', root, ['b/y.ts']),
    ]);
    // The later call wins.
    expect(w.watchedFolders()).toEqual([path.join(root, 'b')]);
    w.drop('c1');
    expect(w.watchedFolders()).toEqual([]);
  });

  it('caps the folders one connection watches, leaving room for the others', async () => {
    const root = tmpProject();
    for (const d of ['a', 'b', 'c']) put(root, `${d}/f.ts`);
    const w = newWatches({ maxDirsPerClient: 2, maxDirs: 10 });
    await w.set('c1', () => {}, 's1', root, ['a/f.ts', 'b/f.ts', 'c/f.ts']);
    expect(w.watchedFolders()).toHaveLength(2);
    await w.set('c2', () => {}, 's1', root, ['c/f.ts']);
    expect(w.watchedFolders()).toContain(path.join(root, 'c'));
    w.drop('c2');
    expect(w.watchedFolders()).toHaveLength(2);
  });

  it("watches the Changed list's files too, without calling them open tabs", async () => {
    const root = tmpProject();
    const listed = put(root, 'b/listed.ts', '1');
    put(root, 'a/tab.ts');
    const { got, probes, send } = collect();
    const w = newWatches();
    // One outside the folder is skipped, not refused; one in both lists is a tab.
    await w.set('c1', send, 's1', root, ['a/tab.ts'], {
      listed: ['b/listed.ts', 'a/tab.ts', '../outside.ts', 'gone/x.ts', probeBeside('b/listed.ts')],
    });
    expect(w.openPaths('s1')).toEqual(['a/tab.ts']);
    expect(w.watchedFolders().sort()).toEqual([path.join(root, 'a'), path.join(root, 'b')]);
    // b/ was watched last.
    await live(root, 'b/listed.ts', probes);
    rmSync(listed);
    await until(() => got.length === 1);
    expect(got[0]?.data).toEqual({ sessionId: 's1', path: 'b/listed.ts', version: null });
    // A listed file opened in a tab later is an open tab.
    await w.set('c1', () => {}, 's1', root, ['a/tab.ts', 'b/listed.ts'], { listed: [] });
    expect(w.openPaths('s1')).toEqual(['a/tab.ts', 'b/listed.ts']);
  });

  it("keeps half a connection's folders for its tabs", async () => {
    const root = tmpProject();
    for (const d of ['a', 'b', 'c', 'd']) put(root, `${d}/f.ts`);
    const w = newWatches({ maxDirsPerClient: 4, maxDirs: 10 });
    await w.set('c1', () => {}, 's1', root, [], { listed: ['a/f.ts', 'b/f.ts', 'c/f.ts'] });
    expect(w.watchedFolders()).toHaveLength(2);
    await w.set('c1', () => {}, 's1', root, ['d/f.ts'], {
      listed: ['a/f.ts', 'b/f.ts', 'c/f.ts'],
    });
    expect(w.watchedFolders()).toContain(path.join(root, 'd'));
  });

  it("keeps half the service's folders for tabs, across connections", async () => {
    const root = tmpProject();
    for (const d of ['a', 'b', 'c', 'd', 'e']) put(root, `${d}/f.ts`);
    const w = newWatches({ maxDirsPerClient: 10, maxDirs: 4 });
    await w.set('c1', () => {}, 's1', root, [], { listed: ['a/f.ts', 'b/f.ts'] });
    await w.set('c2', () => {}, 's1', root, [], { listed: ['c/f.ts', 'd/f.ts'] });
    expect(w.watchedFolders()).toHaveLength(2);
    await w.set('c3', () => {}, 's1', root, ['d/f.ts', 'e/f.ts']);
    expect(w.watchedFolders().sort()).toEqual(['a', 'b', 'd', 'e'].map((d) => path.join(root, d)));
  });
});

describe('FileWatches: one recursive watch per chat folder (Windows, macOS)', () => {
  it('watches the chat folder once and tells only about the files that changed', async () => {
    const root = tmpProject();
    put(root, 'a/x.ts', '1');
    put(root, 'b/y.ts', '1');
    const fake = fakeWatch();
    const versions = new Map<string, string>();
    const got: EventMsg[] = [];
    const w = newWatches({
      recursive: true,
      watch: fake.watch,
      version: async (abs) => versions.get(abs) ?? 'v0',
    });
    await w.set('c1', (e) => got.push(e), 's1', root, ['a/x.ts', 'b/y.ts']);
    expect(w.watchedFolders()).toEqual([root]);
    expect(fake.open.get(root)?.recursive).toBe(true);

    // Both changed on disk, but only a/x.ts was named: only it is looked at.
    versions.set(path.join(root, 'a', 'x.ts'), 'v1');
    versions.set(path.join(root, 'b', 'y.ts'), 'v1');
    fake.fire(root, process.platform === 'win32' ? 'a\\x.ts' : 'a/x.ts');
    await until(() => got.length === 1);
    expect(got[0]?.data).toMatchObject({ path: 'a/x.ts', version: 'v1' });
    // A folder above a watched file (renamed, deleted): the file is looked at.
    fake.fire(root, 'b');
    await until(() => got.length === 2);
    expect(got[1]?.data).toMatchObject({ path: 'b/y.ts', version: 'v1' });
    // An unrelated file: nothing.
    versions.set(path.join(root, 'a', 'x.ts'), 'v2');
    fake.fire(root, 'node_modules/pkg/index.js');
    await new Promise((r) => setTimeout(r, 100));
    expect(got).toHaveLength(2);
  });

  it("sees a change through a real recursive watch, and lets a watched file's folder be renamed", async () => {
    const root = tmpProject();
    const file = put(root, 'src/deep/a.ts', 'one\n');
    const { got, probes, send } = collect();
    const w = newWatches({ recursive: true });
    await w.set('c1', send, 's1', root, ['src/deep/a.ts', probeBeside('src/deep/a.ts')]);
    await live(root, 'src/deep/a.ts', probes);
    writeFileSync(file, 'two!\n');
    await until(() => got.length >= 1);
    // No handle on the file's folders: an agent can move them (Windows refuses otherwise).
    mkdirSync(path.join(root, 'moved'));
    renameSync(path.join(root, 'src'), path.join(root, 'moved', 'src'));
    await until(() => got.some((e) => (e.data as { version: unknown }).version === null));
  });

  it("drops a chat's watches when the chat goes (ended, moved, archived)", async () => {
    const root = tmpProject();
    put(root, 'a.ts');
    const other = tmpProject();
    put(other, 'b.ts');
    const fake = fakeWatch();
    const w = newWatches({ recursive: true, watch: fake.watch });
    await w.set('c1', () => {}, 's1', root, ['a.ts']);
    await w.set('c1', () => {}, 's2', other, ['b.ts']);
    await w.set('c2', () => {}, 's1', root, ['a.ts']);
    w.dropChat('s1');
    expect(w.watchedFolders()).toEqual([other]);
  });

  it('lets go of chats that are gone (deleted, moved to another folder) when it sweeps', async () => {
    const root = tmpProject();
    put(root, 'a.ts');
    const other = tmpProject();
    put(other, 'b.ts');
    const fake = fakeWatch();
    const gone = new Set<string>();
    const w = newWatches({
      recursive: true,
      watch: fake.watch,
      keep: async (id) => !gone.has(id),
    });
    await w.set('c1', () => {}, 's1', root, ['a.ts']);
    await w.set('c1', () => {}, 's2', other, ['b.ts']);
    gone.add('s2');
    await w.sweep();
    expect(w.watchedFolders()).toEqual([root]);
  });
});
