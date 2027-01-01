import { PROTOCOL_VERSION, type ChatItem, type ChatSummary } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceClient } from '../../src/lib/service/client';
import { ChatsState, OPEN_RETRY_MIN_MS } from '../../src/lib/state/chats.svelte';
import { PlacesState } from '../../src/lib/state/places.svelte';
import { SessionsState } from '../../src/lib/state/sessions.svelte';
import { FakeServer, RpcFail } from './fake-ws';

const summary = (sessionId: string): ChatSummary => ({
  sessionId,
  title: sessionId,
  projectId: 'p',
  cwd: '/w',
  status: 'idle',
  preview: '',
  lastActivity: 0,
  pinned: false,
  live: true,
  external: null,
  unread: false,
  bucket: 'active',
  backFromHold: false,
});
const text = (id: string, markdown: string): ChatItem => ({
  kind: 'assistantText',
  id,
  markdown,
  streaming: false,
});
const ev = (seq: number, id: string) => ({ sessionId: 's1', seq, items: [text(id, id)] });

let server: FakeServer;
let client: ServiceClient;
const tick = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeServer();
  client = new ServiceClient({ WebSocketImpl: server.Impl });
});
afterEach(() => {
  client.close();
  vi.useRealTimers();
});

const setupChat = async () => {
  const chats = new ChatsState();
  chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
  server.handlers['chat.open'] = () => ({
    summary: summary('s1'),
    header: {},
    items: [text('a', 'a')],
    hasMore: false,
    seq: 4,
  });
  const p = client.connect('ws://x:1', 't');
  await tick();
  await p;
  await chats.open('s1');
  return chats;
};

describe('resync ordering', () => {
  it('buffers live events during an in-flight chat.since and merges them after it', async () => {
    const chats = await setupChat();
    server.silent.add('chat.since');
    server.drop();
    await vi.advanceTimersByTimeAsync(250);
    expect(server.calls('chat.since')).toHaveLength(1);
    // Live event 8 arrives before the since response (which covers 5..7).
    server.push('chat.items', ev(8, 'h'));
    server.live!.deliver({
      id: server.calls('chat.since')[0]!.id,
      result: { events: [ev(5, 'e'), ev(6, 'f'), ev(7, 'g')], seq: 7 },
    });
    await tick();
    const chat = chats.get('s1')!;
    expect(chat.items.map((i) => i.id)).toEqual(['a', 'e', 'f', 'g', 'h']);
    expect(chat.seq).toBe(8);
  });

  it('an event that comes before the hello answer does not hide what was missed', async () => {
    const chats = await setupChat();
    server.handlers['chat.since'] = (p) => {
      const { seq } = p as { seq: number };
      return { events: [5, 6, 7, 8].filter((s) => s > seq).map((s) => ev(s, `m${s}`)), seq: 8 };
    };
    server.silent.add('hello');
    server.drop();
    await vi.advanceTimersByTimeAsync(250);
    // The machine sends its events to the new socket at once: 5 to 7 were missed.
    server.push('chat.items', ev(8, 'm8'));
    const hello = server.calls('hello').at(-1)!;
    server.live!.deliver({ id: hello.id, result: { protocolVersion: PROTOCOL_VERSION } });
    await tick();
    expect(server.calls('chat.since').map((c) => c.params)).toEqual([{ sessionId: 's1', seq: 4 }]);
    expect(chats.get('s1')!.items.map((i) => i.id)).toEqual(['a', 'm5', 'm6', 'm7', 'm8']);
  });

  it('keeps buffered live events across the GAP to open fallback', async () => {
    const chats = await setupChat();
    server.silent.add('chat.since');
    server.drop();
    await vi.advanceTimersByTimeAsync(250);
    server.push('chat.items', ev(9, 'live'));
    server.handlers['chat.open'] = () => ({
      summary: summary('s1'),
      header: {},
      items: [text('fresh', 'fresh')],
      hasMore: false,
      seq: 8,
    });
    server.live!.deliver({
      id: server.calls('chat.since')[0]!.id,
      error: { code: 'GAP', message: 'GAP' },
    });
    await tick();
    await tick();
    expect(chats.get('s1')!.items.map((i) => i.id)).toEqual(['fresh', 'live']);
    expect(chats.get('s1')!.seq).toBe(9);
  });
});

