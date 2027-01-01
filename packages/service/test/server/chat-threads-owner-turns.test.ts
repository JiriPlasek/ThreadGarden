/** What came of the owner's own turns in threads goes along with their next message to the coordinator. */
import type { ChatItem } from '@threadgarden/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { ThreadStore, type PendingReport } from '../../src/coordinator/store.js';
import { lifecycle, result, settle } from '../chat/live-helpers.js';
import { eventually } from '../e2e/ws-client.js';
import { hasGit } from '../vcs/helpers.js';
import {
  CODEX,
  adapter,
  answer,
  call,
  coordinatorChat,
  items,
  keep,
  ok,
  processOf,
  propose,
  reportsTo,
  running,
  runs,
  start,
  stop,
  textsTo,
  useThreadService,
  withDb,
} from './chat-threads-setup.js';

describe.skipIf(!hasGit)("the owner's own turns in threads (service)", () => {
  useThreadService();

  let c: string;
  let id: string;

  /** The reports stored for the coordinator. */
  const waiting = () => {
    let reports: PendingReport[] = [];
    withDb((db) => (reports = new ThreadStore(db.raw).reports(c)));
    return reports;
  };
  /** The owner writes in the thread at rest, and its turn ends with `reply`. */
  const ownTurn = async (reply: string) => {
    await ok('chat.send', { sessionId: id, text: 'Rename it' });
    answer(id, reply);
    await eventually(() => waiting().some((r) => r.text.includes(reply)));
    await settle();
  };
  const ask = (text: string) => ok('chat.send', { sessionId: c, text });
  const last = () => textsTo(c).at(-1)!;
  const carried = () => textsTo(c).filter((t) => t.includes('> Renamed to Foo'));
  const shown = async () => {
    const r = await ok<{ items: ChatItem[] }>('chat.open', { sessionId: c, tail: 50 });
    return r.items.flatMap((i) => (i.kind === 'user' ? [i.text] : []));
  };

  /** A coordinator at rest that has the report of its one thread, also at rest. */
  const rested = async () => {
    answer(id, 'Parsed.');
    await eventually(() => reportsTo(c).length === 1);
    answer(c, 'All done.');
    await settle();
  };

  beforeEach(async () => {
    const r = await running('Parser');
    c = r.c;
    id = r.ids[0]!;
    await rested();
  });

  it('goes along with the next message, once and without a turn of its own', async () => {
    const before = textsTo(c).length;
    await ownTurn('Renamed to Foo');
    expect(textsTo(c)).toHaveLength(before);

    await ask('What is the state?');
    expect(last()).toMatch(/^What is the state\?\n\n<threadgarden-context id="/);
    expect(last()).toContain('> Renamed to Foo');
    expect(last()).toContain('> The owner wrote the message this thread answered.');
    // The chat shows what the owner wrote, and nothing else.
    expect((await shown()).at(-1)).toBe('What is the state?');

    answer(c);
    await settle();
    await ask('And now?');
    expect(last()).toBe('And now?');
    answer(c);
    await settle();
    expect(carried()).toHaveLength(1);
    expect(textsTo(c)).toHaveLength(before + 2);
  });

  it('reaches a Codex coordinator too', async () => {
    c = await coordinatorChat(CODEX);
    const [t] = await propose(c, items('Lexer'));
    id = t!.sessionId;
    await eventually(() => runs(id));
    answer(c);
    await settle();
    await rested();
    await ownTurn('Renamed to Foo');
    await ask('What is the state?');
    expect(last()).toContain('> Renamed to Foo');
  });

  it('waits for the message after a command, which takes no text of others', async () => {
    await ownTurn('Renamed to Foo');
    await ask('/compact');
    expect(last()).toBe('/compact');
    answer(c);
    await settle();
    await ask('Go on');
    expect(carried()).toHaveLength(1);
  });

  it('is there again when the message is refused', async () => {
    await ownTurn('Renamed to Foo');
    const p = processOf(c);
    const send = p.send.bind(p);
    p.send = () => {
      throw new Error('broken pipe');
    };
    expect((await call('chat.send', { sessionId: c, text: 'Go on' })).error).toBeDefined();
    p.send = send;
    await ask('Go on');
    expect(carried()).toHaveLength(1);
    expect(last()).toBe(carried()[0]);
  });

  it('is there again when the owner takes the waiting message back', async () => {
    await ownTurn('Renamed to Foo');
    await ask('/status');
    await ask('Never mind');
    expect(last()).toContain('> Renamed to Foo');
    const p = processOf(c);
    const messageId = p.sent.at(-1)!.uuid!;
    expect(await ok('chat.withdraw', { sessionId: c, messageId })).toMatchObject({
      text: 'Never mind',
    });
    answer(c);
    await settle();
    await ask('Go on');
    expect(last()).toMatch(/^Go on\n/);
    expect(last()).toContain('> Renamed to Foo');
    // Read now, so it does not come a third time.
    p.emit(lifecycle(p.sent.at(-1)!.uuid!, 'started'));
    answer(c);
    await settle();
    await ask('And now?');
    expect(last()).toBe('And now?');
  });

  it('is there again when a Stop cancels the message, and not in the draft', async () => {
    await ownTurn('Renamed to Foo');
    await ask('/status');
    await ask('Go on');
    const p = processOf(c);
    await ok('chat.interrupt', { sessionId: c });
    p.emit(lifecycle(p.sent.at(-1)!.uuid!, 'cancelled'));
    p.emit(result('stopped', { is_error: true }));
    await settle();
    expect(await ok('drafts.get', { key: c })).toMatchObject({ text: 'Go on' });
    await ask('Go on');
    expect(carried()).toHaveLength(2);
    expect(last()).toBe(carried()[1]);
  });

  it('is there again when the process ends before reading, and the message stays in the chat', async () => {
    await ownTurn('Renamed to Foo');
    keep(c);
    await ask('Go on');
    processOf(c).end(new Error('boom'));
    await settle();
    expect(await ok('drafts.get', { key: c })).toMatchObject({ text: '' });
    await ask('Once more');
    expect(last()).toMatch(/^Once more\n/);
    expect(last()).toContain('> Renamed to Foo');
  });

  it('is there again after a restart of the service that came before it was read', async () => {
    await ownTurn('Renamed to Foo');
    keep(c);
    keep(id, processOf(id).options.cwd);
    await ask('Go on');
    await stop();
    await start();
    await ask('Once more');
    expect(last()).toContain('> Renamed to Foo');
  });

  it('never comes before an older report of the same thread', async () => {
    await ask('Wait');
    await ok('chat.interrupt', { sessionId: c });
    processOf(c).emit(result('stopped', { is_error: true }));
    await settle();
    // Its next turn is the coordinator's by its report, which the stop holds back.
    withDb((db) =>
      new ThreadStore(db.raw).addReport(c, { sessionId: id, wake: true, text: 'Older' }),
    );
    await ownTurn('Renamed to Foo');
    await ask('Go on');
    expect(last()).toBe('Go on');
    answer(c);
    await eventually(() => reportsTo(c).length === 2);
    expect(last().indexOf('> Older')).toBeGreaterThan(0);
    expect(last().indexOf('> Renamed to Foo')).toBeGreaterThan(last().indexOf('> Older'));
  });

  it('leaves the messages of every other chat as they are', async () => {
    await ownTurn('Renamed to Foo');
    await ok('chat.send', { sessionId: id, text: 'In the thread' });
    expect(textsTo(id).at(-1)).toBe('In the thread');
    const other = await coordinatorChat();
    answer(other);
    await settle();
    await ok('chat.send', { sessionId: other, text: 'Hello' });
    expect(textsTo(other).at(-1)).toBe('Hello');
    expect(adapter.started.length).toBeGreaterThan(2);
  });
});
