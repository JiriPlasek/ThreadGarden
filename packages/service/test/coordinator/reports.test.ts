import type { ChatStatus, ThreadPlan } from '@threadgarden/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_QUOTING_NOTE } from '../../src/chat/agent-context.js';
import { Coordinator } from '../../src/coordinator/coordinator.js';
import { ThreadStore } from '../../src/coordinator/store.js';
import type { Worktrees } from '../../src/coordinator/worktrees.js';
import { tempDb } from '../temp.js';
import { FakeChats, failUpdatesOf, FakeTrees, NONE, planOf, settle, SOME } from './fakes.js';

const ALL_DONE = 'All threads have reported.';

let store: ThreadStore;
let chats: FakeChats;
let trees: FakeTrees;
let atOnce: number;
let now: number;
let changed: string[][];
let errors: string[];
let c: Coordinator;
/** The threads of the plan begun last, in its order. */
let ids: string[];

const coordinator = () =>
  new Coordinator({
    store,
    trees: trees as unknown as Worktrees,
    chats,
    atOnce: () => atOnce,
    isArchived: (id) => chats.archived.has(id),
    projectOf: (cwd) => cwd,
    changed: (told) => void changed.push(told),
    onError: (e) => errors.push((e as Error).message),
    now: () => now,
  });

const begin = async (n: number, plan: ThreadPlan = planOf(n)) => {
  ids = (await c.start('lead', plan)).map((t) => t.sessionId);
};
const row = (n: number) => store.get(ids[n]!)!;
const states = () => ids.map((s) => store.get(s)!.state);
const status = (sessionId: string, s: ChatStatus) => {
  chats.statuses.set(sessionId, s);
  c.statusChanged(sessionId, s);
};
/** The chat's turn ends as the service tells it. */
const end = (sessionId: string, ok = true) => {
  status(sessionId, 'idle');
  return c.turnEnded(sessionId, ok);
};
/** The owner writes in a chat and its turn begins. */
const write = (sessionId: string) => {
  c.ownerWrote(sessionId);
  status(sessionId, 'working');
};
const toLead = () => chats.sentTo('lead');
const waiting = () => store.reports('lead');

beforeEach(async () => {
  store = new ThreadStore(tempDb('tg-reports-').raw);
  chats = new FakeChats();
  trees = new FakeTrees();
  atOnce = 3;
  now = 1_000_000;
  changed = [];
  errors = [];
  c = coordinator();
  await begin(2);
});

describe('reports', () => {
  it('sends two waiting reports as one message', async () => {
    status('lead', 'working');
    await end(ids[0]!);
    await end(ids[1]!, false);
    expect(toLead()).toHaveLength(0);
    await end('lead');
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]).toContain('> Thread: First\n');
    expect(toLead()[0]).toContain('> Outcome: finished\n');
    expect(toLead()[0]).toContain('> Changes: 2 files, 10 lines added, 3 removed\n');
    expect(toLead()[0]).toContain(`> Reply of ${ids[0]}`);
    expect(toLead()[0]).toContain('> Thread: Second\n');
    expect(toLead()[0]).toContain('> Outcome: failed\n');
    expect(waiting()).toEqual([]);
    // Nothing is left for the next end.
    await end('lead');
    expect(toLead()).toHaveLength(1);
  });

  it('asks for the closing list only once no thread is queued or running', async () => {
    atOnce = 1;
    await begin(2);
    // The two threads of the first plan hold more than the one place.
    await end('claude-0');
    expect(toLead()[0]).not.toContain(ALL_DONE);
    await end('claude-1');
    status(ids[0]!, 'needsYou');
    await end(ids[0]!);
    await end('lead');
    expect(toLead()[1]).not.toContain(ALL_DONE);
    await end(ids[1]!);
    await end('lead');
    expect(toLead()[2]).toContain(ALL_DONE);
  });

  it.each<ChatStatus | undefined>([
    'working',
    'needsYou',
    'paused',
    'failed',
    'history',
    'unknown',
    undefined,
  ])('wait while the coordinator is %s, and go once it is idle', async (s) => {
    if (s) chats.statuses.set('lead', s);
    else chats.statuses.delete('lead');
    await end(ids[0]!);
    if (s) c.statusChanged('lead', s);
    await c.turnEnded('lead', true);
    expect(toLead()).toHaveLength(0);
    status('lead', 'idle');
    await settle();
    expect(toLead()).toHaveLength(1);
  });

  it("an owner's turn in a thread does not wake the coordinator, but goes along later", async () => {
    await end(ids[0]!);
    await end('lead');
    expect(toLead()).toHaveLength(1);
    write(ids[0]!);
    await end(ids[0]!);
    expect(toLead()).toHaveLength(1);
    write(ids[0]!);
    chats.lastReply = () => 'The second answer.';
    await end(ids[0]!);
    await end('lead');
    // Only the newest is kept.
    expect(waiting()).toMatchObject([{ wake: false }]);
    expect(waiting()[0]!.text).toContain('The second answer.');
    expect(waiting()[0]!.text).toContain('The owner wrote');
    await end(ids[1]!);
    expect(toLead()).toHaveLength(2);
    expect(toLead()[1]).toContain('> Thread: First\n');
    expect(waiting()).toEqual([]);
  });

  it("an owner's note during the coordinator's turn still wakes the coordinator, once", async () => {
    write(ids[0]!);
    expect(row(0).turnBy).toBe('coordinator');
    await end(ids[0]!);
    expect(toLead()).toHaveLength(1);
    write(ids[0]!);
    expect(row(0).turnBy).toBe('owner');
    await end(ids[0]!);
    await end('lead');
    expect(toLead()).toHaveLength(1);
  });

  it('keeps an unsent report of the coordinator’s turn beside one of the owner’s', async () => {
    status('lead', 'working');
    await end(ids[0]!);
    write(ids[0]!);
    await end(ids[0]!);
    expect(waiting().map((r) => r.wake)).toEqual([true, false]);
  });

  it('stores the report of an ended turn also when the next one began meanwhile', async () => {
    const gate = trees.measuring.close('First');
    const ended = end(ids[0]!);
    chats.lastReply = () => 'Of the next turn.';
    write(ids[0]!);
    gate.resolve();
    await ended;
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner' });
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]).toContain(`Reply of ${ids[0]}`);
    expect(toLead()[0]).not.toContain('The owner wrote');
  });

  it('stores the state and the report together or neither', async () => {
    failUpdatesOf(store, 1, (_, p) => p.state === 'ready');
    await end(ids[0]!);
    expect(states()).toEqual(['working', 'working']);
    expect(waiting()).toEqual([]);
    expect(toLead()).toEqual([]);
    await end(ids[0]!);
    expect(states()).toEqual(['ready', 'working']);
    expect(toLead()).toHaveLength(1);
  });

  it('reports with an empty reply when the reply cannot be read', async () => {
    chats.lastReply = () => {
      throw new Error('Not readable.');
    };
    await end(ids[0]!);
    expect(toLead()[0]).toContain('> Last message:\n> (none)');
    expect(errors).toEqual(['Not readable.']);
  });

  it('reports a turn cut off by a usage limit only once it is really over', async () => {
    status(ids[0]!, 'paused');
    await settle();
    expect(states()[0]).toBe('working');
    status(ids[0]!, 'working');
    expect(toLead()).toHaveLength(0);
    await end(ids[0]!);
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]).not.toContain('The owner wrote');
  });

  it('reports a chat that cannot be made, but no worktree that cannot', async () => {
    trees.failFor('First');
    chats.creating.close('claude-3').reject(new Error('Not signed in.'));
    await begin(2);
    await settle();
    expect(states()).toEqual(['failed', 'failed']);
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]).toContain('> Thread: Second\n');
    expect(toLead()[0]).toContain('> Outcome: failed\n');
    expect(toLead()[0]).toContain('> Last message:\n> Not signed in.');
    expect(toLead()[0]).not.toContain('> Thread: First\n');
  });

  it('stores none for a coordinator chat that is gone', async () => {
    chats.folders.delete('lead');
    chats.statuses.delete('lead');
    await end(ids[0]!);
    expect(states()[0]).toBe('ready');
    expect(waiting()).toEqual([]);
  });

  it('writes to a Codex coordinator without the marks for Claude', async () => {
    const lead = 'codex-0b1e7c1a-1111-4222-8333-444455556666';
    chats.folders.set(lead, '/repo');
    chats.statuses.set(lead, 'idle');
    chats.lastReply = () => 'See @src/a.ts.';
    const [t] = await c.start(lead, planOf(1));
    await end(t!.sessionId);
    expect(chats.sentTo(lead)[0]).toContain('> See @src/a.ts.');
    await end(ids[0]!);
    expect(toLead()[0]).toContain('> See \uFF20src/a.ts.');
  });
});

