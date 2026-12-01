import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HANDOFF_MAX_MS, HANDOFF_STALE_MS, Handoffs } from '../../src/chat/handoffs.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tg-handoffs-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const exists = async (p: string) => (await stat(p).catch(() => null)) !== null;
const age = async (p: string, ms: number) => {
  const t = (Date.now() - ms) / 1000;
  await utimes(p, t, t);
};

it("writes a target's history in a folder of its own, readable by this user only", async () => {
  const h = new Handoffs({ dir: join(dir, 'handoffs'), onError: vi.fn() });
  const file = await h.write('codex-1', 'history');
  expect(file).toBe(join(dir, 'handoffs', 'codex-1', 'history.md'));
  expect(h.dirOf('codex-1')).toBe(join(dir, 'handoffs', 'codex-1'));
  expect(await readFile(file, 'utf8')).toBe('history');
  if (process.platform !== 'win32') {
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(h.dirOf('codex-1'))).mode & 0o777).toBe(0o700);
  }
});

it("deletes the history once the target's first turn ends, and only a target's", async () => {
  const h = new Handoffs({ dir: join(dir, 'handoffs'), onError: vi.fn() });
  await h.write('t1', 'history');
  h.turnEnded('other');
  expect(await exists(h.fileOf('t1'))).toBe(true);
  h.turnEnded('t1');
  await vi.waitFor(async () => expect(await exists(h.dirOf('t1'))).toBe(false));
});

it('sweeps handoffs of unknown targets after an hour and every one after a week', async () => {
  const onError = vi.fn();
  const known = new Set(['waiting', 'ancient']);
  const h = new Handoffs({
    dir: join(dir, 'handoffs'),
    onError,
    exists: (id) => known.has(id),
  });
  await h.write('stale', 'x');
  await h.write('fresh', 'x');
  await h.write('waiting', 'x');
  await h.write('ancient', 'x');
  await age(h.dirOf('stale'), HANDOFF_STALE_MS + 60_000);
  // A target that exists but whose turns keep failing keeps its history for the retry…
  await age(h.dirOf('waiting'), 3 * HANDOFF_STALE_MS);
  // …for a week.
  await age(h.dirOf('ancient'), HANDOFF_MAX_MS + 60_000);
  const legacy = join(dir, 'handoffs', 'codex-old.md');
  await writeFile(legacy, 'x');
  await h.sweep();
  expect(await exists(h.dirOf('stale'))).toBe(false);
  expect(await exists(h.dirOf('ancient'))).toBe(false);
  expect(await exists(legacy)).toBe(false);
  expect(await exists(h.fileOf('fresh'))).toBe(true);
  expect(await exists(h.fileOf('waiting'))).toBe(true);
  expect(onError).not.toHaveBeenCalled();
});

it('after a restart, a target found by the sweep loses its file on its first good turn', async () => {
  const before = new Handoffs({ dir: join(dir, 'handoffs'), onError: vi.fn() });
  await before.write('t1', 'history');
  const after = new Handoffs({ dir: join(dir, 'handoffs'), onError: vi.fn(), exists: () => true });
  after.turnEnded('t1');
  expect(await exists(after.fileOf('t1'))).toBe(true);
  await after.sweep();
  after.turnEnded('t1');
  await vi.waitFor(async () => expect(await exists(after.dirOf('t1'))).toBe(false));
});

it('sweeps at start and then on a schedule, quietly when there is nothing yet', async () => {
  const handles: (() => void)[] = [];
  const timers = {
    setInterval: (fn: () => void) => (handles.push(fn), handles.length),
    clearInterval: vi.fn(),
  };
  const onError = vi.fn();
  const h = new Handoffs({ dir: join(dir, 'missing'), onError, timers });
  h.start();
  expect(handles).toHaveLength(1);
  await mkdir(join(dir, 'missing', 'old'), { recursive: true });
  await age(join(dir, 'missing', 'old'), HANDOFF_STALE_MS + 60_000);
  handles[0]!();
  await vi.waitFor(async () => expect(await exists(join(dir, 'missing', 'old'))).toBe(false));
  h.dispose();
  expect(timers.clearInterval).toHaveBeenCalledWith(1);
  expect(onError).not.toHaveBeenCalled();
});
