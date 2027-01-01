import { CHAT_THREADS_ERRORS } from '@threadgarden/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { taskMessage } from '../../src/coordinator/report.js';
import { ThreadStore } from '../../src/coordinator/store.js';
import type { Worktrees } from '../../src/coordinator/worktrees.js';
import { ServiceError } from '../../src/errors.js';
import { tempDb } from '../temp.js';
import { FakeChats, failUpdatesOf, FakeTrees, NONE, planOf, settle, SOME } from './fakes.js';

let store: ThreadStore;
let chats: FakeChats;
let trees: FakeTrees;
let atOnce: number;
let changed: string[][];
let errors: { message: string; ctx: string }[];
let c: Coordinator;

const coordinator = (tell = (ids: string[]): unknown => changed.push(ids)) =>
  new Coordinator({
    store,
    trees: trees as unknown as Worktrees,
    chats,
    atOnce: () => atOnce,
    isArchived: (id) => chats.archived.has(id),
    projectOf: (cwd) => `project of ${cwd}`,
    changed: (ids) => void tell(ids),
    onError: (e, ctx) => errors.push({ message: (e as Error).message, ctx }),
  });

beforeEach(() => {
  store = new ThreadStore(tempDb('tg-coordinator-').raw);
  chats = new FakeChats();
  trees = new FakeTrees();
  atOnce = 3;
  changed = [];
  errors = [];
  c = coordinator();
});

const states = (lead = 'lead') => c.list(lead).map((t) => t.state);
const id = (n: number) => c.list('lead')[n]!.sessionId;
/** The chat goes idle, then its turn is over, as the service tells it. */
const endTurn = (sessionId: string, ok = true) => {
  chats.statuses.set(sessionId, 'idle');
  c.statusChanged(sessionId, 'idle');
  return c.turnEnded(sessionId, ok);
};

const failUpdates = (times: number, match: Parameters<typeof failUpdatesOf>[2]) =>
  failUpdatesOf(store, times, match);