describe('delivery', () => {
  it('delivers once over a restart between storing and sending', async () => {
    status('lead', 'working');
    await end(ids[0]!);
    await end(ids[1]!);
    chats.statuses.set('lead', 'history');
    c = coordinator();
    c.recover();
    status('lead', 'idle');
    await settle();
    expect(toLead()).toHaveLength(1);
    status('lead', 'idle');
    await end('lead');
    expect(toLead()).toHaveLength(1);
  });

  it('keeps the reports of a failed send for the next trigger', async () => {
    let tries = 0;
    chats.beforeAccept = () => {
      tries++;
      throw new Error('Offline.');
    };
    await end(ids[0]!);
    await settle();
    expect(tries).toBe(1);
    expect(errors).toEqual(['Offline.']);
    expect(waiting()).toHaveLength(1);
    chats.beforeAccept = () => {};
    await end(ids[1]!);
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]).toContain('> Thread: First\n');
  });

  it('does not try again because of the idle status a failing send tells', async () => {
    let tries = 0;
    chats.beforeAccept = () => {
      tries++;
      status('lead', 'working');
      status('lead', 'idle');
      if (tries < 5) throw new Error('Offline.');
    };
    await end(ids[0]!);
    await settle();
    expect(tries).toBe(1);
  });

  it('sees the idle status that comes right after the end of the turn', async () => {
    status('lead', 'working');
    await end(ids[0]!);
    const ended = c.turnEnded('lead', true);
    status('lead', 'idle');
    await ended;
    await settle();
    expect(toLead()).toHaveLength(1);
  });

  it('keeps a report that comes during a delivery for the next one', async () => {
    const gate = chats.sending.close('lead');
    const first = end(ids[0]!);
    await settle();
    await end(ids[1]!);
    chats.sending.open('lead');
    gate.resolve();
    await first;
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]).not.toContain('> Thread: Second\n');
    expect(waiting()).toHaveLength(1);
    await end('lead');
    expect(toLead()).toHaveLength(2);
    expect(toLead()[1]).toContain('> Thread: Second\n');
  });

  it('tries again when a report came during a delivery that failed', async () => {
    const gate = chats.sending.close('lead');
    const first = end(ids[0]!);
    await settle();
    await end(ids[1]!);
    chats.sending.open('lead');
    gate.reject(new Error('Offline.'));
    await first;
    expect(errors).toEqual(['Offline.']);
    expect(toLead()).toHaveLength(1);
    expect(toLead()[0]).toContain('> Thread: First\n');
    expect(toLead()[0]).toContain('> Thread: Second\n');
  });

  it('sends no report twice when it cannot be forgotten after it was taken', async () => {
    const take = store.takeReports.bind(store);
    store.takeReports = () => {
      throw new Error('Disk full.');
    };
    await end(ids[0]!);
    expect(errors).toEqual(['Disk full.']);
    await end('lead');
    expect(toLead()).toHaveLength(1);
    store.takeReports = take;
    await end(ids[1]!);
    expect(toLead()).toHaveLength(2);
    expect(toLead()[1]).not.toContain('> Thread: First\n');
    expect(waiting()).toEqual([]);
  });
});

