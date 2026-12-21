import { PROTOCOL_VERSION, type ChatItem, type ChatSummary } from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestError, ServiceClient } from '../../src/lib/service/client';
import { ChatsState, SEND_RETRY_MS } from '../../src/lib/state/chats.svelte';
import { awayAware } from '../../src/lib/state/scope';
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

let server: FakeServer;
let client: ServiceClient;

beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeServer();
  client = new ServiceClient({ WebSocketImpl: server.Impl });
});
afterEach(() => {
  client.close();
  vi.useRealTimers();
});

const connected = async () => {
  const p = client.connect('ws://127.0.0.1:1', 'tok');
  await vi.advanceTimersByTimeAsync(0);
  await p;
};

describe('ServiceClient', () => {
  it('request resolves matching response id', async () => {
    server.handlers['places.counts'] = () => ({ needsYou: 1, running: 2, all: 3 });
    server.handlers['projects.list'] = () => [];
    await connected();
    // Both prefixes: a pahub service (before v1.3) accepts only the old one (spec v1.3 §9).
    expect(server.protocols[0]).toEqual(['threadgarden.tok', 'pahub.tok']);
    const [a, b] = await Promise.all([
      client.request('places.counts', {}),
      client.request('projects.list', {}),
    ]);
    expect(a).toEqual({ needsYou: 1, running: 2, all: 3 });
    expect(b).toEqual([]);
    expect(client.status).toBe('open');
  });

  it('rejects with the protocol error code', async () => {
    server.handlers['chat.since'] = () => {
      throw new RpcFail('GAP');
    };
    await connected();
    await expect(client.request('chat.since', { sessionId: 's', seq: 1 })).rejects.toMatchObject({
      code: 'GAP',
    });
  });

  it('a method the service lacks: the raw error without a machine name, plain copy with one', async () => {
    await connected();
    await expect(
      client.request('chat.timeline', { sessionId: 's' } as never),
    ).rejects.toMatchObject({ code: 'METHOD_NOT_FOUND', message: 'METHOD_NOT_FOUND' });
    client.close();
    client = new ServiceClient({ WebSocketImpl: server.Impl, machineName: () => 'wobble' });
    await connected();
    const err = await client
      .request('chat.timeline', { sessionId: 's' } as never)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect(err).toMatchObject({
      code: 'METHOD_NOT_FOUND',
      message: 'Not supported on wobble. Update Threadgarden there.',
    });
    // Other errors keep their message.
    server.handlers['chat.since'] = () => {
      throw new RpcFail('GAP', 'gap');
    };
    await expect(client.request('chat.since', { sessionId: 's', seq: 1 })).rejects.toMatchObject({
      message: 'gap',
    });
  });

  it('refuses a request larger than the service accepts, with a clear error, without sending it', async () => {
    const { MAX_REQUEST_BYTES } = await import('@threadgarden/protocol');
    server.handlers['chat.send'] = () => ({ queued: false });
    await connected();
    const data = 'A'.repeat(MAX_REQUEST_BYTES);
    await expect(
      client.request('chat.send', {
        sessionId: 's',
        text: 'look',
        images: [{ mediaType: 'image/png', data }],
      }),
    ).rejects.toMatchObject({ code: 'TOO_LARGE', message: expect.stringMatching(/too large/) });
    expect(server.calls('chat.send')).toHaveLength(0);
    // The connection is unaffected.
    expect(client.status).toBe('open');
    await expect(client.request('chat.send', { sessionId: 's', text: 'ok' })).resolves.toEqual({
      queued: false,
    });
  });

  it('times out unanswered requests after 30 s', async () => {
    server.silent.add('places.counts');
    await connected();
    const p = client.request('places.counts', {});
    const assertion = expect(p).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
  });

  it('rejects pending requests with DISCONNECTED when the socket drops, and while down', async () => {
    server.silent.add('places.counts');
    await connected();
    const p = client.request('places.counts', {});
    const assertion = expect(p).rejects.toBeInstanceOf(RequestError);
    server.drop();
    await assertion;
    await expect(p).rejects.toMatchObject({ code: 'DISCONNECTED' });
    expect(client.status).toBe('reconnecting');
    await expect(client.request('projects.list', {})).rejects.toMatchObject({
      code: 'DISCONNECTED',
    });
  });

  it('delivers events to subscribers until unsubscribed', async () => {
    await connected();
    const seen: unknown[] = [];
    const off = client.on('index.progress', (d) => seen.push(d));
    server.push('index.progress', { done: 1, total: 2 });
    off();
    server.push('index.progress', { done: 2, total: 2 });
    expect(seen).toEqual([{ done: 1, total: 2 }]);
  });

  it('backs off 250 ms doubling up to 5 s while the service is down', async () => {
    await connected();
    server.refuse = true;
    server.drop();
    const attempts = () => server.sockets.length;
    const base = attempts();
    await vi.advanceTimersByTimeAsync(249);
    expect(attempts()).toBe(base);
    await vi.advanceTimersByTimeAsync(1); // 250
    expect(attempts()).toBe(base + 1);
    await vi.advanceTimersByTimeAsync(500); // +500
    expect(attempts()).toBe(base + 2);
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 5000); // 1s, 2s, 4s then capped 5s
    expect(attempts()).toBe(base + 5 + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(attempts()).toBe(base + 7);
  });

  it('onDown hears every drop and failed retry, not a close()', async () => {
    await connected();
    const down = vi.fn();
    client.onDown(down);
    server.refuse = true;
    server.drop();
    expect(down).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250 + 500);
    expect(down).toHaveBeenCalledTimes(3);
    server.refuse = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.status).toBe('open');
    client.close();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(down).toHaveBeenCalledTimes(3);
  });

  it('marks incompatible on protocol mismatch', async () => {
    server.handlers['hello'] = () => ({
      serviceVersion: '9',
      protocolVersion: PROTOCOL_VERSION + 1,
    });
    const p = client.connect('ws://127.0.0.1:1', 'tok');
    const assertion = expect(p).rejects.toMatchObject({ code: 'INCOMPATIBLE' });
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(client.status).toBe('incompatible');
    const before = server.sockets.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.sockets.length).toBe(before); // no reconnect loop
  });

  it('lastHello keeps the hello of a rejected protocol; hello stays empty', async () => {
    server.handlers['hello'] = () => ({
      serviceVersion: '0.9.0',
      protocolVersion: PROTOCOL_VERSION + 1,
    });
    const p = client.connect('ws://127.0.0.1:1', 'tok');
    const assertion = expect(p).rejects.toMatchObject({ code: 'INCOMPATIBLE' });
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(client.hello).toBeNull();
    expect(client.lastHello?.serviceVersion).toBe('0.9.0');
  });

  it('a v1.1 service (protocol 1) is incompatible: the restart screen, never broken lists', async () => {
    // v1.2 added places (active, onHold) and methods a v1.1 service rejects.
    expect(PROTOCOL_VERSION).toBeGreaterThan(1);
    server.handlers['hello'] = () => ({ serviceVersion: '0.1.0', protocolVersion: 1 });
    const p = client.connect('ws://127.0.0.1:1', 'tok');
    const assertion = expect(p).rejects.toMatchObject({ code: 'INCOMPATIBLE' });
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(client.status).toBe('incompatible');
    expect(server.calls('sessions.list')).toHaveLength(0);
  });

  it('a pahub service (protocol 3) is incompatible: restarting it moves its data over', async () => {
    // v1.3 §9: the renamed data dir; the new service migrates pahub's as it starts.
    expect(PROTOCOL_VERSION).toBeGreaterThan(3);
    server.handlers['hello'] = () => ({ serviceVersion: '0.2.0', protocolVersion: 3 });
    const p = client.connect('ws://127.0.0.1:1', 'tok');
    const assertion = expect(p).rejects.toMatchObject({ code: 'INCOMPATIBLE' });
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(client.status).toBe('incompatible');
  });

  it('reconnects and resyncs after reconnect without duplicates', async () => {
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
    server.handlers['chat.open'] = () => ({
      summary: summary('s1'),
      header: {},
      items: [text('a', 'one')],
      hasMore: false,
      seq: 3,
    });
    await connected();
    await chats.open('s1');
    server.push('chat.items', { sessionId: 's1', seq: 4, items: [text('b', 'two')] });
    await vi.advanceTimersByTimeAsync(0);
    expect(chats.get('s1')?.seq).toBe(4);

    server.handlers['chat.since'] = () => ({
      // seq 4 was already seen (broadcast at the same time); 5 is new; 'b' is replaced.
      events: [
        { sessionId: 's1', seq: 4, items: [text('b', 'two')] },
        { sessionId: 's1', seq: 5, items: [text('b', 'two!'), text('c', 'three')], replace: true },
      ],
      seq: 5,
    });
    server.drop();
    await vi.advanceTimersByTimeAsync(250);

    expect(client.status).toBe('open');
    expect(server.calls('hello')).toHaveLength(2);
    expect(server.calls('chat.since').map((c) => c.params)).toEqual([{ sessionId: 's1', seq: 4 }]);
    const chat = chats.get('s1')!;
    expect(chat.items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect((chat.items[1] as { markdown: string }).markdown).toBe('two!');
    expect(chat.seq).toBe(5);
    expect(server.calls('chat.open')).toHaveLength(1);
  });

  it('a replayed chat.tasks event advances the seq without touching the chat status', async () => {
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
    server.handlers['chat.open'] = () => ({
      summary: summary('s1'),
      header: {},
      items: [text('a', 'one')],
      hasMore: false,
      seq: 3,
      tasks: [],
    });
    await connected();
    await chats.open('s1');
    const status = chats.get('s1')!.status;
    server.handlers['chat.since'] = () => ({
      events: [
        {
          sessionId: 's1',
          seq: 4,
          tasks: [
            {
              taskId: 'b1',
              kind: 'shell',
              description: 'npm run dev',
              status: 'running',
              startedAt: 1,
            },
          ],
        },
      ],
      seq: 4,
    });
    server.drop();
    await vi.advanceTimersByTimeAsync(250);
    const chat = chats.get('s1')!;
    expect(chat.seq).toBe(4);
    expect(chat.status).toBe(status);
    expect(chat.items.map((i) => i.id)).toEqual(['a']);
  });

  it('falls back to chat.open when chat.since reports GAP', async () => {
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
    let opens = 0;
    server.handlers['chat.open'] = () => ({
      summary: summary('s1'),
      header: {},
      items: [text('fresh', String(++opens))],
      hasMore: false,
      seq: opens * 100,
    });
    await connected();
    await chats.open('s1');
    server.handlers['chat.since'] = () => {
      throw new RpcFail('GAP');
    };
    server.drop();
    await vi.advanceTimersByTimeAsync(250);
    expect(server.calls('chat.open')).toHaveLength(2);
    expect(chats.get('s1')?.seq).toBe(200);
    expect(chats.get('s1')?.items.map((i) => i.id)).toEqual(['fresh']);
  });

  it('onClose stop ends reconnecting; retry keeps the backoff; hello is kept', async () => {
    const codes: number[] = [];
    const c = new ServiceClient({
      WebSocketImpl: server.Impl,
      acceptProtocol: (v) => v === PROTOCOL_VERSION || v === 4,
      onClose: (code) => {
        codes.push(code);
        return code === 4409 ? 'stop' : 'retry';
      },
    });
    server.handlers.hello = () => ({ serviceVersion: 'x', protocolVersion: 4 });
    const p = c.connect('ws://127.0.0.1:1', 'tok');
    await vi.advanceTimersByTimeAsync(0);
    await p;
    expect(c.hello?.protocolVersion).toBe(4);
    server.drop(4502);
    await vi.advanceTimersByTimeAsync(300);
    expect(c.status).toBe('open');
    server.drop(4409);
    const sockets = server.sockets.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(codes).toEqual([4502, 4409]);
    expect(server.sockets).toHaveLength(sockets);
    c.close();
  });

  it('dropGraceMs: a drop that reconnects within the grace never leaves open, and resyncs', async () => {
    const c = new ServiceClient({ WebSocketImpl: server.Impl, dropGraceMs: 5_000 });
    const statuses: string[] = [];
    const reconnects = vi.fn();
    c.onStatus((s) => statuses.push(s));
    c.onReconnect(reconnects);
    const p = c.connect('ws://127.0.0.1:1', 'tok');
    await vi.advanceTimersByTimeAsync(0);
    await p;
    statuses.length = 0;
    server.drop(4502);
    // Down for now: still open to its listeners, but nothing can be asked.
    expect(c.status).toBe('open');
    await expect(c.request('projects.list', {})).rejects.toMatchObject({ code: 'DISCONNECTED' });
    await vi.advanceTimersByTimeAsync(250);
    expect(statuses).toEqual([]);
    expect(reconnects).toHaveBeenCalledOnce();
    server.handlers['projects.list'] = () => [];
    await expect(c.request('projects.list', {})).resolves.toEqual([]);
    // The grace that began at the drop has no effect once it is back.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(statuses).toEqual([]);
    c.close();
  });

  it('dropGraceMs: a drop that outlasts the grace reports reconnecting at its end', async () => {
    const c = new ServiceClient({ WebSocketImpl: server.Impl, dropGraceMs: 5_000 });
    const statuses: string[] = [];
    c.onStatus((s) => statuses.push(s));
    const p = c.connect('ws://127.0.0.1:1', 'tok');
    await vi.advanceTimersByTimeAsync(0);
    await p;
    statuses.length = 0;
    server.refuse = true;
    server.drop(4502);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(statuses).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(statuses).toEqual(['reconnecting']);
    server.refuse = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(statuses).toEqual(['reconnecting', 'open']);
    // close() during a grace ends it at once.
    statuses.length = 0;
    server.drop(4502);
    c.close();
    expect(statuses).toEqual(['closed']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(statuses).toEqual(['closed']);
  });

  it('a send whose answer a drop lost is asked again with its id once back: it goes once', async () => {
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
    await connected();
    server.silent.add('chat.send');
    const sent = chats.send('s1', 'hello');
    await vi.advanceTimersByTimeAsync(0);
    expect(server.calls('chat.send')).toHaveLength(1);
    // It arrived, but the link dropped before the answer came back.
    server.silent.delete('chat.send');
    server.handlers['chat.send'] = () => ({ queued: true });
    server.drop();
    await vi.advanceTimersByTimeAsync(250);
    await expect(sent).resolves.toBe(true);
    const [first, again] = server.calls('chat.send').map((c) => c.params as { messageId?: string });
    expect(first!.messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(again).toEqual(first);
  });

  it('a send that timed out is asked again with the same id', async () => {
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
    await connected();
    server.silent.add('chat.send');
    const sent = chats.send('s1', 'hello');
    await vi.advanceTimersByTimeAsync(29_000);
    server.silent.delete('chat.send');
    server.handlers['chat.send'] = () => ({ queued: false });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(sent).resolves.toBe(false);
    const ids = server.calls('chat.send').map((c) => (c.params as { messageId: string }).messageId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
  });

  it('a send gives up with the error while the service stays gone, and other errors are not retried', async () => {
    const chats = new ChatsState();
    chats.init(client, { schedule: (cb) => queueMicrotask(cb) });
    await connected();
    server.silent.add('chat.send');
    const sent = chats.send('s1', 'hello');
    const failed = expect(sent).rejects.toMatchObject({ code: 'DISCONNECTED' });
    await vi.advanceTimersByTimeAsync(0);
    server.refuse = true;
    server.drop();
    await vi.advanceTimersByTimeAsync(SEND_RETRY_MS);
    await failed;
    expect(server.calls('chat.send')).toHaveLength(1);
    server.refuse = false;
    server.silent.delete('chat.send');
    await vi.advanceTimersByTimeAsync(5_000);
    server.handlers['chat.send'] = () => {
      throw new RpcFail('RESUME_BLOCKED');
    };
    await expect(chats.send('s1', 'again')).rejects.toMatchObject({ code: 'RESUME_BLOCKED' });
    expect(server.calls('chat.send')).toHaveLength(2);
  });

  it('acceptHello false closes before open: no open listeners, no retry', async () => {
    const statuses: string[] = [];
    const opened = vi.fn();
    const c = new ServiceClient({ WebSocketImpl: server.Impl, acceptHello: () => false });
    c.onStatus((s) => statuses.push(s));
    c.onOpen(opened);
    const failed = c.connect('ws://127.0.0.1:1', 'tok').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(await failed).toMatchObject({ code: 'DISCONNECTED' });
    expect(c.status).toBe('closed');
    expect(c.hello).toBeNull();
    expect(statuses).not.toContain('open');
    expect(opened).not.toHaveBeenCalled();
    const sockets = server.sockets.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(server.sockets).toHaveLength(sockets);
  });
});

// A link within its drop grace still reads `open`, but asks nothing: a send
// refused then never left, and must not wait as one whose answer was lost.
describe('sends during a drop grace', () => {
  let graced: ServiceClient;
  beforeEach(async () => {
    graced = new ServiceClient({ WebSocketImpl: server.Impl, dropGraceMs: 5_000 });
    const p = graced.connect('ws://127.0.0.1:1', 'tok');
    await vi.advanceTimersByTimeAsync(0);
    await p;
  });
  afterEach(() => graced.close());

  it('a send refused before it left goes once the link is back within the grace', async () => {
    const chats = new ChatsState();
    chats.init(graced, { schedule: (cb) => queueMicrotask(cb) });
    server.handlers['chat.send'] = () => ({ queued: false });
    server.refuse = true;
    server.drop();
    expect(graced.status).toBe('open');
    const sent = chats.send('s1', 'hello');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.calls('chat.send')).toHaveLength(0);
    server.refuse = false;
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(sent).resolves.toBe(false);
    expect(server.calls('chat.send')).toHaveLength(1);
  });

  it('a send refused before it left fails when the grace runs out, not after SEND_RETRY_MS', async () => {
    const chats = new ChatsState();
    chats.init(graced, { schedule: (cb) => queueMicrotask(cb) });
    server.refuse = true;
    server.drop();
    let error: unknown;
    chats.send('s1', 'hello').catch((err: unknown) => (error = err));
    await vi.advanceTimersByTimeAsync(4_900);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(error).toMatchObject({ code: 'DISCONNECTED' });
    expect(server.calls('chat.send')).toHaveLength(0);
  });

  it("a send refused before it left goes to an away machine's queue when the grace runs out", async () => {
    const copy = { request: vi.fn(async () => ({ queued: false })) };
    const chats = new ChatsState();
    chats.init(awayAware(graced, copy as never), { schedule: (cb) => queueMicrotask(cb) });
    server.refuse = true;
    server.drop();
    const sent = chats.send('s1', 'hello');
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(sent).resolves.toBe(false);
    expect(copy.request).toHaveBeenCalledOnce();
    expect(copy.request).toHaveBeenCalledWith(
      'chat.send',
      expect.objectContaining({ sessionId: 's1', text: 'hello' }),
    );
    expect(server.calls('chat.send')).toHaveLength(0);
  });

  it('a send whose answer was lost waits past the grace and goes again with its id once back', async () => {
    const copy = { request: vi.fn(async () => ({ queued: false })) };
    const chats = new ChatsState();
    chats.init(awayAware(graced, copy as never), { schedule: (cb) => queueMicrotask(cb) });
    server.silent.add('chat.send');
    const sent = chats.send('s1', 'hello');
    await vi.advanceTimersByTimeAsync(0);
    server.refuse = true;
    server.drop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(graced.status).toBe('reconnecting');
    // It may have arrived: never queued again under another id.
    expect(copy.request).not.toHaveBeenCalled();
    server.silent.delete('chat.send');
    server.handlers['chat.send'] = () => ({ queued: true });
    server.refuse = false;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(sent).resolves.toBe(true);
    const ids = server.calls('chat.send').map((c) => (c.params as { messageId: string }).messageId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
  });

  it('a send whose answer was lost gives up at once when its link is closed', async () => {
    const chats = new ChatsState();
    chats.init(graced, { schedule: (cb) => queueMicrotask(cb) });
    server.silent.add('chat.send');
    let error: unknown;
    chats.send('s1', 'hello').catch((err: unknown) => (error = err));
    await vi.advanceTimersByTimeAsync(0);
    server.refuse = true;
    server.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(error).toBeUndefined();
    graced.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(error).toMatchObject({ code: 'DISCONNECTED' });
  });
});
