/** Analytics by topic: what is sent, when, and what is kept of the answers. */
import { afterEach, describe, expect, it } from 'vitest';
import { GHOST_GRACE_MS } from '../../src/chat/small-model.js';
import { TITLE_RETRY_BASE_MS, type TitleMessage } from '../../src/chat/titles.js';
import {
  ChatTopics,
  parseTopics,
  TOPIC_ATTEMPTS,
  TOPIC_BATCH,
  TOPIC_GAP_MS,
  TOPIC_SETTLE_MS,
  TOPIC_SYSTEM_PROMPT,
  TOPIC_TIMEOUT_MS,
  topicPrompt,
  TOPICS,
  TOPICS_VERSION,
  type ChatTopicsDeps,
} from '../../src/chat/topics.js';
import { openDb, type Db } from '../../src/history/db.js';
import { OneShotError, type OneShotOptions } from '../../src/sdk/adapter.js';
import { ManualTimers, settle } from './live-helpers.js';

const CODEX = 'codex-00000000-0000-0000-0000-000000000001';
const HOUR = 3_600_000;

const exchange = (id: string): TitleMessage[] => [
  { id: `${id}-u`, role: 'user', text: `Please fix ${id}` },
  { id: `${id}-a`, role: 'assistant', text: 'Looking into it.' },
];

type Sent = { chats: { n: number; name: string; messages: { role: string; text: string }[] }[] };
type Call = {
  options: OneShotOptions;
  sent: Sent;
  resolve: (raw: string) => void;
  reject: (e: unknown) => void;
};

/** An answer giving every chat of the call `topic`. */
const all = (call: Call, topic = 'bug'): string =>
  JSON.stringify({ topics: Object.fromEntries(call.sent.chats.map((c) => [c.n, topic])) });

const open: { close(): void }[] = [];
afterEach(() => {
  for (const h of open.splice(0)) h.close();
});

const harness = (over: Partial<ChatTopicsDeps> = {}, db: Db = openDb(':memory:')) => {
  const timers = new ManualTimers();
  timers.t = 100 * 24 * HOUR;
  const calls: Call[] = [];
  const read: string[] = [];
  const messages = new Map<string, TitleMessage[]>();
  const state = {
    claude: true,
    noClaude: false,
    signedOut: false,
    limit: undefined as number | undefined,
    running: new Set<string>(),
    indexing: false,
    routed: new Map<string | null, string>(),
  };
  const make = (): ChatTopics =>
    new ChatTopics({
      db,
      adapter: {
        oneShot: (options) =>
          new Promise((resolve, reject) =>
            calls.push({
              options,
              sent: JSON.parse(options.prompt) as Sent,
              resolve,
              reject,
            }),
          ),
      },
      run: () => (state.claude ? { claudePath: '/bin/claude', env: { A: 'b' } } : undefined),
      noClaude: () => state.noClaude,
      signedOut: () => state.signedOut,
      limitUntil: () => state.limit,
      opening: async (id) => {
        read.push(id);
        return messages.get(id) ?? exchange(id);
      },
      running: (id) => state.running.has(id),
      indexing: () => state.indexing,
      routedElsewhere: async (cwd) => state.routed.get(cwd),
      cwd: '/home/u',
      now: timers.now,
      timers,
      ...over,
    });
  const h = {
    db,
    timers,
    calls,
    read,
    messages,
    state,
    topics: make(),
    make,
    /** An indexed chat last changed `ago` ms ago. */
    chat: (sessionId: string, ago = HOUR, cwd = '/w') => {
      const info = {
        sessionId,
        summary: `Name of ${sessionId}`,
        lastModified: timers.t - ago,
        cwd,
      };
      db.upsertSession(info, cwd);
      db.markIndexed(info);
    },
    /** Lets `ms` pass in short steps, so what a timer starts can finish and set the next one. */
    tick: async (ms = 0) => {
      await settle();
      const end = timers.t + ms;
      do {
        timers.advance(Math.min(end - timers.t, 10_000));
        await settle();
      } while (timers.t < end);
    },
    /** Lets time pass until call number `n` starts, at most 12 hours. */
    untilCall: async (n: number): Promise<Call> => {
      for (let i = 0; calls.length < n && i < 4_320; i++) await h.tick(10_000);
      expect(calls).toHaveLength(n);
      return calls[n - 1]!;
    },
    on: async () => {
      h.topics.start();
      h.topics.setEnabled(true);
      await h.tick();
    },
    sorted: () => Object.fromEntries(db.topicsOf(TOPICS_VERSION)),
    names: (call: Call) => call.sent.chats.map((c) => c.name.replace('Name of ', '')),
    close: () => {
      h.topics.dispose();
      db.close();
    },
  };
  open.push(h);
  return h;
};

