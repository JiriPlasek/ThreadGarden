import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ThreadArchive } from '../../src/coordinator/archive.js';
import { ThreadStore, type ThreadRow } from '../../src/coordinator/store.js';
import { migrate } from '../../src/history/migrations.js';
import { ManualTimers } from '../chat/live-helpers.js';
import { settle } from './fakes.js';

const ROW: ThreadRow = {
  sessionId: 't',
  coordinatorId: 'c',
  position: 0,
  title: 'T',
  task: 'Do it',
  agent: 'claude',
  permissionMode: 'auto',
  state: 'done',
  branch: 'threads/t',
  base: 'abc',
  repo: '/repo',
  dir: '/trees/t',
  cwd: '/trees/t',
  projectId: '/repo',
  worktree: 'present',
  messagesLeft: 5,
  ownerStopped: false,
  error: null,
  nextMessage: null,
  turnBy: null,
};

const setup = () => {
  const raw = new DatabaseSync(':memory:');
  migrate(raw);
  const store = new ThreadStore(raw);
  store.add([ROW]);
  const timers = new ManualTimers();
  const removed: string[] = [];
  const errors: string[] = [];
  const told: string[][] = [];
  /** What the store said when the first file went. */
  const atStart: unknown[] = [];
  const world = {
    archived: true,
    inUse: false,
    fails: false,
    external: [] as string[] | null,
    stays: false,
  };
  const archive = new ThreadArchive({
    store,
    trees: {
      branchOf: async () => 'main',
      remove: async (row, into, begins) => {
        if (world.fails) throw new Error('git is gone');
        begins?.();
        atStart.push(store.get(row.sessionId)?.worktree);
        if (world.stays) return { worktree: 'present', branchKept: true };
        removed.push(`${row.dir} into ${into}`);
        return { worktree: 'removed', branchKept: false };
      },
    },
    isArchived: () => world.archived,
    externalFolders: async () => world.external,
    inUse: (dir, external) => world.inUse || external.includes(dir),
    changed: (ids) => told.push(ids),
    onError: (e) => errors.push((e as Error).message),
    timers,
  });
  return { store, timers, atStart, removed, errors, told, world, archive };
};

describe('the folder of an archived thread', () => {
  it('goes once its process has ended, and not before', async () => {
    const { store, removed, told, archive } = setup();
    let ended = () => {};
    archive.ends('t', new Promise((resolve) => (ended = resolve)));
    archive.archived(['t']);
    archive.archived(['c']);
    await settle();
    expect(removed).toEqual([]);
    ended();
    await archive.settled('t');
    expect(removed).toEqual(['/trees/t into main']);
    expect(store.get('t')?.worktree).toBe('removed');
    expect(told).toEqual([['c', 't']]);
  });

  it('stays when the process does not end', async () => {
    const { store, timers, removed, errors, archive } = setup();
    archive.ends('t', new Promise(() => {}));
    archive.archived(['t']);
    await settle();
    timers.advance(10_000);
    await archive.settled('t');
    expect(removed).toEqual([]);
    expect(store.get('t')?.worktree).toBe('present');
    expect(errors).toEqual(['Its process is still ending, so the folder stays.']);
  });

  it('stays when the thread came back meanwhile, or something runs in it', async () => {
    const { store, removed, world, archive } = setup();
    archive.archived(['t']);
    world.archived = false;
    await archive.settled('t');
    Object.assign(world, { archived: true, inUse: true });
    archive.archived(['t']);
    await archive.settled('t');
    expect(removed).toEqual([]);
    expect(store.get('t')?.worktree).toBe('present');
  });

  it.each([
    ['an agent runs in it outside Threadgarden', ['/trees/t']],
    ['nobody can tell what runs outside Threadgarden', null],
  ])('stays when %s', async (_, external) => {
    const { store, removed, world, archive } = setup();
    world.external = external;
    archive.archived(['t']);
    await archive.settled('t');
    expect(removed).toEqual([]);
    expect(store.get('t')?.worktree).toBe('present');
  });

  it('counts as removed from before the first file goes, until git kept it', async () => {
    const { store, atStart, world, archive } = setup();
    world.stays = true;
    archive.archived(['t']);
    await archive.settled('t');
    expect(atStart).toEqual(['removed']);
    expect(store.get('t')?.worktree).toBe('present');
  });

  it('stays when git fails, and says why', async () => {
    const { store, errors, world, archive } = setup();
    world.fails = true;
    archive.archived(['t']);
    await archive.settled('t');
    expect(store.get('t')?.worktree).toBe('present');
    expect(errors).toEqual(['git is gone']);
  });
});
