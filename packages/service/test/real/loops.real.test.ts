/**
 * Opt-in (`pnpm --filter @threadgarden/service test:real loops.real`, which sets
 * THREADGARDEN_REAL=1): a `/loop` and a scheduled prompt of a real Claude chat
 * go on after the service restarted, each run once. It pins what Claude Code
 * does itself, on which `src/chat/loops.ts` builds: a resumed session gets its
 * `CronCreate` jobs back, and its `ScheduleWakeup` not. Tiny prompts on Haiku,
 * temp folders for the chats and for Threadgarden's data; about 10 minutes.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatItem, ChatSummary } from '@threadgarden/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CARRIED_NOTE } from '../../src/chat/loops.js';
import { startService, type ServiceHandle } from '../../src/main.js';
import { findInstalledClaude, type ClaudeFound } from '../../src/sdk/claude-path.js';
import { RealAdapter } from '../../src/sdk/real-adapter.js';
import { TestClient } from '../e2e/ws-client.js';

const REAL = process.env.THREADGARDEN_REAL === '1';
const MIN = 60_000;
const LOOP =
  '/loop Reply with the single word tick. Nothing else to do. Always use the shortest delay of 60 seconds for the next wake-up.';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const report = (label: string, value: unknown): void => {
  console.log(`[threadgarden-real] ${label}: ${JSON.stringify(value)}`);
};

describe.skipIf(!REAL)('loops after a restart, against real Claude Code', () => {
  let claude: ClaudeFound;
  let repo = '';
  let data = '';
  let svc: ServiceHandle | undefined;
  let c: TestClient;

  const start = async () => {
    svc = await startService({
      dataDir: data,
      adapter: new RealAdapter(),
      claude,
      installSignalHandlers: false,
    });
    c = await TestClient.connect(svc.port, svc.token);
  };
  /** As the app does it for an update. */
  const shutDown = async () => {
    const closed = new Promise<void>((r) => svc!.onClosed(r));
    await c.call('service.shutdown', { stopAll: true });
    await closed;
    await c.close().catch(() => {});
  };
  type Opened = { summary: ChatSummary; items: ChatItem[] };
  const open = (sessionId: string) => c.call<Opened>('chat.open', { sessionId, tail: 200 });
  const until = async (sessionId: string, ms: number, done: (o: Opened) => boolean) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const o = await open(sessionId);
      if (done(o)) return o;
      if (Date.now() > deadline)
        throw new Error(`not in time: ${JSON.stringify(o.items.slice(-6)).slice(0, 2000)}`);
      await sleep(500);
    }
  };
  const create = async (text: string) => {
    const { sessionId } = await c.call<{ sessionId: string }>('chat.create', {
      cwd: repo,
      text,
      model: 'haiku',
      permissionMode: 'default',
    });
    await until(sessionId, 3 * MIN, (o) => o.summary.status === 'idle');
    expect(await c.call('move.check', { sessionId })).toMatchObject({ busy: 'loop' });
    return sessionId;
  };
  const said = (o: Opened, word: string) =>
    o.items.filter((i) => i.kind === 'assistantText' && i.markdown.trim().startsWith(word)).length;
  const asked = (o: Opened) => o.items.filter((i) => i.kind === 'user' && i.text === LOOP).length;
  const carried = (o: Opened) =>
    o.items.some((i) => i.kind === 'system' && i.text === CARRIED_NOTE);

  beforeAll(async () => {
    const found = await findInstalledClaude(null);
    if (!('path' in found)) throw new Error(`claude not usable: ${found.detail}`);
    claude = found;
    report('claude', found.version);
    repo = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'threadgarden-real-loop-')));
    data = mkdtempSync(path.join(os.tmpdir(), 'threadgarden-real-data-'));
    await start();
  }, 2 * MIN);

  afterAll(async () => {
    await c?.call('work.stopAll', {}).catch(() => {});
    await c?.close().catch(() => {});
    await svc?.close().catch(() => {});
    await sleep(2_000);
    for (const dir of [repo, data])
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  }, MIN);

  it(
    'a self-paced loop is re-entered once and then paces itself again',
    async () => {
      const id = await create(LOOP);
      await shutDown();
      await start();
      await until(id, 2 * MIN, carried);
      const before = said(await open(id), 'tick');
      // Claude Code rounds a minute's delay up to two.
      const once = await until(
        id,
        4 * MIN,
        (o) => said(o, 'tick') > before && o.summary.status === 'idle',
      );
      report('re-entered', { asked: asked(once), ticks: said(once, 'tick') });
      expect(said(once, 'tick')).toBe(before + 1);
      // The next run is the new process's own: no message of ours.
      const next = await until(
        id,
        4 * MIN,
        (o) => said(o, 'tick') > before + 1 && o.summary.status === 'idle',
      );
      expect(asked(next)).toBe(asked(once));
      await c.call('chat.end', { sessionId: id });
    },
    12 * MIN,
  );

  it(
    "a scheduled prompt's missed runs run once, and Claude Code goes on with the rest",
    async () => {
      const id = await create(
        'Use CronCreate with cron "*/2 * * * *", recurring true, prompt "Reply with the single word tock". Do nothing else.',
      );
      await shutDown();
      await sleep(4.5 * MIN); // at least two runs
      await start();
      await until(id, 2 * MIN, carried);
      const caught = await until(
        id,
        MIN,
        (o) => said(o, 'tock') >= 1 && o.summary.status === 'idle',
      );
      expect(said(caught, 'tock')).toBe(1);
      const next = await until(
        id,
        5 * MIN,
        (o) => said(o, 'tock') >= 2 && o.summary.status === 'idle',
      );
      expect(said(next, 'tock')).toBe(2);
      await c.call('chat.end', { sessionId: id });
    },
    15 * MIN,
  );
});
