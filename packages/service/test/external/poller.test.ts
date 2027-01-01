import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventMsg } from '@threadgarden/protocol';
import {
  CODEX_POLL_MS,
  ExternalPoller,
  parseAgents,
  POLL_VISIBLE_MS,
} from '../../src/external/poller.js';

const SAMPLE = [
  {
    id: '979fd9f6',
    cwd: 'C:\\w\\fe',
    kind: 'background',
    startedAt: 1786981960082,
    sessionId: '979fd9f6-4f60',
    name: 'Add buttons',
    state: 'blocked',
  },
  {
    pid: 9736,
    cwd: 'C:\\w\\sts',
    kind: 'interactive',
    startedAt: 1793317678086,
    sessionId: '525ce1a7',
    name: 'sts-4f',
    status: 'busy',
  },
  {
    pid: 5,
    cwd: '/x',
    kind: 'interactive',
    startedAt: 3,
    status: 'waiting',
    waitingFor: 'permission prompt',
    futureField: { nested: true },
  },
];

const make = (run: (args: string[]) => Promise<string>, own: string[] = []) => {
  const events: EventMsg[] = [];
  const poller = new ExternalPoller(
    run,
    () => new Set(own),
    (e) => events.push(e),
  );
  return { poller, events };
};

afterEach(() => vi.useRealTimers());

describe('independent provider discovery', () => {
  it('looks once at both without touching the polled list, and says which could not tell', async () => {
    let fails = false;
    const poller = new ExternalPoller(
      async () => {
        if (fails) throw new Error('Claude unavailable');
        return JSON.stringify(SAMPLE);
      },
      () => new Set(['525ce1a7']),
      () => {},
      { enabled: () => false, codex: async () => [] },
    );
    const found = await poller.look();
    expect(found.list.map((e) => e.cwd)).toEqual(['C:\\w\\fe', '/x']);
    expect(found.available).toEqual({ claude: true, codex: true });
    expect(poller.snapshot()).toEqual([]);
    fails = true;
    expect(await poller.look()).toEqual({ list: [], available: { claude: false, codex: true } });
  });

  it('keeps Claude results when Codex is unavailable and vice versa', async () => {
    let claudeFails = false;
    let codexFails = true;
    const poller = new ExternalPoller(
      async () => {
        if (claudeFails) throw new Error('Claude unavailable');
        return JSON.stringify(SAMPLE);
      },
      () => new Set(['codex-owned']),
      () => {},
      {
        codexEnabled: () => true,
        codex: async () => {
          if (codexFails) throw new Error('Codex unavailable');
          return ['codex-external', 'codex-owned'].map((sessionId) => ({
            sessionId,
            kind: 'codex',
            cwd: '/repo',
            startedAt: 1,
            status: 'busy',
            raw: {},
          }));
        },
      },
    );
    expect(await poller.current('claude')).toHaveLength(3);
    expect(await poller.current('codex')).toBeNull();
    claudeFails = true;
    codexFails = false;
    expect(await poller.current('claude')).toBeNull();
    expect(await poller.current('codex')).toMatchObject([{ sessionId: 'codex-external' }]);
  });
});

