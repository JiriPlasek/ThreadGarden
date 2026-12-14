/**
 * main.ts's `tgTools`: a chat's Processes and follow-up tools act on the same
 * saved commands and scheduled sends the chat's panel and scheduled list show.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ProcessList, ScheduledSend } from '@threadgarden/protocol';
import { startService, type ServiceHandle } from '../src/main.js';
import { tgHandlers } from '../src/chat/tg-tools.js';
import { FakeAdapter } from '../src/testing/fake-adapter.js';
import { fakePtyFactory } from '../src/testing/fake-pty.js';
import { result, settle } from './chat/live-helpers.js';

type Result = { content: { type: string; text: string }[]; isError?: boolean };

const call = async <T>(svc: ServiceHandle, method: string, params: unknown): Promise<T> => {
  const r = (await svc.router.dispatch(
    { id: 1, method, params },
    { clientId: 't', origin: 'local' },
  )) as { result?: T; error?: unknown };
  if (r.error) throw new Error(JSON.stringify(r.error));
  return r.result as T;
};

it("a chat's tools change the same saved commands and scheduled sends its panels show", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'threadgarden-tgwire-'));
  const adapter = new FakeAdapter();
  const now = Date.UTC(2026, 11, 14, 10, 0);
  let svc: ServiceHandle | undefined;
  try {
    const a = join(dir, 'alpha');
    const b = join(dir, 'beta');
    await mkdir(a);
    await mkdir(b);
    const pkg = JSON.stringify({ name: 'x', scripts: { dev: 'vite' } });
    await writeFile(join(a, 'package.json'), pkg);
    await mkdir(join(dir, 'data'));
    svc = await startService({
      dataDir: join(dir, 'data'),
      claudeConfigDir: join(dir, 'claude-missing'),
      adapter,
      claude: { path: '/fake/claude', version: '2.1.314' },
      externalRun: async () => '[]',
      clock: () => now,
      installSignalHandlers: false,
      shell: { pty: fakePtyFactory().factory },
    });
    const first = await call<{ sessionId: string }>(svc, 'chat.create', { cwd: a, text: 'hi' });
    const tgA = adapter.lastSession().options.threadgarden!;
    const second = await call<{ sessionId: string }>(svc, 'chat.create', { cwd: b, text: 'hi' });
    const tgB = adapter.lastSession().options.threadgarden!;
    expect(tgA.processes).toBeDefined();
    expect(tgA.followUps).toBeDefined();

    // Processes: what the tool saves is what the chat's panel lists, in that order.
    const h = tgHandlers({
      cwd: a,
      openTabs: () => [],
      processes: tgA.processes,
      followUps: tgA.followUps,
      now: () => now,
    });
    await h.saveProcess({ name: 'zeta', command: 'echo z' });
    await h.saveProcess({ name: 'alpha', command: 'echo a' });
    await h.orderProcesses({ names: ['zeta'] });
    const panel = await call<ProcessList>(svc, 'processes.list', { sessionId: first.sessionId });
    expect(panel.entries.filter((e) => e.kind === 'saved').map((e) => e.name)).toEqual([
      'zeta',
      'alpha',
    ]);
    // The other chat's folder doesn't see them.
    const other = await call<ProcessList>(svc, 'processes.list', { sessionId: second.sessionId });
    expect(other.entries.filter((e) => e.kind === 'saved')).toEqual([]);
    expect((await tgB.processes!.list()).entries.filter((e) => e.kind === 'saved')).toEqual([]);
    // The project's file is never touched.
    expect(await readFile(join(a, 'package.json'), 'utf8')).toBe(pkg);

    // Follow-ups: in this chat's scheduled list, counted per chat.
    expect(tgA.followUps!.pending()).toBe(0);
    const r = (await h.scheduleFollowup({ message: 'Check the build.', minutes: 20 })) as Result;
    expect(r.isError).toBeFalsy();
    const listA = await call<{ items: ScheduledSend[] }>(svc, 'scheduled.list', {
      sessionId: first.sessionId,
    });
    expect(listA.items.map((s) => [s.text, s.sendAt])).toEqual([
      ['Check the build.', now + 20 * 60_000],
    ]);
    expect(tgA.followUps!.pending()).toBe(1);
    expect(tgB.followUps!.pending()).toBe(0);
    for (let i = 0; i < 4; i++) {
      expect(
        ((await h.scheduleFollowup({ message: `n${i}`, minutes: 30 + i })) as Result).isError,
      ).toBeFalsy();
    }
    const sixth = (await h.scheduleFollowup({ message: 'six', minutes: 60 })) as Result;
    expect(sixth.isError).toBe(true);
    // A user-cancelled one frees a place.
    const listed = await call<{ items: ScheduledSend[] }>(svc, 'scheduled.list', {
      sessionId: first.sessionId,
    });
    expect(listed.items).toHaveLength(5);
    await call(svc, 'scheduled.cancel', { id: listed.items[0]!.id });
    expect(tgA.followUps!.pending()).toBe(4);
    expect(
      ((await h.scheduleFollowup({ message: 'six', minutes: 60 })) as Result).isError,
    ).toBeFalsy();
  } finally {
    await svc?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('a follow-up going out (its turn running) is not counted as one waiting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'threadgarden-tgwire-'));
  const adapter = new FakeAdapter();
  const now = Date.UTC(2026, 11, 14, 10, 0);
  let svc: ServiceHandle | undefined;
  try {
    const a = join(dir, 'alpha');
    await mkdir(a);
    await mkdir(join(dir, 'data'));
    svc = await startService({
      dataDir: join(dir, 'data'),
      claudeConfigDir: join(dir, 'claude-missing'),
      adapter,
      claude: { path: '/fake/claude', version: '2.1.314' },
      externalRun: async () => '[]',
      clock: () => now,
      installSignalHandlers: false,
      shell: { pty: fakePtyFactory().factory },
    });
    const chat = await call<{ sessionId: string }>(svc, 'chat.create', { cwd: a, text: 'hi' });
    const session = adapter.lastSession();
    const tg = session.options.threadgarden!;
    // The first turn ends, so the chat is idle and a send can go out.
    session.emit(result('r1'));
    await settle();
    const h = tgHandlers({ cwd: a, openTabs: () => [], followUps: tg.followUps, now: () => now });
    for (let i = 0; i < 5; i++) await h.scheduleFollowup({ message: `n${i}`, minutes: 10 + i });
    const items = (
      await call<{ items: ScheduledSend[] }>(svc, 'scheduled.list', { sessionId: chat.sessionId })
    ).items;
    await call(svc, 'scheduled.sendNow', { id: items[0]!.id });
    await settle();
    const states = (
      await call<{ items: ScheduledSend[] }>(svc, 'scheduled.list', { sessionId: chat.sessionId })
    ).items.map((s) => s.state);
    // One is going out, its turn running (Claude is in it, calling the tool); 4 wait.
    expect(states.filter((s) => s === 'pending')).toHaveLength(4);
    expect(states.filter((s) => s === 'sending')).toHaveLength(1);
    // Was a bug (fixed): main.ts's `pending()` counts every send not failed, the one going out included
    // (`scheduled.list(id).filter((x) => x.state !== 'failed')`), so with 4 waiting the tool
    // refuses, saying "already has 5 scheduled messages waiting". The design limits *pending*
    // sends. It bites exactly when a follow-up's own turn schedules the next.
    expect(tg.followUps!.pending()).toBe(4);
  } finally {
    await svc?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