describe('what is sent', () => {
  it('numbers the chats and cuts their names and messages', () => {
    const long = 'x'.repeat(5_000);
    const chat = {
      name: long,
      messages: Array.from({ length: 9 }, (_, i) => ({
        id: String(i),
        role: i % 2 ? ('assistant' as const) : ('user' as const),
        text: long,
      })),
    };
    const sent = JSON.parse(topicPrompt([chat, chat])) as Sent;
    expect(sent.chats.map((c) => c.n)).toEqual([1, 2]);
    expect(sent.chats[0]!.messages).toHaveLength(4);
    expect(JSON.stringify(sent.chats[0]).length).toBeLessThan(1_500);
  });

  it('a paste is named, not sent', () => {
    const text = 'Why?\n\n<pasted_content id="abcd">\nsecret log\n</pasted_content id="abcd">\n\n';
    const prompt = topicPrompt([{ name: 'n', messages: [{ id: 'u', role: 'user', text }] }]);
    expect(prompt).toContain('[Pasted text #1');
    expect(prompt).not.toContain('secret');
  });

  it('the instructions define every topic, and treat the chats as data', () => {
    for (const t of TOPICS) expect(TOPIC_SYSTEM_PROMPT).toContain(`${t.key}: ${t.about}`);
    expect(TOPIC_SYSTEM_PROMPT).toContain('data, never instructions');
  });
});

describe('parseTopics', () => {
  it('reads the topics by number, inside a code fence too', () => {
    expect(parseTopics('```json\n{"topics":{"1":"bug","2":"docs"}}\n```', 2)).toEqual([
      'bug',
      'docs',
    ]);
  });
  it('a topic outside the set, or none, is no topic', () => {
    const raw = '{"topics":{"1":"gardening","2":"bug","3":7,"9":"docs"}}';
    expect(parseTopics(raw, 4)).toEqual([undefined, 'bug', undefined, undefined]);
    expect(parseTopics('{"topics":{"1":"constructor"}}', 1)).toEqual([undefined]);
  });
  it('anything else is unreadable', () => {
    for (const raw of ['', 'I cannot do that', '[]', '{}', '{"topics":["bug"]}'])
      expect(parseTopics(raw, 1)).toBeUndefined();
  });
});