describe('the owner stops the coordinator', () => {
  it('sends nothing until the owner writes, then after that turn', async () => {
    c.ownerStopped('lead');
    await end(ids[0]!);
    await end('lead', false);
    expect(toLead()).toHaveLength(0);
    c.ownerWrote('lead');
    await settle();
    expect(toLead()).toHaveLength(0);
    status('lead', 'working');
    await end('lead');
    expect(toLead()).toHaveLength(1);
  });

  it('drops a delivery when Stop lands while it goes out', async () => {
    chats.beforeAccept = () => c.ownerStopped('lead');
    await end(ids[0]!);
    expect(toLead()).toHaveLength(0);
    expect(waiting()).toHaveLength(1);
  });

  it('lets its threads go on and its queued ones wait until the owner writes', async () => {
    atOnce = 2;
    await begin(1);
    c.ownerStopped('lead');
    expect(chats.interrupted).toEqual([]);
    await end('claude-0');
    expect(states()).toEqual(['queued']);
    c.ownerWrote('lead');
    expect(states()).toEqual(['working']);
  });

  it('holds also a plan whose worktrees are still being made', async () => {
    chats.folders.set('new', '/repo');
    const gate = trees.making.close('First');
    const started = c.start('new', planOf(1));
    await settle();
    c.ownerStopped('new');
    gate.resolve();
    expect((await started)[0]!.state).toBe('queued');
    c.ownerWrote('new');
    expect(c.list('new')[0]!.state).toBe('working');
  });

  it('holds even when the hold cannot be stored', async () => {
    const setHeld = store.setHeld.bind(store);
    store.setHeld = () => {
      throw new Error('Disk full.');
    };
    c.ownerStopped('lead');
    await end(ids[0]!);
    expect(errors).toEqual(['Disk full.']);
    expect(toLead()).toHaveLength(0);
    store.setHeld = setHeld;
    write('lead');
    await end('lead');
    expect(toLead()).toHaveLength(1);
  });

  it('does nothing for a chat that is no coordinator and no thread', () => {
    c.ownerStopped('stranger');
    c.ownerWrote('stranger');
    expect(store.held('stranger')).toBe(false);
    expect(changed).toHaveLength(1 + 2);
  });
});

describe('a stopped thread', () => {
  it.each(['owner', 'coordinator'] as const)(
    'stores no report for the turn the %s stopped',
    async (by) => {
      const gate = trees.measuring.close('Second');
      const measured = end(ids[1]!);
      await c.stop(ids[0]!, by);
      await c.stop(ids[1]!, by);
      gate.resolve();
      await measured;
      await end(ids[0]!, false);
      expect(states()).toEqual(['stopped', 'stopped']);
      expect(waiting()).toEqual([]);
      expect(toLead()).toEqual([]);
    },
  );

  it('is marked by the Stop in its own chat, without a second interrupt', async () => {
    c.ownerStopped(ids[0]!);
    expect(row(0)).toMatchObject({ state: 'stopped', ownerStopped: true });
    status(ids[0]!, 'working');
    expect(states()[0]).toBe('stopped');
    await end(ids[0]!, false);
    expect(chats.interrupted).toEqual([]);
    expect(toLead()).toEqual([]);
    await expect(c.message('lead', ids[0]!, 'Go on.')).rejects.toMatchObject({
      code: 'THREADS_STOPPED',
    });
    write(ids[0]!);
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner', ownerStopped: false });
    await end(ids[0]!);
    await c.message('lead', ids[0]!, 'Go on.');
    expect(chats.sentTo(ids[0]!)).toEqual(['Go on.']);
  });

  it('knows the turn the owner begins after a Stop that found nothing running', () => {
    chats.statuses.set(ids[0]!, 'idle');
    c.ownerStopped(ids[0]!);
    status(ids[0]!, 'working');
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner' });
  });

  it('is the owner’s as soon as they write, also when the stopped turn never tells its end', async () => {
    chats.interrupting.close(ids[0]!);
    void c.stop(ids[0]!, 'owner');
    write(ids[0]!);
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner', ownerStopped: false });
  });

  it('takes the end of the stopped turn for no end of the owner’s next one', async () => {
    const gate = chats.interrupting.close(ids[0]!);
    const stopped = c.stop(ids[0]!, 'owner');
    c.ownerWrote(ids[0]!);
    await c.turnEnded(ids[0]!, false);
    expect(states()[0]).toBe('stopped');
    expect(waiting()).toEqual([]);
    status(ids[0]!, 'working');
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner' });
    gate.resolve();
    await stopped;
    await end(ids[0]!);
    expect(states()[0]).toBe('ready');
    expect(waiting()).toMatchObject([{ wake: false }]);
  });
});