describe('starting a plan', () => {
  it('runs three and queues the rest in plan order', async () => {
    await c.start('lead', planOf(5));
    expect(states()).toEqual(['working', 'working', 'working', 'queued', 'queued']);
    await endTurn(id(1));
    expect(states()).toEqual(['working', 'ready', 'working', 'working', 'queued']);
    expect(chats.created.map((p) => p.sessionId)).toEqual([id(0), id(1), id(2), id(3)]);
  });

  it('starts each chat in its own folder with its task', async () => {
    const plan = planOf(2);
    plan.threads[1]!.agent = 'codex';
    const threads = await c.start('lead', plan);
    expect(chats.created[1]).toEqual({
      sessionId: 'codex-1',
      cwd: '/trees/Second/app',
      text: taskMessage(plan.threads[1]!, 'threads/Second'),
      permissionMode: 'acceptEdits',
    });
    expect(threads).toEqual(c.list('lead'));
    expect(threads[1]).toEqual({
      sessionId: 'codex-1',
      coordinatorId: 'lead',
      title: 'Second',
      agent: 'codex',
      state: 'working',
      branch: 'threads/Second',
      base: 'abc123',
      position: 1,
      worktree: 'present',
    });
    expect(store.get('codex-1')).toMatchObject({
      repo: '/repo',
      projectId: 'project of /repo/app',
      archiveBranch: null,
      messagesLeft: 5,
      turnBy: 'coordinator',
    });
    expect(c.coordinatorOf('codex-1')).toBe('lead');
    expect(c.coordinatorOf('lead')).toBeUndefined();
    expect(c.isCoordinator('lead')).toBe(true);
    expect(c.isCoordinator('codex-1')).toBe(false);
  });

  it('starts the others when one worktree fails', async () => {
    trees.failFor('Second');
    await c.start('lead', planOf(3));
    expect(states()).toEqual(['working', 'failed', 'working']);
    expect(store.get(id(1))).toMatchObject({
      error: 'No room for Second.',
      worktree: 'removed',
      branch: '',
      dir: '',
      cwd: '',
    });
    expect(chats.created).toHaveLength(2);
  });

  it('gives the place of a chat that cannot be made to the next', async () => {
    atOnce = 1;
    const gate = chats.creating.close('claude-0');
    await c.start('lead', planOf(2));
    expect(states()).toEqual(['working', 'queued']);
    gate.reject(new Error('Not signed in.'));
    await settle();
    expect(states()).toEqual(['failed', 'working']);
    expect(c.list('lead')[0]).toMatchObject({ error: 'Not signed in.', worktree: 'present' });
    expect(store.get(id(0))!.turnBy).toBeNull();
  });

  it('stores nothing when the folder has no commit to start from', async () => {
    trees.originError = new ServiceError(CHAT_THREADS_ERRORS.noGit, 'No commit.');
    await expect(c.start('lead', planOf(2))).rejects.toMatchObject({
      code: CHAT_THREADS_ERRORS.noGit,
    });
    expect(store.all()).toEqual([]);
    expect(trees.made).toEqual([]);
    trees.originError = null;
    await c.start('lead', planOf(1));
    expect(states()).toEqual(['working']);
  });

  it('refuses a coordinator whose folder is not known', async () => {
    await expect(c.start('nobody', planOf(1))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(store.all()).toEqual([]);
  });

  it('queues a second plan behind the first, also when both start at once', async () => {
    const gate = trees.making.close('First');
    const first = c.start('lead', planOf(2));
    const second = c.start('lead', { ...planOf(3), threads: planOf(3).threads.slice(2) });
    await settle();
    gate.resolve();
    expect((await first).map((t) => t.position)).toEqual([0, 1]);
    expect((await second).map((t) => [t.title, t.position])).toEqual([['Third', 2]]);
    await c.start('lead', planOf(2));
    expect(c.list('lead').map((t) => t.position)).toEqual([0, 1, 2, 3, 4]);
    expect(states()).toEqual(['working', 'working', 'working', 'queued', 'queued']);
  });

  it('counts places per coordinator', async () => {
    chats.folders.set('other', '/repo');
    await c.start('lead', planOf(3));
    await c.start('other', planOf(4));
    expect(states('other')).toEqual(['working', 'working', 'working', 'queued']);
  });

  it('tells of every stored change with the coordinator and the threads', async () => {
    atOnce = 1;
    await c.start('lead', planOf(2));
    const [a, b] = [id(0), id(1)];
    expect(changed).toEqual([
      ['lead', a, b],
      ['lead', a],
    ]);
    changed = [];
    await endTurn(a);
    expect(changed).toEqual([
      ['lead', a],
      ['lead', b],
    ]);
  });
});

describe('a store that cannot be written', () => {
  it('leaves a thread queued when its place cannot be stored, and tries at the next fill', async () => {
    failUpdates(5, (_, p) => p.state === 'working');
    await c.start('lead', planOf(2));
    await settle();
    expect(states()).toEqual(['queued', 'queued']);
    expect(chats.created).toEqual([]);
    expect(errors.map((e) => e.message)).toEqual(['Disk full.']);
    store.update = ThreadStore.prototype.update.bind(store);
    await c.start('lead', planOf(1));
    expect(states()).toEqual(['working', 'working', 'working']);
    expect(chats.created).toHaveLength(3);
  });

  it('does not take a thread whose place could not be stored for one being made', async () => {
    failUpdates(1, (_, p) => p.state === 'working');
    await c.start('lead', planOf(1));
    await c.stop(id(0), 'owner');
    c.statusChanged(id(0), 'working');
    await c.stop(id(0), 'owner');
    expect(chats.interrupted).toEqual([id(0)]);
  });

  it('reports it when a chat that cannot be made cannot be stored as failed', async () => {
    failUpdates(1, (_, p) => p.state === 'failed');
    chats.creating.close('claude-0').reject(new Error('Offline.'));
    await c.start('lead', planOf(1));
    await settle();
    expect(errors.map((e) => e.message)).toEqual(['Offline.', 'Disk full.']);
    expect(states()).toEqual(['working']);
    await c.stop(id(0), 'owner');
    expect(states()).toEqual(['stopped']);
    expect(chats.interrupted).toEqual([id(0)]);
  });

  it('begins the chat of a stored place even when telling of it fails', async () => {
    c = coordinator(() => {
      throw new Error('No window.');
    });
    await c.start('lead', planOf(1));
    expect(states()).toEqual(['working']);
    expect(chats.created).toHaveLength(1);
    expect(errors.map((e) => e.message)).toEqual(['No window.', 'No window.']);
  });

  it('lets a turn end again when its end cannot be stored', async () => {
    failUpdates(2, (_, p) => p.state === 'ready');
    await c.start('lead', planOf(2));
    await endTurn(id(0));
    await endTurn(id(1));
    expect(states()).toEqual(['working', 'working']);
    expect(errors.map((e) => e.message)).toEqual(['Disk full.', 'Disk full.']);
    await endTurn(id(0));
    await c.stop(id(1), 'owner');
    expect(states()).toEqual(['ready', 'stopped']);
  });

  it('still fills free places when the end of a turn cannot be stored', async () => {
    atOnce = 1;
    await c.start('lead', planOf(2));
    failUpdates(1, (_, p) => p.state === 'ready');
    atOnce = 2;
    await endTurn(id(0));
    expect(states()).toEqual(['working', 'working']);
  });
});

describe('places', () => {
  it('a thread waiting for the owner keeps its place', async () => {
    await c.start('lead', planOf(4));
    c.statusChanged(id(0), 'needsYou');
    expect(states()).toEqual(['needsYou', 'working', 'working', 'queued']);
    c.statusChanged(id(0), 'working');
    expect(states()).toEqual(['working', 'working', 'working', 'queued']);
    expect(store.get(id(0))!.turnBy).toBe('coordinator');
  });

  it('never exceeds the limit when turns end together', async () => {
    atOnce = 2;
    await c.start('lead', planOf(5));
    await Promise.all([endTurn(id(0)), endTurn(id(1))]);
    expect(states()).toEqual(['ready', 'ready', 'working', 'working', 'queued']);
    expect(chats.created).toHaveLength(4);
  });

  it('lowering the limit stops nobody', async () => {
    await c.start('lead', planOf(4));
    atOnce = 1;
    await endTurn(id(0));
    expect(states()).toEqual(['ready', 'working', 'working', 'queued']);
    await endTurn(id(1));
    expect(states()).toEqual(['ready', 'ready', 'working', 'queued']);
    await endTurn(id(2));
    expect(states()).toEqual(['ready', 'ready', 'ready', 'working']);
    expect(chats.interrupted).toEqual([]);
  });

  it('lets the owner continue a finished thread past the limit, and counts it', async () => {
    atOnce = 1;
    await c.start('lead', planOf(3));
    await endTurn(id(0));
    c.statusChanged(id(0), 'working');
    expect(states()).toEqual(['working', 'working', 'queued']);
    expect(store.get(id(0))!.turnBy).toBe('owner');
    await endTurn(id(1));
    expect(states()).toEqual(['working', 'ready', 'queued']);
    await endTurn(id(0));
    expect(states()).toEqual(['ready', 'ready', 'working']);
  });

  it('starts no queued thread because of a status', async () => {
    atOnce = 1;
    await c.start('lead', planOf(2));
    c.statusChanged(id(1), 'working');
    expect(states()).toEqual(['working', 'queued']);
    c.statusChanged('stranger', 'working');
    await c.turnEnded('stranger', true);
    expect(store.all()).toHaveLength(2);
  });

  it('starts nothing queued for a held coordinator until the hold is lifted', async () => {
    atOnce = 1;
    await c.start('lead', planOf(2));
    store.setHeld('lead', true);
    await c.start('lead', planOf(1));
    await endTurn(id(0));
    expect(states()).toEqual(['ready', 'queued', 'queued']);
    store.setHeld('lead', false);
    c.statusChanged(id(0), 'working');
    await endTurn(id(0));
    expect(states()).toEqual(['ready', 'working', 'queued']);
  });
});

describe('the end of a turn', () => {
  it('is done without changes, ready with some, failed when the turn failed', async () => {
    trees.changed.set('First', NONE);
    trees.changed.set('Second', { ...NONE, uncommitted: true });
    await c.start('lead', planOf(3));
    await endTurn(id(0));
    await endTurn(id(1));
    await endTurn(id(2), false);
    expect(states()).toEqual(['done', 'ready', 'failed']);
    expect(c.list('lead').map((t) => t.changes)).toEqual([
      NONE,
      { ...NONE, uncommitted: true },
      SOME,
    ]);
    expect(store.all().map((r) => r.turnBy)).toEqual([null, null, null]);
  });

  it('is not told by a status alone', async () => {
    await c.start('lead', planOf(1));
    c.statusChanged(id(0), 'idle');
    c.statusChanged(id(0), 'paused');
    expect(states()).toEqual(['working']);
  });

  it('is ready and frees the place when the changes cannot be measured', async () => {
    atOnce = 1;
    await c.start('lead', planOf(2));
    trees.measuring.close('First').reject(new Error('git is gone.'));
    await endTurn(id(0));
    expect(states()).toEqual(['ready', 'working']);
    expect(c.list('lead')[0]!.changes).toBeUndefined();
    expect(errors).toMatchObject([{ message: 'git is gone.' }]);
  });

  it('may come before the chat is said to be made', async () => {
    const gate = chats.creating.close('claude-0');
    await c.start('lead', planOf(1));
    await c.turnEnded(id(0), true);
    expect(states()).toEqual(['ready']);
    gate.resolve();
    await settle();
    expect(states()).toEqual(['ready']);
    expect(chats.interrupted).toEqual([]);
  });

  it('leaves a turn alone that the owner began while the changes were measured', async () => {
    const gate = trees.measuring.close('First');
    await c.start('lead', planOf(1));
    const ended = endTurn(id(0));
    c.statusChanged(id(0), 'working');
    gate.resolve();
    await ended;
    expect(states()).toEqual(['working']);
    expect(store.get(id(0))!.turnBy).toBe('owner');
    await endTurn(id(0));
    expect(states()).toEqual(['ready']);
  });

  it('forgets the error of a failed thread the owner continues', async () => {
    chats.creating.close('claude-0').reject(new Error('Offline.'));
    await c.start('lead', planOf(1));
    await settle();
    expect(c.list('lead')[0]!.error).toBe('Offline.');
    c.statusChanged(id(0), 'working');
    expect(states()).toEqual(['working']);
    expect(c.list('lead')[0]).not.toHaveProperty('error');
  });
});

describe('stopping', () => {
  it('stop all lets no queued thread slip in', async () => {
    await c.start('lead', planOf(5));
    await c.stopAll('lead');
    expect(chats.created).toHaveLength(3);
    expect(states()).toEqual(Array(5).fill('stopped'));
    expect(chats.interrupted).toEqual([id(0), id(1), id(2)]);
    expect(store.all().every((r) => r.ownerStopped && r.turnBy === null)).toBe(true);
  });

  it('stop all leaves finished threads and other coordinators alone', async () => {
    chats.folders.set('other', '/repo');
    await c.start('lead', planOf(2));
    await c.start('other', planOf(1));
    await endTurn(id(0));
    await c.stopAll('lead');
    expect(states()).toEqual(['ready', 'stopped']);
    expect(store.get(id(0))!.ownerStopped).toBe(false);
    expect(states('other')).toEqual(['working']);
  });

  it('gives the place of a stopped thread to the next', async () => {
    atOnce = 1;
    await c.start('lead', planOf(3));
    await c.stop(id(1), 'owner');
    await c.stop(id(0), 'coordinator');
    expect(states()).toEqual(['stopped', 'stopped', 'working']);
    // The queued one never had a chat.
    expect(chats.interrupted).toEqual([id(0)]);
    expect(store.all().map((r) => r.ownerStopped)).toEqual([false, true, false]);
  });

  it('does nothing to a finished or unknown thread', async () => {
    await c.start('lead', planOf(1));
    await endTurn(id(0));
    changed = [];
    await c.stop(id(0), 'owner');
    await c.stop('stranger', 'owner');
    expect(states()).toEqual(['ready']);
    expect(chats.interrupted).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('interrupts a chat that was still being made as soon as it exists', async () => {
    const gates = ['claude-0', 'claude-1'].map((s) => chats.creating.close(s));
    await c.start('lead', planOf(2));
    await c.stop(id(0), 'coordinator');
    await c.stopAll('lead');
    expect(states()).toEqual(['stopped', 'stopped']);
    expect(chats.interrupted).toEqual([]);
    await c.turnEnded(id(1), true);
    // A chat may be idle before its first turn: that ends nothing.
    c.statusChanged(id(0), 'idle');
    c.statusChanged(id(0), 'working');
    expect(states()).toEqual(['stopped', 'stopped']);
    for (const gate of gates) gate.resolve();
    await settle();
    expect(chats.interrupted).toEqual([id(0), id(1)]);
    expect(states()).toEqual(['stopped', 'stopped']);
  });

  it('interrupts a chat stopped the moment its place is told', async () => {
    c = coordinator((ids) => {
      if (ids.length === 2 && states()[0] === 'working') void c.stop(ids[1]!, 'owner');
    });
    await c.start('lead', planOf(1));
    await settle();
    expect(states()).toEqual(['stopped']);
    expect(chats.interrupted).toEqual([id(0)]);
    expect(chats.status(id(0))).toBe('idle');
  });

  it('stays stopped when the chat it stopped cannot be made', async () => {
    const gate = chats.creating.close('claude-0');
    await c.start('lead', planOf(1));
    await c.stop(id(0), 'owner');
    gate.reject(new Error('Offline.'));
    await settle();
    expect(states()).toEqual(['stopped']);
    expect(chats.interrupted).toEqual([]);
    expect(errors).toMatchObject([{ message: 'Offline.' }]);
  });

  it('stays stopped through what the stopped turn still tells, until someone writes', async () => {
    const gate = chats.interrupting.close('claude-0');
    await c.start('lead', planOf(1));
    const stopped = c.stop(id(0), 'owner');
    c.statusChanged(id(0), 'needsYou');
    c.statusChanged(id(0), 'working');
    await c.turnEnded(id(0), false);
    expect(states()).toEqual(['stopped']);
    gate.resolve();
    await stopped;
    expect(states()).toEqual(['stopped']);
    c.statusChanged(id(0), 'working');
    expect(states()).toEqual(['working']);
    expect(store.get(id(0))!.turnBy).toBe('owner');
  });

  it('stays stopped when stopped while its changes were measured', async () => {
    const gate = trees.measuring.close('First');
    await c.start('lead', planOf(1));
    const ended = endTurn(id(0));
    await c.stop(id(0), 'owner');
    gate.resolve();
    await ended;
    expect(states()).toEqual(['stopped']);
    // The turn was over already, so the next one is the owner's.
    c.statusChanged(id(0), 'working');
    expect(states()).toEqual(['working']);
  });

  it('starts nothing of a plan whose worktrees were still being made', async () => {
    const gate = trees.making.close('Second');
    const first = c.start('lead', planOf(3));
    const second = c.start('lead', planOf(1));
    await settle();
    await c.stopAll('lead');
    gate.resolve();
    expect((await first).map((t) => t.state)).toEqual(['stopped', 'stopped', 'stopped']);
    expect((await second).map((t) => t.state)).toEqual(['stopped']);
    expect(chats.created).toEqual([]);
    // No worktree is made after the stop; those made stay.
    expect(trees.made).toEqual(['First', 'Second']);
    expect(c.list('lead').map((t) => t.worktree)).toEqual([
      'present',
      'present',
      'removed',
      'removed',
    ]);
    expect(store.all().every((r) => r.ownerStopped)).toBe(true);
    await c.start('lead', planOf(1));
    expect(states().at(-1)).toBe('working');
  });

  it('reports an interrupt that fails, stops the others, and can try again', async () => {
    chats.interrupting.close('claude-0').reject(new Error('No answer.'));
    await c.start('lead', planOf(2));
    await expect(c.stopAll('lead')).rejects.toMatchObject({ code: 'STOP_FAILED' });
    expect(states()).toEqual(['stopped', 'stopped']);
    expect(chats.interrupted).toEqual([id(0), id(1)]);
    expect(errors).toMatchObject([{ message: 'No answer.' }]);
    chats.interrupting.open(id(0));
    await c.stop(id(0), 'owner');
    expect(chats.interrupted).toEqual([id(0), id(1), id(0)]);
  });

  it('keeps a place occupied until a failed interrupt is resolved', async () => {
    atOnce = 1;
    await c.start('lead', planOf(2));
    const gate = chats.interrupting.close(id(0));
    const stop = c.stop(id(0), 'owner');
    gate.reject(new Error('Still running'));
    await expect(stop).rejects.toMatchObject({ code: 'STOP_FAILED' });
    expect(states()).toEqual(['stopped', 'queued']);
    expect(c.list('lead')[0]!.error).toMatch(/still be running/);
    chats.interrupting.open(id(0));
    await c.stop(id(0), 'owner');
    expect(states()).toEqual(['stopped', 'working']);
    expect(c.list('lead')[0]!.error).toBeUndefined();
  });

  it('tells the coordinator when its attempt to stop a thread failed', async () => {
    await c.start('lead', planOf(1));
    chats.interrupting.close(id(0)).reject(new Error('Still running'));
    await expect(c.stop(id(0), 'coordinator')).rejects.toMatchObject({ code: 'STOP_FAILED' });
  });
});

describe('stopping when the stop cannot be stored', () => {
  it('interrupts and marks the others, then rejects with the first error', async () => {
    await c.start('lead', planOf(5));
    const [first, third] = [id(0), id(2)];
    failUpdates(2, (s, p) => p.state === 'stopped' && (s === first || s === third));
    const gate = chats.interrupting.close(id(1));
    let settled = false;
    const stopped = c.stopAll('lead').finally(() => (settled = true));
    stopped.catch(() => {});
    await settle();
    expect(chats.interrupted).toEqual([id(0), id(1), id(2)]);
    expect(states()).toEqual(['working', 'stopped', 'working', 'stopped', 'stopped']);
    // It waits for every interrupt before it tells.
    expect(settled).toBe(false);
    gate.resolve();
    await expect(stopped).rejects.toThrow('Disk full.');
    expect(errors.map((e) => e.message)).toEqual(['Disk full.', 'Disk full.']);
    expect(chats.created).toHaveLength(3);
  });

  it('starts no queued thread whose stop was not stored, also when the others end', async () => {
    atOnce = 2;
    await c.start('lead', planOf(3));
    failUpdates(2, (s, p) => p.state === 'stopped' && s !== id(1));
    await expect(c.stopAll('lead')).rejects.toThrow('Disk full.');
    expect(states()).toEqual(['working', 'stopped', 'queued']);
    await endTurn(id(0), false);
    await endTurn(id(1), false);
    // The first thread's end stores its stop after all.
    expect(states()).toEqual(['stopped', 'stopped', 'queued']);
    expect(store.get(id(0))!.ownerStopped).toBe(true);
    expect(chats.created).toHaveLength(2);
    // Threads approved later are not kept waiting by it.
    await c.start('lead', planOf(1));
    expect(states()).toEqual(['stopped', 'stopped', 'queued', 'working']);
    await c.stop(id(2), 'owner');
    expect(states()[2]).toBe('stopped');
  });

  it('fills no place when a single stop is not stored, but does when its turn ends', async () => {
    atOnce = 1;
    await c.start('lead', planOf(2));
    failUpdates(1, (_, p) => p.state === 'stopped');
    // Room for one more: the failed stop itself must not use it.
    atOnce = 2;
    await expect(c.stop(id(0), 'coordinator')).rejects.toThrow('Disk full.');
    expect(chats.interrupted).toEqual([id(0)]);
    expect(states()).toEqual(['working', 'queued']);
    await endTurn(id(0), false);
    expect(states()).toEqual(['stopped', 'working']);
    expect(store.get(id(0))!.ownerStopped).toBe(false);
  });

  it('takes what follows such a stop for a turn of the owner', async () => {
    await c.start('lead', planOf(1));
    failUpdates(1, (_, p) => p.state === 'stopped');
    await expect(c.stop(id(0), 'owner')).rejects.toThrow('Disk full.');
    c.statusChanged(id(0), 'working');
    expect(store.get(id(0))!.turnBy).toBe('owner');
    await endTurn(id(0));
    expect(states()).toEqual(['ready']);
  });

  it('interrupts a chat still being made, and stores the stop when it cannot be made', async () => {
    const gates = ['claude-0', 'claude-1'].map((s) => chats.creating.close(s));
    await c.start('lead', planOf(2));
    failUpdates(2, (_, p) => p.state === 'stopped');
    await expect(c.stopAll('lead')).rejects.toThrow('Disk full.');
    gates[0]!.resolve();
    gates[1]!.reject(new Error('Offline.'));
    await settle();
    expect(chats.interrupted).toEqual([id(0)]);
    expect(states()).toEqual(['working', 'stopped']);
  });
});

describe('a stop of the coordinator after one of the owner that was not stored', () => {
  it.each([1, 2])('stays a stop of the owner (%i failed writes)', async (failing) => {
    await c.start('lead', planOf(1));
    failUpdates(failing, (_, p) => p.state === 'stopped');
    await expect(c.stop(id(0), 'owner')).rejects.toThrow('Disk full.');
    await c.stop(id(0), 'coordinator').catch(() => {});
    await endTurn(id(0), false);
    expect(states()).toEqual(['stopped']);
    expect(store.get(id(0))!.ownerStopped).toBe(true);
  });
});

describe('a status that cannot be stored', () => {
  it('is reported, and the next status still tells whose turn it is', async () => {
    await c.start('lead', planOf(3));
    // One at rest, one whose stop was not stored, one whose changes are being measured.
    await endTurn(id(0));
    failUpdates(1, (_, p) => p.state === 'stopped');
    await expect(c.stop(id(1), 'owner')).rejects.toThrow('Disk full.');
    const gate = trees.measuring.close('Third');
    const ended = endTurn(id(2));
    failUpdates(3, (_, p) => p.state === 'working');
    errors = [];
    for (const n of [0, 1, 2]) c.statusChanged(id(n), 'working');
    expect(errors.map((e) => e.message)).toEqual(Array(3).fill('Disk full.'));
    for (const n of [0, 1, 2]) c.statusChanged(id(n), 'needsYou');
    gate.resolve();
    await ended;
    expect(states()).toEqual(['needsYou', 'needsYou', 'needsYou']);
    expect(store.all().map((r) => r.turnBy)).toEqual(['owner', 'owner', 'owner']);
  });
});

describe('recovering after a restart', () => {
  it("recovers a coordinator's other threads when one cannot be stored", async () => {
    await c.start('lead', planOf(3));
    failUpdates(1, (s) => s === 'claude-0');
    changed = [];
    c.recover();
    expect(states()).toEqual(['working', 'interrupted', 'interrupted']);
    expect(errors.map((e) => e.message)).toEqual(['Disk full.']);
    expect(changed).toEqual([['lead', id(1), id(2)]]);
  });

  it('marks what ran as interrupted, reports it and holds the queue', async () => {
    const plan = planOf(5);
    plan.threads[4]!.effort = 'high';
    await c.start('lead', plan);
    c.statusChanged(id(1), 'needsYou');
    await endTurn(id(2));
    chats.created.length = 0;
    changed = [];
    c = coordinator();
    c.recover();
    expect(states()).toEqual(['interrupted', 'interrupted', 'ready', 'interrupted', 'queued']);
    expect(store.held('lead')).toBe(true);
    const reports = store.reports('lead');
    expect(reports.map((r) => [r.sessionId, r.wake])).toEqual([
      [id(0), true],
      [id(1), true],
      [id(3), true],
    ]);
    expect(reports[0]!.text).toContain('Outcome: interrupted');
    expect(reports[0]!.text).toContain('Changes: not known');
    expect(reports[0]!.text).toContain(`Reply of ${id(0)}`);
    expect(changed).toEqual([['lead', id(0), id(1), id(3)]]);
    await settle();
    expect(chats.created).toEqual([]);

    // The owner goes on in one: its end starts nothing while the hold is there.
    c.statusChanged(id(0), 'working');
    await endTurn(id(0));
    expect(states()[4]).toBe('queued');
    store.setHeld('lead', false);
    c.statusChanged(id(0), 'working');
    await endTurn(id(0));
    expect(states()[4]).toBe('working');
    expect(chats.created).toMatchObject([{ sessionId: id(4), effort: 'high' }]);
  });

  it('recovers and holds a coordinator whose hold cannot be stored', async () => {
    await c.start('lead', planOf(4));
    store.setHeld = () => {
      throw new Error('Disk full.');
    };
    c = coordinator();
    c.recover();
    expect(states()).toEqual(['interrupted', 'interrupted', 'interrupted', 'queued']);
    expect(store.reports('lead')).toHaveLength(3);
    expect(errors.map((e) => e.message)).toEqual(['Disk full.']);
    c.statusChanged('lead', 'idle');
    await settle();
    expect(chats.sent).toEqual([]);
    c.statusChanged(id(0), 'working');
    await endTurn(id(0));
    expect(states()[3]).toBe('queued');
  });

  it('holds a coordinator that only has queued threads', async () => {
    store.setHeld('lead', true);
    await c.start('lead', planOf(1));
    store.setHeld('lead', false);
    c.recover();
    expect(states()).toEqual(['queued']);
    expect(store.held('lead')).toBe(true);
    expect(store.reports('lead')).toEqual([]);
  });

  it('changes nothing when nothing ran', async () => {
    await c.start('lead', planOf(1));
    await endTurn(id(0));
    const before = store.all();
    changed = [];
    c.recover();
    expect(store.all()).toEqual(before);
    expect(store.held('lead')).toBe(false);
    expect(store.reports('lead')).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('stores no report for a coordinator chat that is gone', async () => {
    await c.start('lead', planOf(1));
    chats.folders.delete('lead');
    chats.statuses.delete('lead');
    c.recover();
    expect(states()).toEqual(['interrupted']);
    expect(store.reports('lead')).toEqual([]);
  });

  it('stores the state and its report together, and leaves earlier reports waiting', async () => {
    await c.start('lead', planOf(1));
    store.addReport('lead', { sessionId: id(0), wake: true, text: 'An earlier turn.' });
    failUpdates(1, (_, p) => p.state === 'interrupted');
    c.recover();
    expect(states()).toEqual(['working']);
    expect(store.reports('lead')).toHaveLength(1);
    c.recover();
    expect(states()).toEqual(['interrupted']);
    expect(store.reports('lead').map((r) => r.text)).toEqual([
      'An earlier turn.',
      expect.stringContaining('Outcome: interrupted'),
    ]);
  });

  it('recovers the other coordinators when one cannot be stored', async () => {
    chats.folders.set('other', '/repo');
    await c.start('lead', planOf(2));
    await c.start('other', planOf(1));
    const second = id(1);
    failUpdates(1, (s) => s === second);
    changed = [];
    c.recover();
    expect(states()).toEqual(['interrupted', 'working']);
    expect(states('other')).toEqual(['interrupted']);
    expect(store.held('lead') && store.held('other')).toBe(true);
    expect(errors.map((e) => e.message)).toEqual(['Disk full.']);
    // What was stored is told all the same.
    expect(changed).toContainEqual(['lead', id(0)]);
  });

  it('recovers the rest when one reply cannot be read', async () => {
    await c.start('lead', planOf(2));
    const unreadable = id(0);
    chats.lastReply = (s) => {
      if (s === unreadable) throw new Error('Not readable.');
      return 'Fine.';
    };
    c.recover();
    expect(states()).toEqual(['interrupted', 'interrupted']);
    expect(store.reports('lead')).toHaveLength(2);
    expect(errors).toMatchObject([{ message: 'Not readable.' }]);
  });
});