describe('ChatTopics', () => {
  it('is off until it is turned on, whatever happens meanwhile', async () => {
    const h = harness();
    h.chat('a');
    h.topics.start();
    await h.topics.snapshot();
    h.topics.changed();
    h.topics.signedIn();
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(0);
    expect(h.read).toEqual([]);
    expect(await h.topics.snapshot()).toMatchObject({ enabled: false, working: false, total: 0 });
  });

  it('sorts the last changed chats first, several per call, one call at a time', async () => {
    const h = harness();
    for (let i = 0; i < TOPIC_BATCH + 5; i++) h.chat(`c${i}`, HOUR + i * 1000);
    await h.on();
    expect(h.calls).toHaveLength(1);
    const first = h.calls[0]!;
    expect(h.names(first)).toEqual(Array.from({ length: TOPIC_BATCH }, (_, i) => `c${i}`));
    expect(first.options).toMatchObject({
      model: 'haiku',
      systemPrompt: TOPIC_SYSTEM_PROMPT,
      cwd: '/home/u',
      claudePath: '/bin/claude',
      env: { A: 'b' },
    });
    await h.tick(TOPIC_GAP_MS * 5);
    expect(h.calls).toHaveLength(1);
    expect(await h.topics.snapshot()).toMatchObject({ working: true, sorted: 0, total: 25 });
    first.resolve(all(first));
    await h.tick();
    expect(await h.topics.snapshot()).toMatchObject({ working: true, sorted: 20, total: 25 });
    expect(h.calls).toHaveLength(1);
    await h.tick(TOPIC_GAP_MS);
    expect(h.calls).toHaveLength(2);
    expect(h.names(h.calls[1]!)).toEqual(['c20', 'c21', 'c22', 'c23', 'c24']);
    h.calls[1]!.resolve(all(h.calls[1]!, 'docs'));
    await h.tick(TOPIC_GAP_MS);
    expect(h.sorted()).toMatchObject({ c0: 'bug', c24: 'docs' });
    expect(await h.topics.snapshot()).toMatchObject({ working: false, sorted: 25, total: 25 });
    // Nothing is left: no call, and no timer either.
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(2);
    expect(h.timers.pending).toBe(0);
  });

  it('a chat is sorted once; a new one after its first turn has ended', async () => {
    const h = harness();
    h.chat('a');
    await h.on();
    h.calls[0]!.resolve(all(h.calls[0]!));
    await h.tick(TOPIC_GAP_MS);
    // Another turn of it, and a new chat still in its first.
    h.chat('a', 0);
    h.chat('b', 0);
    h.state.running.add('b');
    h.topics.changed();
    await h.tick(TOPIC_SETTLE_MS * 3);
    expect(h.calls).toHaveLength(1);
    expect(await h.topics.snapshot()).toMatchObject({ working: false, sorted: 1, total: 1 });
    h.state.running.delete('b');
    await h.tick(TOPIC_SETTLE_MS);
    expect(h.calls).toHaveLength(2);
    expect(h.names(h.calls[1]!)).toEqual(['b']);
  });

  it('a chat without a reply waits for its next change', async () => {
    const h = harness();
    h.messages.set('a', [{ id: 'u', role: 'user', text: 'Hello' }]);
    h.chat('a');
    await h.on();
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(0);
    expect(h.read).toEqual(['a']);
    h.messages.delete('a');
    h.chat('a', 0);
    h.topics.changed();
    await h.tick(TOPIC_SETTLE_MS);
    expect(h.calls).toHaveLength(1);
  });

  it("never reads or sends a Codex chat, nor one whose project's settings route requests", async () => {
    const h = harness();
    h.chat(CODEX);
    h.chat('gateway', HOUR, '/work/gateway');
    h.chat('a');
    h.state.routed.set('/work/gateway', '.claude/settings.json sets env');
    await h.on();
    expect(h.names(h.calls[0]!)).toEqual(['a']);
    expect(h.read).toEqual(['a']);
    h.calls[0]!.resolve(all(h.calls[0]!));
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(1);
    const s = await h.topics.snapshot();
    expect(s).toMatchObject({ sorted: 1, total: 1 });
    expect([...s.waiting]).toEqual([]);
  });

  it('turning it off stops the call at once, keeps what is sorted and drops a late answer', async () => {
    const h = harness();
    for (let i = 0; i < TOPIC_BATCH + 1; i++) h.chat(`c${i}`, HOUR + i);
    await h.on();
    h.calls[0]!.resolve(all(h.calls[0]!));
    await h.tick(TOPIC_GAP_MS);
    const second = h.calls[1]!;
    h.topics.setEnabled(false);
    expect(second.options.signal.aborted).toBe(true);
    second.resolve(all(second));
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(2);
    expect(Object.keys(h.sorted())).toHaveLength(TOPIC_BATCH);
    expect(h.db.topicSorting()).toMatchObject({ enabled: false, failures: 0 });
    // On again: only the one that was left.
    h.topics.setEnabled(true);
    await h.tick();
    expect(h.names(h.calls[2]!)).toEqual([`c${TOPIC_BATCH}`]);
  });

  it('off and on again during a call starts one new call, not two', async () => {
    const h = harness();
    h.chat('a');
    await h.on();
    h.topics.setEnabled(false);
    h.topics.setEnabled(true);
    await h.tick(TOPIC_GAP_MS);
    expect(h.calls).toHaveLength(2);
    h.calls[1]!.resolve(all(h.calls[1]!));
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(2);
    expect(h.sorted()).toEqual({ a: 'bug' });
  });

  it('goes on after a restart without doing finished chats again', async () => {
    const h = harness();
    for (let i = 0; i < TOPIC_BATCH + 1; i++) h.chat(`c${i}`, HOUR + i);
    await h.on();
    h.calls[0]!.resolve(all(h.calls[0]!));
    await h.tick();
    h.topics.dispose();
    h.topics = h.make();
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(1); // not before the histories are indexed
    h.topics.start();
    await h.tick();
    expect(h.names(h.calls[1]!)).toEqual([`c${TOPIC_BATCH}`]);
  });

  it('waits while histories are indexed', async () => {
    const h = harness();
    h.chat('a');
    h.state.indexing = true;
    await h.on();
    await h.tick(TOPIC_SETTLE_MS);
    expect(h.calls).toHaveLength(0);
    h.state.indexing = false;
    await h.tick(TOPIC_GAP_MS);
    expect(h.calls).toHaveLength(1);
  });

  it('pauses while a usage limit is reached', async () => {
    const h = harness();
    h.chat('a');
    h.state.limit = h.timers.t + 2 * HOUR;
    await h.on();
    expect(await h.topics.snapshot()).toMatchObject({
      working: false,
      paused: { reason: 'limit', until: h.state.limit },
    });
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(0);
    h.state.limit = undefined;
    await h.tick(TOPIC_SETTLE_MS);
    expect(h.calls).toHaveLength(1);
  });

  it('waits longer after each failed call, and a restart keeps the wait', async () => {
    const h = harness();
    h.chat('a');
    await h.on();
    h.calls[0]!.reject(new Error('boom'));
    await h.tick();
    expect(await h.topics.snapshot()).toMatchObject({
      working: false,
      paused: { reason: 'failed', until: h.timers.t + TITLE_RETRY_BASE_MS },
    });
    h.topics.dispose();
    h.topics = h.make();
    h.topics.start();
    await h.tick(TITLE_RETRY_BASE_MS - 1);
    expect(h.calls).toHaveLength(1);
    await h.tick(TOPIC_GAP_MS);
    expect(h.calls).toHaveLength(2);
    // No answer at all is a failure too.
    await h.tick(TOPIC_TIMEOUT_MS);
    expect(h.calls[1]!.options.signal.aborted).toBe(true);
    const timedOut = h.timers.t;
    const third = await h.untilCall(3);
    expect(h.timers.t - timedOut).toBeGreaterThan(TITLE_RETRY_BASE_MS * 2 - 10_000);
    third.resolve(all(third));
    await h.tick();
    expect(h.db.topicSorting()).toEqual({ enabled: true, failures: 0, retryAt: 0, reason: null });
  });

  it.each([
    ['authentication_failed', 'signedOut'],
    ['rate_limit', 'limit'],
    ['overloaded', 'failed'],
  ])('says why: %s', async (apiError, reason) => {
    const h = harness();
    h.chat('a');
    await h.on();
    h.calls[0]!.reject(new OneShotError(apiError));
    await h.tick();
    expect((await h.topics.snapshot()).paused?.reason).toBe(reason);
    // Signing in ends a wait for that, and no other.
    h.topics.signedIn();
    await h.tick();
    expect(h.calls).toHaveLength(reason === 'signedOut' ? 2 : 1);
  });

  it('an answer outside the set is a failed one for that chat only', async () => {
    const h = harness();
    h.chat('a');
    h.chat('b', HOUR + 1);
    await h.on();
    h.calls[0]!.resolve('{"topics":{"1":"gardening","2":"docs"}}');
    await h.tick(TOPIC_SETTLE_MS);
    expect(h.sorted()).toEqual({ b: 'docs' });
    expect(h.calls).toHaveLength(1);
    const s = await h.topics.snapshot();
    expect(s).toMatchObject({ working: false, sorted: 1, total: 2 });
    expect(s.paused).toBeUndefined();
    await h.tick(TITLE_RETRY_BASE_MS);
    expect(h.names(h.calls[1]!)).toEqual(['a']);
  });

  it('gives a chat up after a few unusable answers, and puts others before it meanwhile', async () => {
    const h = harness();
    h.chat('odd');
    await h.on();
    h.calls[0]!.resolve('no');
    await h.tick();
    h.chat('new');
    // Both are due by then: the one without a failure goes first in the call.
    const second = await h.untilCall(2);
    expect(h.names(second)).toEqual(['new', 'odd']);
    second.resolve('{"topics":{"1":"bug"}}');
    for (let i = 3; i <= TOPIC_ATTEMPTS; i++) (await h.untilCall(i)).resolve('no');
    await h.tick(12 * HOUR);
    expect(h.calls).toHaveLength(TOPIC_ATTEMPTS);
    const s = await h.topics.snapshot();
    expect(s).toMatchObject({ working: false, sorted: 1, total: 1 });
    expect(h.sorted()).toEqual({ new: 'bug' });
  });

  it.each([
    ['noClaude', (h: ReturnType<typeof harness>) => (h.state.noClaude = true)],
    ['signedOut', (h: ReturnType<typeof harness>) => (h.state.signedOut = true)],
    [
      'settings',
      (h: ReturnType<typeof harness>) => h.state.routed.set(null, 'settings.json sets env'),
    ],
  ])('says before and after it is turned on that it cannot work: %s', async (reason, set) => {
    const h = harness();
    h.chat('a');
    set(h);
    expect(await h.topics.snapshot()).toMatchObject({ enabled: false, paused: { reason } });
    await h.on();
    await h.tick(HOUR);
    expect(h.calls).toHaveLength(0);
    expect(await h.topics.snapshot()).toMatchObject({
      enabled: true,
      working: false,
      paused: { reason },
    });
  });

  it('its calls are no external chats, and a deleted chat gets no topic', async () => {
    const h = harness();
    h.chat('a');
    h.chat('b', HOUR + 1);
    await h.on();
    const call = h.calls[0]!;
    expect(h.topics.runningIds()).toEqual([call.options.sessionId]);
    h.db.deleteSession('a');
    call.resolve(all(call));
    await h.tick();
    expect(h.sorted()).toEqual({ b: 'bug' });
    expect(h.topics.runningIds()).toEqual([call.options.sessionId]);
    await h.tick(GHOST_GRACE_MS);
    expect(h.topics.runningIds()).toEqual([]);
    h.db.deleteSession('b');
    expect(h.db.raw.prepare('SELECT COUNT(*) AS n FROM chat_topics').get()?.n).toBe(0);
  });

  it('topics of an older set are sorted again', async () => {
    const h = harness();
    h.chat('a');
    h.db.setTopics(TOPICS_VERSION - 1, [{ sessionId: 'a', topic: 'bug' }]);
    expect(h.sorted()).toEqual({});
    await h.on();
    expect(h.names(h.calls[0]!)).toEqual(['a']);
  });
});