describe('message', () => {
  it('refuses the sixth message until the owner writes in either chat', async () => {
    for (const chat of ['lead', ids[0]!]) {
      for (let i = 0; i < 5; i++) await c.message('lead', ids[0]!, 'again');
      await expect(c.message('lead', ids[0]!, 'again')).rejects.toMatchObject({
        code: 'THREADS_LIMIT',
      });
      c.ownerWrote(chat);
    }
    await c.message('lead', ids[0]!, 'again');
    expect(chats.sentTo(ids[0]!)).toHaveLength(11);
  });

  it('refuses in the order of the rules', async () => {
    const refusal = (n: string, text = 'Hi') =>
      c.message('lead', n, text).then(
        () => 'sent',
        (e: { code: string }) => e.code,
      );
    chats.folders.set('other', '/repo');
    const [foreign] = await c.start('other', planOf(1));
    atOnce = 2;
    trees.failFor('Second');
    await begin(3);
    store.update('claude-0', { messagesLeft: 0 });
    c.ownerStopped('lead');
    expect(await refusal(foreign!.sessionId)).toBe('NOT_FOUND');
    expect(await refusal('stranger')).toBe('NOT_FOUND');
    expect(await refusal('claude-0')).toBe('THREADS_STOPPED');
    store.setHeld('lead', false);
    expect(await refusal(ids[1]!)).toBe('CONFLICT');
    expect(await refusal(ids[0]!)).toBe('THREADS_WORKING');
    expect(await refusal('claude-0')).toBe('THREADS_LIMIT');
    await c.stop(ids[0]!, 'coordinator');
    // Stopped before it began: there is no chat to write to.
    expect(await refusal(ids[0]!)).toBe('CONFLICT');
    expect(chats.sent).toEqual([]);
  });

  it('writes to no thread the owner archived, until it is back', async () => {
    await begin(1);
    await end(ids[0]!);
    chats.archived.add(ids[0]!);
    await expect(c.message('lead', ids[0]!, 'More')).rejects.toMatchObject({
      code: 'THREADS_STOPPED',
      message: expect.stringContaining('This thread is archived.'),
    });
    expect(row(0)).toMatchObject({ state: 'ready', messagesLeft: 5 });
    chats.archived.clear();
    await c.message('lead', ids[0]!, 'More');
    expect(chats.sentTo(ids[0]!)).toHaveLength(1);
  });

  it('makes a running turn of the owner one of the coordinator', async () => {
    await end(ids[0]!);
    await end('lead');
    write(ids[0]!);
    await c.message('lead', ids[0]!, 'Also this.');
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'coordinator', messagesLeft: 4 });
    await end(ids[0]!);
    expect(toLead()).toHaveLength(2);
  });

  it('takes a free place for a finished thread and stores it before it sends', async () => {
    await end(ids[0]!);
    chats.beforeAccept = () =>
      expect(row(0)).toMatchObject({ state: 'working', turnBy: 'coordinator', messagesLeft: 4 });
    await c.message('lead', ids[0]!, 'Read @src/a.ts.');
    expect(chats.sentTo(ids[0]!)).toEqual([`Read \uFF20src/a.ts.\n\n${CLAUDE_QUOTING_NOTE}`]);
    status(ids[0]!, 'working');
    expect(row(0).turnBy).toBe('coordinator');
    chats.beforeAccept = () => {};
    await end(ids[0]!);
    await end('lead');
    expect(toLead()).toHaveLength(2);
  });

  it('waits for a place in plan order, joined by later messages', async () => {
    atOnce = 1;
    await begin(1);
    await end('claude-0');
    await c.message('lead', 'claude-0', 'One.');
    await c.message('lead', 'claude-0', 'Two.');
    expect(store.get('claude-0')).toMatchObject({
      state: 'queued',
      nextMessage: 'One.\n\nTwo.',
      messagesLeft: 3,
    });
    expect(chats.sentTo('claude-0')).toEqual([]);
    await end('claude-1');
    await settle();
    expect(chats.sentTo('claude-0')).toEqual(['One.\n\nTwo.']);
    expect(store.get('claude-0')).toMatchObject({
      state: 'working',
      turnBy: 'coordinator',
      nextMessage: null,
    });
    expect(states()).toEqual(['queued']);
  });

  it('gives a refused message back and leaves the thread as it was', async () => {
    await end(ids[0]!);
    chats.beforeAccept = () => {
      throw new Error('Offline.');
    };
    const before = [row(0), row(1)];
    await expect(c.message('lead', ids[0]!, 'Go on.')).rejects.toThrow('Offline.');
    await expect(c.message('lead', ids[1]!, 'Go on.')).rejects.toThrow('Offline.');
    expect([row(0), row(1)]).toEqual(before);
  });

  it('gives the place of a refused message to the next', async () => {
    atOnce = 2;
    await end(ids[0]!);
    const gate = chats.sending.close(ids[0]!);
    const sent = c.message('lead', ids[0]!, 'Go on.');
    await settle();
    await begin(1);
    expect(states()).toEqual(['queued']);
    gate.reject(new Error('Offline.'));
    await expect(sent).rejects.toThrow('Offline.');
    expect(states()).toEqual(['working']);
  });

  it('fails a thread whose waiting message cannot be sent, and reports it', async () => {
    atOnce = 1;
    await end(ids[0]!);
    await c.message('lead', ids[0]!, 'Go on.');
    chats.sending.close(ids[0]!).reject(new Error('Offline.'));
    await end(ids[1]!);
    await settle();
    expect(row(0)).toMatchObject({ state: 'failed', error: 'Offline.', turnBy: null });
    await end('lead');
    expect(toLead().at(-1)).toContain('> Last message:\n> Offline.');
  });

  it('while the end before is being measured keeps both turns apart', async () => {
    const gate = trees.measuring.close('First');
    const ended = end(ids[0]!);
    await c.message('lead', ids[0]!, 'Go on.');
    status(ids[0]!, 'working');
    gate.resolve();
    await ended;
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'coordinator' });
    expect(toLead()).toHaveLength(1);
    await end(ids[0]!);
    expect(states()[0]).toBe('ready');
    expect(waiting()).toMatchObject([{ wake: true }]);
  });

  it.each(['before', 'after'])(
    'refused %s the end before is measured, lets that end count',
    async (when) => {
      const measuring = trees.measuring.close('First');
      const sending = chats.sending.close(ids[0]!);
      const ended = end(ids[0]!);
      const sent = c.message('lead', ids[0]!, 'Go on.');
      sent.catch(() => {});
      await settle();
      if (when === 'after') {
        measuring.resolve();
        await ended;
      }
      sending.reject(new Error('Offline.'));
      await expect(sent).rejects.toThrow('Offline.');
      measuring.resolve();
      await ended;
      expect(row(0)).toMatchObject({ state: 'ready', turnBy: null, messagesLeft: 5 });
      expect(toLead()).toHaveLength(1);
    },
  );

  it('knows its turn, and keeps the place, when the running one ends before it is taken', async () => {
    atOnce = 2;
    await begin(1);
    const gate = chats.sending.close('claude-0');
    const sent = c.message('lead', 'claude-0', 'Go on.');
    await settle();
    await end('claude-1');
    await end(ids[0]!);
    status('lead', 'idle');
    await end('claude-0');
    // Its turn is still to come, so not all are done.
    expect(toLead().at(-1)).not.toContain(ALL_DONE);
    expect(store.get('claude-0')!.state).toBe('working');
    status('claude-0', 'working');
    expect(store.get('claude-0')).toMatchObject({ state: 'working', turnBy: 'coordinator' });
    gate.resolve();
    await sent;
    await end('claude-0');
    expect(store.get('claude-0')!.state).toBe('ready');
  });

  it('gives no place away while a message is on its way, and does when it is refused', async () => {
    atOnce = 2;
    await begin(1);
    const gate = chats.sending.close('claude-0');
    const sent = c.message('lead', 'claude-0', 'Go on.');
    await settle();
    await end('claude-0');
    expect(states()).toEqual(['queued']);
    gate.reject(new Error('Offline.'));
    await expect(sent).rejects.toThrow('Offline.');
    expect(store.get('claude-0')).toMatchObject({ state: 'ready', turnBy: null });
    expect(states()).toEqual(['working']);
  });

  it('waits for the end of its own turn when the chat is idle just before that is told', async () => {
    const gate = chats.sending.close(ids[0]!);
    const sent = c.message('lead', ids[0]!, 'Go on.');
    await settle();
    await end(ids[0]!);
    status(ids[0]!, 'working');
    const taken = chats.statuses.set.bind(chats.statuses);
    // Taken, but idle again by the time that is told.
    chats.statuses.set = (s, value) => taken(s, s === ids[0] ? 'idle' : value);
    gate.resolve();
    await sent;
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'coordinator' });
    await end(ids[0]!);
    expect(states()[0]).toBe('ready');
    expect(waiting()).toMatchObject([{ wake: true }]);
  });

  it('refused, leaves the turn the owner began meanwhile to the owner', async () => {
    const measuring = trees.measuring.close('First');
    const sending = chats.sending.close(ids[0]!);
    const ended = end(ids[0]!);
    const sent = c.message('lead', ids[0]!, 'Go on.');
    sent.catch(() => {});
    await settle();
    write(ids[0]!);
    sending.reject(new Error('Busy.'));
    await expect(sent).rejects.toThrow('Busy.');
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner' });
    measuring.resolve();
    await ended;
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner' });
  });

  it('rests when the turn that took it is over before that is told', async () => {
    const taken = chats.send.bind(chats);
    chats.send = async (...args) => {
      await taken(...args);
      if (args[0] === ids[0]) await end(ids[0]!);
    };
    await c.message('lead', ids[0]!, 'Go on.');
    expect(states()[0]).toBe('ready');
    expect(toLead()).toHaveLength(1);
  });

  it('is not sent when the thread or the coordinator is stopped meanwhile', async () => {
    chats.beforeAccept = () => c.ownerStopped(ids[0]!);
    await expect(c.message('lead', ids[0]!, 'Go on.')).rejects.toMatchObject({ code: 'WITHDRAWN' });
    expect(row(0)).toMatchObject({ state: 'stopped', messagesLeft: 5 });
    chats.beforeAccept = () => c.ownerStopped('lead');
    await expect(c.message('lead', ids[1]!, 'Go on.')).rejects.toMatchObject({ code: 'WITHDRAWN' });
    expect(chats.sent).toEqual([]);
    expect(states()).toEqual(['stopped', 'working']);
  });

  it('interrupts a thread stopped after its message was taken', async () => {
    await end(ids[0]!);
    const taken = chats.send.bind(chats);
    chats.send = async (...args) => {
      await taken(...args);
      // The interrupt finds nothing running yet.
      chats.statuses.set(ids[0]!, 'idle');
      void c.stop(ids[0]!, 'owner');
      await settle();
      status(ids[0]!, 'working');
    };
    await c.message('lead', ids[0]!, 'Go on.');
    expect(chats.interrupted).toEqual([ids[0], ids[0]]);
    expect(states()[0]).toBe('stopped');
  });

  it.each([
    ['owner', 'refused'],
    ['owner', 'taken'],
    ['coordinator', 'refused'],
    ['coordinator', 'taken'],
  ] as const)(
    'stopped by the %s and then %s, has no say in the turn the owner begins',
    async (by, answer) => {
      atOnce = 1;
      await end(ids[1]!);
      await end('lead');
      await begin(1);
      const first = 'claude-0';
      const gate = chats.sending.close(first);
      if (answer === 'taken') chats.send = () => chats.sending.pass(first);
      const sent = c.message('lead', first, 'Go on.').catch(() => {});
      await settle();
      await c.stop(first, by);
      write(first);
      expect(store.get(first)).toMatchObject({ state: 'working', turnBy: 'owner' });
      const reports = toLead().length;
      await end(first);
      expect(store.get(first)!.state).toBe('ready');
      expect(states()).toEqual(['working']);
      gate.resolve();
      await sent;
      expect(store.get(first)!.state).toBe('ready');
      expect(chats.interrupted).toEqual([first]);
      expect(toLead()).toHaveLength(reports);
      expect(waiting()).toMatchObject([{ wake: false }]);
    },
  );

  it('asked for after a stop waits until the one before it is settled', async () => {
    const gate = chats.sending.close(ids[0]!);
    const first = c.message('lead', ids[0]!, 'One.');
    first.catch(() => {});
    await settle();
    await c.stop(ids[0]!, 'coordinator');
    const second = c.message('lead', ids[0]!, 'Two.');
    await settle();
    expect(states()[0]).toBe('stopped');
    chats.sending.open(ids[0]!);
    gate.resolve();
    await expect(first).rejects.toMatchObject({ code: 'WITHDRAWN' });
    await second;
    expect(chats.sentTo(ids[0]!)).toEqual(['Two.']);
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'coordinator', messagesLeft: 4 });
  });

  it('that cannot be stored forgets no stop that could not be either', async () => {
    failUpdatesOf(store, 2, (s, p) => s === ids[0] && p.state !== undefined);
    await expect(c.stop(ids[0]!, 'coordinator')).rejects.toThrow('Disk full.');
    await expect(c.message('lead', ids[0]!, 'Go on.')).rejects.toThrow('Disk full.');
    expect(chats.sent).toEqual([]);
    await end(ids[0]!, false);
    expect(states()[0]).toBe('stopped');
    expect(waiting()).toEqual([]);
  });

  it('is refused while a stopped turn still runs', async () => {
    const gate = chats.interrupting.close(ids[0]!);
    const stopped = c.stop(ids[0]!, 'coordinator');
    await expect(c.message('lead', ids[0]!, 'Go on.')).rejects.toMatchObject({
      code: 'THREADS_WORKING',
    });
    gate.resolve();
    await stopped;
    await end(ids[0]!, false);
    await c.message('lead', ids[0]!, 'Go on.');
    expect(states()[0]).toBe('working');
  });

  it('waits for a chat that is still being made', async () => {
    const gate = chats.creating.close('claude-2');
    await begin(1);
    const sent = c.message('lead', ids[0]!, 'Also this.');
    await settle();
    expect(chats.sent).toEqual([]);
    gate.resolve();
    await sent;
    expect(chats.sentTo(ids[0]!)).toEqual(['Also this.']);
  });

  it('sends two messages at once in order, the second also after a refusal', async () => {
    await end(ids[0]!);
    const gate = chats.sending.close(ids[0]!);
    const first = c.message('lead', ids[0]!, 'One.');
    const second = c.message('lead', ids[0]!, 'Two.');
    await settle();
    chats.sending.open(ids[0]!);
    gate.reject(new Error('Offline.'));
    await expect(first).rejects.toThrow('Offline.');
    await second;
    expect(chats.sentTo(ids[0]!)).toEqual(['Two.']);
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'coordinator', messagesLeft: 4 });
  });

  it('is never sent after Stop all', async () => {
    atOnce = 1;
    await end(ids[0]!);
    await c.message('lead', ids[0]!, 'Go on.');
    await c.stopAll('lead');
    expect(row(0)).toMatchObject({ state: 'stopped', nextMessage: null });
    await end(ids[1]!, false);
    write('lead');
    await end('lead');
    await settle();
    expect(ids.flatMap((s) => chats.sentTo(s))).toEqual([]);
  });

  it('still waits when the owner writes in the thread first, and goes after that turn', async () => {
    atOnce = 1;
    await end(ids[0]!);
    await c.message('lead', ids[0]!, 'Go on.');
    write(ids[0]!);
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner', nextMessage: 'Go on.' });
    await end(ids[0]!);
    expect(states()).toEqual(['queued', 'working']);
    expect(waiting()).toMatchObject([{ wake: false }]);
    await end(ids[1]!);
    await settle();
    expect(chats.sentTo(ids[0]!)).toEqual(['Go on.']);
  });

  it('left over from a restart goes with the next, or is dropped by Stop all', async () => {
    atOnce = 1;
    for (const n of [0, 1]) await end(ids[n]!);
    write(ids[0]!);
    for (const n of [0, 1]) store.update(ids[n]!, { state: 'working', nextMessage: 'Go on.' });
    c = coordinator();
    c.recover();
    chats.statuses.set('lead', 'idle');
    c.ownerWrote('lead');
    await c.message('lead', ids[0]!, 'Now.');
    expect(chats.sentTo(ids[0]!)).toEqual(['Go on.\n\nNow.']);
    await c.stopAll('lead');
    expect(store.of('lead').map((r) => r.nextMessage)).toEqual([null, null]);
  });
});