describe('several chats after a reconnect', () => {
  const item = (sessionId: string, seq: number) => ({
    sessionId,
    seq,
    items: [text(`${sessionId}-${seq}`, 'x')],
  });
  const asked = (method: string) =>
    server.calls(method).map((c) => (c.params as { sessionId: string }).sessionId);
  /** Answers the chat's newest `chat.since` with event 5. */
  const answer = async (sessionId: string) => {
    const call = server
      .calls('chat.since')
      .findLast((c) => (c.params as { sessionId: string }).sessionId === sessionId)!;
    server.live!.deliver({ id: call.id, result: { events: [item(sessionId, 5)], seq: 5 } });
    await tick();
  };
  const TABS = ['s1', 's2', 's3'];
  /** Three open tabs, each shown once; the third is on screen. */
  const setup = async () => {
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
    server.handlers['chat.open'] = (p) => {
      const { sessionId } = p as { sessionId: string };
      return { summary: summary(sessionId), header: {}, items: [], hasMore: false, seq: 4 };
    };
    const p = client.connect('ws://x:1', 't');
    await tick();
    await p;
    for (const id of TABS) {
      chats.sync(TABS, [id]);
      await tick();
    }
    server.silent.add('chat.since');
    server.drop();
    await vi.advanceTimersByTimeAsync(250);
    return chats;
  };

  it('catches up the one on screen first, then the others one at a time', async () => {
    const chats = await setup();
    expect(asked('chat.since')).toEqual(['s3']);
    // Live events of a chat still waiting for its turn wait too: 5 is missing yet.
    server.push('chat.items', item('s1', 6));
    // The user switches to the second tab: it doesn't wait for its turn.
    chats.sync(TABS, ['s2']);
    expect(asked('chat.since')).toEqual(['s3', 's2']);
    await answer('s2');
    await answer('s3');
    expect(asked('chat.since')).toEqual(['s3', 's2', 's1']);
    expect(chats.get('s1')!.items).toEqual([]);
    await answer('s1');
    expect(chats.get('s1')!.items.map((i) => i.id)).toEqual(['s1-5', 's1-6']);
    expect(asked('chat.open')).toEqual(TABS);
  });

  it('a drop meanwhile leaves no hole in a chat that was still waiting', async () => {
    const chats = await setup();
    server.push('chat.items', item('s1', 6));
    server.drop();
    await vi.advanceTimersByTimeAsync(250);
    await answer('s3');
    await answer('s1');
    await answer('s2');
    expect(asked('chat.since')).toEqual(['s3', 's3', 's1', 's2']);
    expect(server.calls('chat.since').map((c) => (c.params as { seq: number }).seq)).toEqual([
      4, 4, 4, 4,
    ]);
    expect(chats.get('s1')!.items.map((i) => i.id)).toEqual(['s1-5']);
    // Caught up: live events show at once again.
    server.push('chat.items', item('s1', 6));
    await tick();
    expect(chats.get('s1')!.items.map((i) => i.id)).toEqual(['s1-5', 's1-6']);
  });
});