describe("Codex's runtime cadence", () => {
  it('asks Codex at most every CODEX_POLL_MS between polls, but always on demand', async () => {
    let now = 1_000_000;
    const codex = vi.fn(async () => [
      { sessionId: 'codex-x', kind: 'codex', cwd: '/r', startedAt: 1, status: 'busy', raw: {} },
    ]);
    const run = vi.fn(async () => '[]');
    const poller = new ExternalPoller(
      run,
      () => new Set(),
      () => {},
      { codexEnabled: () => true, codex, now: () => now },
    );
    await poller.refresh();
    expect(codex).toHaveBeenCalledTimes(1);
    for (const step of [POLL_VISIBLE_MS, POLL_VISIBLE_MS, POLL_VISIBLE_MS]) {
      now += step;
      await poller.refresh();
    }
    // Claude's own list keeps its cadence; Codex's is reused, sessions and all.
    expect(run).toHaveBeenCalledTimes(4);
    expect(codex).toHaveBeenCalledTimes(1);
    expect(poller.snapshot()).toMatchObject([{ sessionId: 'codex-x' }]);
    expect(poller.providerAvailable('codex')).toBe(true);
    now += CODEX_POLL_MS;
    await poller.refresh();
    expect(codex).toHaveBeenCalledTimes(2);
    // A resume check or Stop must see the runtime as it is now.
    expect(await poller.current('codex')).toMatchObject([{ sessionId: 'codex-x' }]);
    expect(codex).toHaveBeenCalledTimes(3);
  });

  it('forgets Codex sessions once Codex polling is switched off', async () => {
    let codexOn = true;
    const poller = new ExternalPoller(
      async () => '[]',
      () => new Set(),
      () => {},
      {
        codexEnabled: () => codexOn,
        codex: async () => [
          { sessionId: 'codex-x', kind: 'codex', cwd: '/r', startedAt: 1, raw: {} },
        ],
      },
    );
    await poller.refresh();
    expect(poller.snapshot()).toHaveLength(1);
    codexOn = false;
    await poller.refresh();
    expect(poller.snapshot()).toEqual([]);
    expect(poller.providerAvailable('codex')).toBe(false);
  });
});

describe('parseAgents', () => {
  it('parses claude agents output with unknown fields', () => {
    const list = parseAgents(JSON.stringify(SAMPLE));
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({
      shortId: '979fd9f6',
      sessionId: '979fd9f6-4f60',
      cwd: 'C:\\w\\fe',
      kind: 'background',
      state: 'blocked',
      name: 'Add buttons',
    });
    expect(list[0]!.pid).toBeUndefined();
    expect(list[1]).toMatchObject({ pid: 9736, status: 'busy' });
    expect(list[2]).toMatchObject({ waitingFor: 'permission prompt' });
    expect(list[2]!.raw).toMatchObject({ futureField: { nested: true } });
  });

  it('is lenient about wrong types and missing fields', () => {
    const [e] = parseAgents(JSON.stringify([{ pid: '12', cwd: 5, state: 3, kind: 'x' }]));
    expect(e).toMatchObject({ kind: 'x', cwd: '' });
    expect(e!.pid).toBeUndefined();
    expect(e!.state).toBeUndefined();
    expect(e!.raw).toMatchObject({ pid: '12' });
  });

  it('throws on output that is not a JSON array', () => {
    expect(() => parseAgents('not json')).toThrow();
    expect(() => parseAgents('{"a":1}')).toThrow();
    expect(() => parseAgents('')).toThrow();
  });
});