describe('a text the coordinator sent', () => {
  /** A waits for the one place, which the second thread holds. */
  const queueA = async () => {
    atOnce = 1;
    await end(ids[0]!);
    await c.message('lead', ids[0]!, 'Text A');
    expect(row(0)).toMatchObject({ state: 'queued', nextMessage: 'Text A' });
  };
  const sent = () => chats.sentTo(ids[0]!);

  it('waits again when a later message it went with is refused after the turn ended', async () => {
    await queueA();
    write(ids[0]!);
    const gate = chats.sending.close(ids[0]!);
    const b = c.message('lead', ids[0]!, 'Text B');
    await settle();
    await end(ids[0]!);
    chats.sending.open(ids[0]!);
    gate.reject(new Error('Offline.'));
    await expect(b).rejects.toThrow('Offline.');
    expect(row(0)).toMatchObject({ state: 'queued', nextMessage: 'Text A', messagesLeft: 5 });
    await end(ids[1]!);
    await settle();
    expect(sent()).toEqual(['Text A']);
  });

  it('waits for the owner’s turn when that began while it was being sent', async () => {
    await queueA();
    const gate = chats.sending.close(ids[0]!);
    await end(ids[1]!);
    write(ids[0]!);
    chats.sending.open(ids[0]!);
    gate.reject(new Error('Busy.'));
    await settle();
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'owner', nextMessage: 'Text A' });
    await end(ids[0]!);
    await settle();
    expect(sent()).toEqual(['Text A']);
  });

  it('waits also when the owner’s turn is over but still being measured', async () => {
    await queueA();
    const gate = chats.sending.close(ids[0]!);
    await end(ids[1]!);
    write(ids[0]!);
    const measuring = trees.measuring.close('First');
    const ended = end(ids[0]!);
    chats.sending.open(ids[0]!);
    gate.reject(new Error('Busy.'));
    await settle();
    expect(row(0)).toMatchObject({ state: 'working', nextMessage: 'Text A' });
    expect(sent()).toEqual([]);
    measuring.resolve();
    await ended;
    await settle();
    expect(sent()).toEqual(['Text A']);
    expect(states()[0]).toBe('working');
  });

  it('is reported when the owner only wrote and it cannot be sent', async () => {
    await queueA();
    const gate = chats.sending.close(ids[0]!);
    await end(ids[1]!);
    c.ownerWrote(ids[0]!);
    gate.reject(new Error('Offline.'));
    await settle();
    expect(states()[0]).toBe('failed');
    expect(store.reports('lead').at(-1)!.text).toContain('Offline.');
  });

  it('waits unspent when Stop on the coordinator withdraws it', async () => {
    await queueA();
    const gate = chats.sending.close(ids[0]!);
    await end(ids[1]!);
    const reports = toLead().length + waiting().length;
    c.ownerStopped('lead');
    chats.sending.open(ids[0]!);
    gate.resolve();
    await settle();
    expect(row(0)).toMatchObject({ state: 'queued', nextMessage: 'Text A', messagesLeft: 4 });
    expect(toLead().length + waiting().length).toBe(reports);
    expect(sent()).toEqual([]);
    c.ownerWrote('lead');
    await settle();
    expect(sent()).toEqual(['Text A']);
  });

  it('keeps its order when others are sent while it goes back', async () => {
    await queueA();
    write(ids[0]!);
    const gate = chats.sending.close(ids[0]!);
    const b = c.message('lead', ids[0]!, 'Text B');
    const d = c.message('lead', ids[0]!, 'Text D');
    b.catch(() => {});
    await settle();
    await end(ids[1]!);
    await end(ids[0]!);
    chats.sending.open(ids[0]!);
    gate.reject(new Error('Offline.'));
    await expect(b).rejects.toThrow('Offline.');
    await d;
    await settle();
    expect(sent()).toEqual(['Text A', 'Text D']);
    expect(row(0)).toMatchObject({ state: 'working', nextMessage: null });
  });

  it('is not sent again when it was taken and only the write after that failed', async () => {
    await queueA();
    write(ids[0]!);
    const taken = chats.send.bind(chats);
    chats.send = async (...args) => {
      await taken(...args);
      if (args[0] !== ids[0]) return;
      await end(ids[0]!);
      failUpdatesOf(store, 1, (s, p) => s === ids[0] && p.state === 'ready');
    };
    await c.message('lead', ids[0]!, 'Text B');
    expect(errors).toEqual(['Disk full.']);
    expect(row(0)).toMatchObject({ state: 'working', nextMessage: null });
    expect(sent()).toEqual(['Text A\n\nText B']);
    await c.stop(ids[0]!, 'owner');
    expect(states()[0]).toBe('stopped');
  });

  const count = (texts: (string | null)[], part: string) =>
    texts.filter((t) => t?.includes(part)).length;

  describe.each(['waiting', 'direct', 'both'])('(%s)', (how) => {
    it.each(
      [
        'nothing',
        'the turn ends',
        'the owner writes',
        'coordinator stopped',
        'thread stopped',
        'thread stopped, then a turn of the owner',
      ].flatMap((event) => [
        [event, 'taken'],
        [event, 'refused'],
      ]),
    )('%s while it is sent, then %s: has exactly one fate', async (event, answer) => {
      if (how !== 'direct') await queueA();
      atOnce = 1;
      const [next] = await c.start('lead', planOf(1));
      expect(next!.state).toBe('queued');
      const gate = chats.sending.close(ids[0]!);
      let rejected = false;
      if (how === 'waiting') await end(ids[1]!);
      else {
        if (how === 'both') write(ids[0]!);
        c.message('lead', ids[0]!, 'Text B').catch(() => (rejected = true));
        await settle();
      }
      if (event === 'the turn ends') await end(ids[0]!);
      if (event === 'the owner writes') write(ids[0]!);
      if (event === 'coordinator stopped') c.ownerStopped('lead');
      const dropped = event.startsWith('thread stopped');
      if (dropped) await c.stop(ids[0]!, 'owner');
      if (event.endsWith('a turn of the owner')) {
        write(ids[0]!);
        await end(ids[0]!);
      }
      chats.sending.open(ids[0]!);
      if (answer === 'taken') gate.resolve();
      else gate.reject(new Error('Offline.'));
      await settle();
      const fates = (text: string, isRejected: boolean) =>
        count(sent(), text) +
        count([row(0).nextMessage], text) +
        Number(isRejected) +
        Number(states()[0] === 'failed');
      if (how !== 'direct') expect(fates('Text A', false)).toBe(dropped ? 0 : 1);
      if (how !== 'waiting') expect(fates('Text B', rejected)).toBe(1);
      // Left alone, what waits goes out once.
      const waits = count([row(0).nextMessage], 'Text');
      c.ownerWrote('lead');
      const all = store.of('lead').map((t) => t.sessionId);
      for (let ended = true; ended;) {
        await settle();
        ended = false;
        for (const s of all) {
          if (chats.status(s) !== 'working') continue;
          await end(s);
          ended = true;
        }
      }
      // No place is held by an idle chat, so the next one got its turn.
      for (const t of store.of('lead')) {
        expect(['working', 'needsYou', 'queued']).not.toContain(t.state);
      }
      expect(chats.created.map((p) => p.sessionId)).toContain(next!.sessionId);
      expect(row(0).nextMessage).toBeNull();
      if (how !== 'direct' && waits) expect(count(sent(), 'Text A')).toBe(1);
    });
  });
});

