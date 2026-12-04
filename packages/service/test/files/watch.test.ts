import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { EventMsg } from '@threadgarden/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveInProject } from '../../src/files/project-path.js';
import { FileWatches } from '../../src/files/watch.js';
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

const newWatches = () => {
  watches = new FileWatches({
    resolve: (cwd, rel) => resolveInProject(cwd, rel, { allowMissing: true }),
    debounceMs: 20,
  });
  return watches;
};

describe('FileWatches', () => {
  it('tells the connection when a watched file changes, is deleted and comes back', async () => {
    const root = tmpProject();
    const file = put(root, 'src/a.ts', 'one\n');
    const got: EventMsg[] = [];
    const w = newWatches();
    await w.set('c1', (e) => got.push(e), 's1', root, ['src/a.ts']);
    expect(w.watchedFolders()).toEqual([path.dirname(file)]);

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

  it('watches a file that does not exist yet, but refuses a path outside the folder', async () => {
    const root = tmpProject();
    put(root, 'src/.keep');
    const got: EventMsg[] = [];
    const w = newWatches();
    await w.set('c1', (e) => got.push(e), 's1', root, ['src/new.ts']);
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
    const one: EventMsg[] = [];
    const two: EventMsg[] = [];
    const w = newWatches();
    await w.set('c1', (e) => one.push(e), 's1', root, ['a.ts']);
    await w.set('c2', (e) => two.push(e), 's1', root, ['b.ts']);
    writeFileSync(file, '22');
    await until(() => one.length === 1);
    // b.ts did not change: c2 heard nothing (the same folder's check ran for it).
    expect(two).toEqual([]);
  });
});
