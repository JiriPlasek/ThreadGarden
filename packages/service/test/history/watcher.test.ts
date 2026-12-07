import fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchProjects } from '../../src/history/watcher.js';
import { untilWatchLive, writer } from '../watch-live.js';

let dir: string;
const watchers: { close(): void }[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'threadgarden-watch-'));
});
afterEach(async () => {
  for (const w of watchers.splice(0)) w.close();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** The probe: a transcript at the top of the watched folder (no project folder comes or goes). */
const PROBE_ID = 'tg-watch-probe';

/**
 * Watches `projects` as `watchProjects` does, closed after the test. The
 * probe's id goes to `probes`, every other batch of ids to `seen`.
 */
const watch = (projects: string, o: Parameters<typeof watchProjects>[2] = {}) => {
  const seen: string[][] = [];
  let probes = 0;
  const w = watchProjects(
    projects,
    (ids) => {
      if (ids.includes(PROBE_ID)) probes++;
      const rest = ids.filter((id) => id !== PROBE_ID);
      if (rest.length > 0) seen.push(rest);
    },
    o,
  );
  watchers.push(w);
  /** Waits until the watch is live: it hears of the probe. */
  const live = () => untilWatchLive(writer(join(projects, `${PROBE_ID}.jsonl`)), () => probes > 0);
  return { w, seen, live };
};

const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('watchProjects', () => {
  it('watcher reports session ids for changed jsonl files and ignores others', async () => {
    await mkdir(join(dir, 'proj-a'));
    const { w, seen, live } = watch(dir, { debounceMs: 100 });
    await live();
    await writeFile(join(dir, 'proj-a', 'abc-123.jsonl'), 'x');
    await writeFile(join(dir, 'proj-a', 'notes.txt'), 'x');
    await writeFile(join(dir, 'proj-a', 'def-456.jsonl'), 'x');
    await until(() => seen.flat().includes('abc-123') && seen.flat().includes('def-456'));
    await sleep(300);
    w.close();
    expect(new Set(seen.flat())).toEqual(new Set(['abc-123', 'def-456']));
  });

  it('watcher never opens files', async () => {
    await mkdir(join(dir, 'p'));
    const { w, seen, live } = watch(dir, { debounceMs: 50 });
    await live();
    // Spy only after the test's own write, so only the watcher's reaction is observed.
    await writeFile(join(dir, 'p', 's1.jsonl'), 'x');
    const spies = [
      vi.spyOn(fs, 'openSync'),
      vi.spyOn(fs, 'readFileSync'),
      vi.spyOn(fs, 'createReadStream'),
      vi.spyOn(fs.promises, 'open'),
      vi.spyOn(fs.promises, 'readFile'),
    ];
    await until(() => seen.flat().includes('s1'));
    await sleep(100);
    w.close();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('coalesces a burst of writes into one callback', async () => {
    await mkdir(join(dir, 'p'));
    const { w, seen, live } = watch(dir, { debounceMs: 200 });
    await live();
    for (let i = 0; i < 5; i++) await writeFile(join(dir, 'p', 'same.jsonl'), String(i));
    await until(() => seen.length > 0);
    await sleep(500);
    w.close();
    expect(seen.length).toBeLessThanOrEqual(2);
    expect(seen.flat().every((x) => x === 'same')).toBe(true);
  });

  it('signals a project folder that comes or goes, which names no session', async () => {
    await mkdir(join(dir, 'proj-a'));
    await writeFile(join(dir, 'proj-a', 's1.jsonl'), 'x');
    const away = await mkdtemp(join(tmpdir(), 'threadgarden-trash-'));
    let folders = 0;
    const { w, live } = watch(dir, { debounceMs: 50, onFolder: () => folders++ });
    await live();
    // Moving the folder out (a file manager's trash) reports only the folder's name.
    fs.renameSync(join(dir, 'proj-a'), join(away, 'proj-a'));
    await until(() => folders > 0);
    w.close();
    await rm(away, { recursive: true, force: true });
  });

  it('survives a missing directory and starts watching once it appears', async () => {
    const target = join(dir, 'later', 'projects');
    const { w, seen, live } = watch(target, { debounceMs: 50, retryMs: 50 });
    await sleep(150);
    await mkdir(join(target, 'p'), { recursive: true });
    // Its retry starts the watch.
    await live();
    await writeFile(join(target, 'p', 'late.jsonl'), 'x');
    await until(() => seen.flat().includes('late'));
    w.close();
  });

  it('close stops callbacks', async () => {
    await mkdir(join(dir, 'p'));
    const { w, seen, live } = watch(dir, { debounceMs: 50 });
    // Live first, so the test shows close stopping it.
    await live();
    w.close();
    await writeFile(join(dir, 'p', 'z.jsonl'), 'x');
    await sleep(300);
    expect(seen).toEqual([]);
  });
});