describe('read and commit', () => {
  it('read gives the recent messages of its own threads only', async () => {
    expect(await c.read('lead', ids[0]!)).toBe(`Recent of ${ids[0]}`);
    await expect(c.read('other', ids[0]!)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('commit refuses foreign, running and removed threads', async () => {
    const code = (lead = 'lead') =>
      c.commit(lead, ids[0]!, 'Work').then(String, (e: { code: string }) => e.code);
    expect(await code('other')).toBe('NOT_FOUND');
    expect(await code()).toBe('THREADS_WORKING');
    status(ids[0]!, 'needsYou');
    expect(await code()).toBe('THREADS_WORKING');
    await end(ids[0]!);
    store.update(ids[0]!, { worktree: 'removed' });
    expect(await code()).toBe('CONFLICT');
    expect(trees.commits).toEqual([]);
  });

  it('commit answers what git did and measures again', async () => {
    trees.changed.set('First', { ...SOME, uncommitted: true });
    await end(ids[0]!);
    trees.changed.set('First', SOME);
    changed = [];
    expect(await c.commit('lead', ids[0]!, 'Work')).toBe(true);
    expect(trees.commits).toEqual(['threads/First: Work']);
    expect(changed).toEqual([['lead', ids[0]]]);
    expect(c.list('lead')[0]!.changes).toEqual(SOME);
  });
});

it('commit measures nothing when a turn began meanwhile', async () => {
  await end(ids[0]!);
  trees.measured = 0;
  trees.commit = async () => {
    write(ids[0]!);
    return true;
  };
  expect(await c.commit('lead', ids[0]!, 'Work')).toBe(true);
  expect(trees.measured).toBe(0);
});

describe('reviewed', () => {
  it('reports a failed review write to the caller and keeps the thread ready', async () => {
    await end(ids[0]!);
    failUpdatesOf(store, 1, (_, patch) => patch.state === 'done');
    expect(() => c.reviewed(ids[0]!)).toThrow('Disk full.');
    expect(row(0).state).toBe('ready');
    c.reviewed(ids[0]!);
    expect(row(0).state).toBe('done');
  });

  it('turns only a ready thread into done', async () => {
    await end(ids[0]!);
    await end(ids[1]!, false);
    for (const s of [...ids, 'stranger']) c.reviewed(s);
    expect(states()).toEqual(['done', 'failed']);
  });
});

describe('the check behind list', () => {
  const list = async () => {
    c.list('lead');
    await settle();
    return c.list('lead')[0]!;
  };

  it('measures again after a restart, once a minute at most', async () => {
    await end(ids[0]!);
    c = coordinator();
    changed = [];
    trees.measured = 0;
    expect(c.list('lead')[0]!.changes).toBeUndefined();
    await settle();
    expect(c.list('lead')[0]!.changes).toEqual(SOME);
    // Only the thread at rest, and told once.
    expect(trees.measured).toBe(1);
    expect(changed).toEqual([['lead', ids[0]]]);
    now += 59_999;
    await list();
    expect(trees.measured).toBe(1);
    now += 1;
    await list();
    expect(trees.measured).toBe(2);
    expect(changed).toHaveLength(1);
  });

  it('turns a merged thread into done, but not one with uncommitted work', async () => {
    trees.merged.add('threads/First');
    trees.changed.set('First', { ...SOME, uncommitted: true });
    await end(ids[0]!);
    expect((await list()).state).toBe('ready');
    trees.changed.set('First', SOME);
    now += 60_000;
    expect((await list()).state).toBe('done');
  });

  it('leaves the state of a merged thread that failed or was stopped', async () => {
    trees.merged.add('threads/First').add('threads/Second');
    await end(ids[0]!, false);
    await c.stop(ids[1]!, 'owner');
    await list();
    expect(states()).toEqual(['failed', 'stopped']);
  });

  it('drops its result when a turn began meanwhile, also when that is over again', async () => {
    trees.merged.add('threads/First');
    await end(ids[0]!);
    for (const over of [false, true]) {
      now += 60_000;
      const gate = trees.measuring.close('First');
      c.list('lead');
      write(ids[0]!);
      trees.measuring.open('First');
      if (over) await end(ids[0]!);
      trees.changed.set('First', NONE);
      gate.resolve();
      await settle();
      expect(store.get(ids[0]!)!.state).toBe(over ? 'ready' : 'working');
      expect(c.list('lead')[0]!.changes).toEqual(SOME);
      trees.changed.set('First', SOME);
      if (!over) await end(ids[0]!);
    }
  });

  it('checks no thread without a worktree and keeps what it knew when git fails', async () => {
    await end(ids[0]!);
    trees.measuring.close('First').reject(new Error('git is gone.'));
    expect((await list()).changes).toEqual(SOME);
    expect(errors).toEqual(['git is gone.']);
    store.update(ids[0]!, { worktree: 'removed' });
    now += 60_000;
    await list();
    expect(errors).toHaveLength(1);
  });
});

describe('autoResumed', () => {
  it('makes the next turn of a thread at rest the coordinator’s, and only that', async () => {
    await end(ids[0]!, false);
    await end('lead');
    c.autoResumed(ids[0]!);
    status(ids[0]!, 'working');
    expect(row(0)).toMatchObject({ state: 'working', turnBy: 'coordinator' });
    await end(ids[0]!);
    expect(toLead()).toHaveLength(2);
    write(ids[0]!);
    expect(row(0).turnBy).toBe('owner');
  });

  it('gives way to a message of the owner', async () => {
    await end(ids[0]!, false);
    c.autoResumed(ids[0]!);
    write(ids[0]!);
    expect(row(0).turnBy).toBe('owner');
  });
});

describe('limitChanged', () => {
  it('starts queued threads at once, but none of a held coordinator', async () => {
    atOnce = 1;
    await c.stopAll('lead');
    await begin(3);
    expect(states()).toEqual(['working', 'queued', 'queued']);
    c.ownerStopped('lead');
    atOnce = 3;
    c.limitChanged();
    expect(states()).toEqual(['working', 'queued', 'queued']);
    c.ownerWrote('lead');
    expect(states()).toEqual(['working', 'working', 'working']);
    await c.stopAll('lead');
    atOnce = 1;
    await begin(2);
    atOnce = 2;
    c.limitChanged();
    expect(states()).toEqual(['working', 'working']);
  });
});

describe('returned', () => {
  it('restores an unread batch before the reports that arrived later', async () => {
    await end(ids[0]!);
    await end(ids[1]!);
    expect(waiting().map((r) => r.sessionId)).toEqual([ids[1]]);
    c.returned('lead');
    expect(waiting().map((r) => r.sessionId)).toEqual(ids);
  });

  it('does not resurrect a deleted thread’s unread report', async () => {
    await end(ids[0]!);
    c.forget(ids[0]!);
    c.returned('lead');
    expect(waiting()).toEqual([]);
  });

  it('keeps only the latest owner report if an earlier batch returns unread', async () => {
    await end(ids[0]!);
    await end('lead');
    write(ids[0]!);
    await end(ids[0]!);
    await end(ids[1]!);
    write(ids[0]!);
    chats.lastReply = () => 'New owner turn';
    await end(ids[0]!);
    c.returned('lead');
    expect(waiting().map((r) => r.sessionId)).toEqual([ids[1], ids[0]]);
    expect(waiting()[1]!.text).toContain('New owner turn');
  });

  it('keeps the reports of a message the coordinator never read', async () => {
    await end(ids[0]!);
    expect(waiting()).toEqual([]);
    c.ownerStopped('lead');
    c.returned('lead');
    expect(waiting()).toMatchObject([{ sessionId: ids[0], wake: true }]);
    // Once only.
    c.returned('lead');
    expect(waiting()).toHaveLength(1);
    write('lead');
    await end('lead');
    expect(toLead()).toHaveLength(2);
    expect(toLead()[1]).toBe(toLead()[0]);
  });

  it('waits for a turn that ends well before it brings them again', async () => {
    await end(ids[0]!);
    c.returned('lead');
    await end('lead', false);
    status('lead', 'idle');
    await end(ids[1]!);
    expect(toLead()).toHaveLength(1);
    status('lead', 'working');
    await end('lead');
    expect(toLead()).toHaveLength(2);
    expect(toLead()[1]).toContain('> Thread: First');
    expect(toLead()[1]).toContain('> Thread: Second');
  });

  it('keeps them also when the message comes back before the send is told', async () => {
    chats.beforeAccept = () => c.returned('lead');
    await end(ids[0]!);
    chats.beforeAccept = () => {};
    expect(waiting()).toHaveLength(1);
    write('lead');
    await end('lead');
    expect(toLead()).toHaveLength(2);
    expect(waiting()).toEqual([]);
  });
});

describe('forget', () => {
  it('gives the place of a deleted thread to the next, and drops its report', async () => {
    atOnce = 2;
    await begin(1);
    c.ownerStopped('lead');
    await end('claude-1');
    expect(waiting()).toHaveLength(1);
    c.forget('claude-1');
    expect(waiting()).toEqual([]);
    expect(store.get('claude-1')).toBeUndefined();
    c.ownerWrote('lead');
    expect(states()).toEqual(['working']);
  });

  it('starts nothing more for a deleted coordinator', async () => {
    atOnce = 2;
    await begin(1);
    chats.statuses.delete('lead');
    chats.folders.delete('lead');
    c.forget('lead');
    expect(states()).toEqual(['stopped']);
    await end('claude-0');
    expect(store.get('claude-0')!.state).toBe('ready');
    expect(chats.created).toHaveLength(2);
  });
});