describe('a chat whose open timed out', () => {
  const setup = async () => {
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
    server.handlers['chat.open'] = (p) => ({
      summary: summary((p as { sessionId: string }).sessionId),
      header: {},
      items: [],
      hasMore: false,
      seq: 4,
    });
    const p = client.connect('ws://x:1', 't');
    await tick();
    await p;
    server.silent.add('chat.open');
    chats.sync(['s1', 's2'], ['s1']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(chats.get('s1')!.error).toBe('chat.open timed out');
    server.silent.delete('chat.open');
    return chats;
  };

  it.each([false, true])(
    'retries a timeout opening the peer of the visible tab (switched away: %s)',
    async (switched) => {
      const chats = new ChatsState();
      chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
      let requests = 0;
      server.handlers['chat.open'] = (p) => {
        const { sessionId } = p as { sessionId: string };
        if (sessionId === 'peer' && ++requests === 1) throw new RpcFail('TIMEOUT');
        return {
          summary: {
            ...summary(sessionId),
            agentPair: { peerId: sessionId === 'lead' ? 'peer' : 'lead' },
          },
          header: {},
          items: [],
          hasMore: false,
          seq: 4,
        };
      };
      const p = client.connect('ws://x:1', 't');
      await tick();
      await p;
      chats.sync(['lead'], ['lead']);
      await tick();
      expect(chats.get('peer')!.error).toBe('TIMEOUT');
      if (switched) chats.sync(['lead'], []);
      await vi.advanceTimersByTimeAsync(OPEN_RETRY_MIN_MS);
      if (switched) {
        expect(requests).toBe(1);
        chats.sync(['lead'], ['lead']);
        await tick();
      }
      expect(chats.get('lead')?.peer?.sessionId).toBe('peer');
      expect(chats.get('peer')?.loaded).toBe(true);
      expect(requests).toBe(2);
    },
  );

  it('is opened again by itself while it is on screen', async () => {
    const chats = await setup();
    await vi.advanceTimersByTimeAsync(OPEN_RETRY_MIN_MS);
    expect(chats.get('s1')!.loaded).toBe(true);
    expect(chats.get('s1')!.error).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(server.calls('chat.open')).toHaveLength(2);
  });

  it('waits longer after each try in a row', async () => {
    await setup();
    server.silent.add('chat.open');
    await vi.advanceTimersByTimeAsync(OPEN_RETRY_MIN_MS + 30_000);
    expect(server.calls('chat.open')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(OPEN_RETRY_MIN_MS);
    expect(server.calls('chat.open')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(OPEN_RETRY_MIN_MS);
    expect(server.calls('chat.open')).toHaveLength(3);
  });

  it('in the background is left alone until its tab is shown', async () => {
    const chats = await setup();
    chats.sync(['s1', 's2'], ['s2']);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(chats.get('s1')!.loaded).toBe(false);
    chats.sync(['s1', 's2'], ['s1']);
    await tick();
    expect(chats.get('s1')!.loaded).toBe(true);
  });
});

describe('initial fetch', () => {
  it('lists populate when init ran before the first connect', async () => {
    server.handlers['places.counts'] = () => ({ needsYou: 1, running: 2, all: 3 });
    server.handlers['projects.list'] = () => [];
    server.handlers['sessions.list'] = () => ({ items: [summary('s1')] });
    const places = new PlacesState();
    const sessions = new SessionsState();
    places.init(client);
    sessions.init(client, places);
    await tick();
    const p = client.connect('ws://x:1', 't');
    await tick();
    await p;
    await tick();
    expect(places.counts).toEqual({ needsYou: 1, running: 2, all: 3 });
    expect(sessions.items.map((s) => s.sessionId)).toEqual(['s1']);
  });
});

describe('hello failures', () => {
  it('a hello timeout retries with backoff and is not incompatible', async () => {
    server.silent.add('hello');
    const p = client.connect('ws://x:1', 't');
    await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.status).not.toBe('incompatible');
    server.silent.delete('hello');
    await vi.advanceTimersByTimeAsync(250);
    await p;
    expect(client.status).toBe('open');
    expect(server.sockets.length).toBe(2);
  });

  it('a hello error answer is incompatible', async () => {
    server.handlers['hello'] = () => {
      throw new RpcFail('INCOMPATIBLE');
    };
    const p = client.connect('ws://x:1', 't');
    const assertion = expect(p).rejects.toMatchObject({ code: 'INCOMPATIBLE' });
    await tick();
    await assertion;
    expect(client.status).toBe('incompatible');
  });
});