describe('ExternalPoller', () => {
  it('runs claude agents --json --all', async () => {
    const run = vi.fn(async () => JSON.stringify(SAMPLE));
    const { poller } = make(run);
    await poller.refresh();
    expect(run).toHaveBeenCalledWith(['agents', '--json', '--all']);
    expect(poller.available).toBe(true);
    expect(poller.snapshot()).toHaveLength(3);
  });

  it('poller marks unavailable when command fails and keeps running', async () => {
    vi.useFakeTimers();
    let fail = true;
    const run = vi.fn(async () => {
      if (fail) throw new Error('spawn claude ENOENT');
      return JSON.stringify(SAMPLE);
    });
    const { poller, events } = make(run);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(poller.available).toBe(false);
    expect(poller.snapshot()).toEqual([]);
    fail = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(poller.available).toBe(true);
    expect(poller.snapshot()).toHaveLength(3);
    expect(events.filter((e) => e.event === 'external.changed').length).toBeGreaterThan(0);
    poller.stop();
  });

  it('filters Threadgarden-owned sessions', async () => {
    const { poller } = make(async () => JSON.stringify(SAMPLE), ['525ce1a7']);
    await poller.refresh();
    expect(poller.snapshot().map((e) => e.sessionId)).toEqual(['979fd9f6-4f60', undefined]);
  });

  it('reads its own ids after claude agents answered (a session started meanwhile is left out)', async () => {
    const own: string[] = [];
    let answer: (s: string) => void = () => {};
    const poller = new ExternalPoller(
      () => new Promise<string>((r) => (answer = r)),
      // A fresh set per call, like the service's (live chats + title queries now).
      () => new Set(own),
      () => {},
    );
    const polled = poller.refresh();
    await Promise.resolve();
    // Threadgarden starts a session (e.g. a title query) while `claude agents` runs.
    own.push('525ce1a7');
    answer(JSON.stringify(SAMPLE));
    await polled;
    expect(poller.snapshot().map((e) => e.sessionId)).not.toContain('525ce1a7');
  });

  it('emits external.changed only on change', async () => {
    let payload: unknown[] = SAMPLE;
    const { poller, events } = make(async () => JSON.stringify(payload));
    await poller.refresh();
    expect(events).toHaveLength(1);
    await poller.refresh();
    await poller.refresh();
    expect(events).toHaveLength(1);
    payload = [{ ...SAMPLE[1]!, status: 'idle' }];
    await poller.refresh();
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ event: 'external.changed', data: {} });
  });

  it('emits once when availability flips even with nothing running', async () => {
    const { poller, events } = make(async () => '[]');
    await poller.refresh();
    expect(poller.available).toBe(true);
    expect(events).toHaveLength(1);
    await poller.refresh();
    expect(events).toHaveLength(1);
  });

  it('polls every 2 s visible and every 10 s hidden', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => '[]');
    const { poller } = make(run);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(2);
    poller.setVisible(false);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(3);
    poller.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('never overlaps two runs', async () => {
    let inflight = 0;
    let max = 0;
    const run = async () => {
      max = Math.max(max, ++inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight--;
      return '[]';
    };
    const { poller } = make(run);
    await Promise.all([poller.refresh(), poller.refresh(), poller.refresh()]);
    expect(max).toBe(1);
  });

  it('skips polling while disabled and reports unavailable', async () => {
    const run = vi.fn(async () => JSON.stringify(SAMPLE));
    let on = true;
    const events: EventMsg[] = [];
    const poller = new ExternalPoller(
      run,
      () => new Set(),
      (e) => events.push(e),
      {
        enabled: () => on,
      },
    );
    await poller.refresh();
    expect(poller.available).toBe(true);
    on = false;
    await poller.refresh();
    expect(run).toHaveBeenCalledTimes(1);
    expect(poller.available).toBe(false);
    expect(poller.snapshot()).toEqual([]);
  });

  it('survives a throwing emit: no unhandled rejection, polling continues', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    let n = 0;
    const run = vi.fn(async () => JSON.stringify([{ cwd: '/x', kind: 'k', startedAt: ++n }]));
    const poller = new ExternalPoller(
      run,
      () => new Set(),
      () => {
        throw new Error('emit boom');
      },
      { onError: (e) => errors.push(e) },
    );
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    poller.start();
    await vi.advanceTimersByTimeAsync(6_000);
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(errors.length).toBeGreaterThanOrEqual(3);
    poller.stop();
  });

  it('survives a throwing enabled(): no unhandled rejection, polling continues', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    let bad = true;
    const run = vi.fn(async () => '[]');
    const poller = new ExternalPoller(
      run,
      () => new Set(),
      () => {},
      {
        enabled: () => {
          if (bad) throw new Error('db closed');
          return true;
        },
        onError: (e) => errors.push(e),
      },
    );
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    poller.start();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(errors.length).toBeGreaterThanOrEqual(2);
    bad = false;
    await vi.advanceTimersByTimeAsync(2_000);
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(poller.available).toBe(true);
    poller.stop();
  });

  it('current() runs on demand while polling is disabled, leaving the snapshot alone', async () => {
    const run = vi.fn(async () => JSON.stringify(SAMPLE));
    const poller = new ExternalPoller(
      run,
      () => new Set(),
      () => {},
      { enabled: () => false },
    );
    expect(await poller.current()).toHaveLength(3);
    expect(run).toHaveBeenCalledTimes(1);
    expect(poller.available).toBe(false);
    expect(poller.snapshot()).toEqual([]);
  });

  it('current() is null when the command fails', async () => {
    const poller = new ExternalPoller(
      async () => {
        throw new Error('x');
      },
      () => new Set(),
      () => {},
      { enabled: () => false },
    );
    expect(await poller.current()).toBeNull();
  });
});
