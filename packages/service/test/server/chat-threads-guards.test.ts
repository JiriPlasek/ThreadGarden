/** What a chat with threads may not do, and what happens to threads put away. */
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  ChatSummary,
  ChatThreadDiff,
  EventMsg,
  ProcessList,
  Project,
} from '@threadgarden/protocol';
import { describe, expect, it } from 'vitest';
import { callThreadTool } from '../../src/chat/thread-tools.js';
import { ThreadStore } from '../../src/coordinator/store.js';
import { defaultGitCommonDir, projectIdFor, projectPathFor } from '../../src/history/projects.js';
import { eventually, TestClient } from '../e2e/ws-client.js';
import { result, settle } from '../chat/live-helpers.js';
import { commitFiles, hasGit, head, put, sh } from '../vcs/helpers.js';
import {
  CODEX,
  adapter,
  answer,
  call,
  coordinatorChat,
  dir,
  holdExternal,
  items,
  keep,
  minutes,
  ok,
  processOf,
  propose,
  repo,
  reportsTo,
  running,
  runs,
  start,
  stateOf,
  stop,
  svc,
  textsTo,
  threadsOf,
  timers,
  tools,
  useThreadService,
  withDb,
} from './chat-threads-setup.js';

const NOT_YET = "This isn't available for a chat with threads yet.";
const REMOVED = "This thread's folder was removed. You can still read it.";
const DAY = 86_400_000;

type Skipped = { updated: number; skipped: { sessionId: string; reason: string }[] };

const listed = async (coordinator: string) =>
  (
    await ok<{ items: ReturnType<typeof threadsOf> }>('chatThreads.list', {
      sessionId: coordinator,
    })
  ).items;
const cwdOf = (id: string): string => processOf(id).options.cwd;
const moveTo = (ids: string[], bucket: string) =>
  ok<Skipped>('chat.setBucket', { sessionIds: ids, bucket });
const archive = (...ids: string[]) => moveTo(ids, 'archived');
const moveStopped = (sessionIds: string[], bucket: string) =>
  ok<Skipped>('chat.setBucket', { sessionIds, bucket, stoppedThreadsOnly: true });
const summaryOf = async (id: string): Promise<ChatSummary | undefined> =>
  (await ok<{ items: ChatSummary[] }>('sessions.summaries', { sessionIds: [id] })).items[0];
const bucketOf = (id: string): string => {
  let bucket = '';
  withDb((db) => (bucket = db.metaOf(id).bucket));
  return bucket;
};
const rowOf = (id: string) => {
  let row: ReturnType<ThreadStore['get']>;
  withDb((db) => (row = new ThreadStore(db.raw).get(id)));
  return row!;
};
/** Whether the lists are told to look at `id` again. */
const tells = (e: EventMsg, id: string): boolean =>
  e.event === 'sessions.changed' && (e.data as { sessionIds: string[] }).sessionIds.includes(id);
const chatOf = (e: EventMsg): string | undefined => (e.data as { sessionId?: string }).sessionId;
/** The chat asks its owner something. */
const ask = (id: string): void => {
  const signal = new AbortController().signal;
  void processOf(id).options.canUseTool!('Bash', { command: 'ls' }, {
    signal,
    toolUseID: 't1',
    requestId: 'r1',
  } as never);
};
const branches = () => sh(repo, 'branch', '--format=%(refname:short)').trim().split('\n');

/** Its history as the agent keeps it, then the chat ended. */
const end = async (id: string) => {
  keep(id, cwdOf(id));
  await ok('chat.end', { sessionId: id });
};
/** A coordinator that was ended, and its threads, which finished and idle. */
const finished = async (...titles: string[]) => {
  const { c, ids } = await running(...titles);
  for (const id of ids) {
    keep(id, cwdOf(id));
    answer(id);
  }
  await eventually(() => threadsOf(c).every((t) => t.state === 'done'));
  await eventually(() => reportsTo(c).length > 0);
  answer(c);
  await settle();
  await end(c);
  return { c, ids };
};
/** No removal of the thread's folder is under way: a process waits for that, and this one is unknown. */
const settled = async (id: string) => {
  const r = await call('processes.start', {
    sessionId: id,
    folder: '',
    entry: { kind: 'saved', id: 'none' },
    cols: 80,
    rows: 24,
  });
  expect(r.error).toBeDefined();
};
/** Archives a thread and waits until it is told what became of its folder. */
const decided = async (id: string) => {
  const client = await TestClient.connect(svc!.port, svc!.token);
  expect(await archive(id)).toEqual({ updated: 1, skipped: [] });
  // Once for the move, and once for the folder.
  await eventually(() => client.events.filter((e) => tells(e, id)).length >= 2);
  await client.close();
  await settled(id);
};
/** The folders of these threads went: noted before the first file goes, so this waits for the end. */
const removed = async (...ids: string[]) => {
  for (const id of ids) {
    await eventually(() => rowOf(id).worktree === 'removed');
    await settled(id);
  }
};
/** A thread put away by itself, whose folder went. */
const putAway = async () => {
  const { c, ids } = await finished('Parser');
  const id = ids[0]!;
  const cwd = cwdOf(id);
  await ok('chat.end', { sessionId: id });
  expect(await archive(id)).toEqual({ updated: 1, skipped: [] });
  await removed(id);
  return { c, id, cwd };
};

describe.skipIf(!hasGit)('chats with threads: methods', () => {
  useThreadService();

  it('lists the threads of a coordinator, and none for any other chat', async () => {
    const { c, ids } = await running('Parser', 'Docs');
    expect((await listed(c)).map((t) => [t.sessionId, t.state])).toEqual(
      ids.map((id) => [id, 'working']),
    );
    expect(await listed(ids[0]!)).toEqual([]);
    expect(await listed('unknown')).toEqual([]);
  });

  it('stops one thread as the owner, and refuses a chat that is none', async () => {
    const { c, ids } = await running('Parser');
    await ok('chatThreads.stop', { sessionId: ids[0] });
    expect(stateOf(c, ids[0]!)).toBe('stopped');
    expect(processOf(ids[0]!).interrupted).toBe(1);
    expect(rowOf(ids[0]!).ownerStopped).toBe(true);
    expect((await call('chatThreads.stop', { sessionId: c })).error?.code).toBe('NOT_FOUND');
  });

  it('stops all threads, the queued ones too', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    await ok('chatThreads.stopAll', { sessionId: c });
    expect((await listed(c)).map((t) => t.state)).toEqual(['stopped', 'stopped']);
    processOf(ids[0]!).emit(result('stopped', { is_error: true }));
    await settle();
    expect(runs(ids[1]!)).toBe(false);
  });

  it('reports an interrupt failure while stopping the remaining threads', async () => {
    const { c, ids } = await running('Parser', 'Docs');
    processOf(ids[0]!).interrupt = async () => {
      throw new Error('Command is still running');
    };
    expect((await call('chatThreads.stopAll', { sessionId: c })).error?.code).toBe('STOP_FAILED');
    expect(processOf(ids[1]!).interrupted).toBe(1);
  });

  it('says so when a stop could not be stored', async () => {
    const { ids } = await running('Parser');
    withDb((db) =>
      db.raw.exec(`CREATE TRIGGER full BEFORE UPDATE ON chat_threads
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`),
    );
    const r = await call('chatThreads.stop', { sessionId: ids[0] });
    withDb((db) => db.raw.exec('DROP TRIGGER full'));
    expect(r.error).toEqual({ code: 'STOP_FAILED', message: expect.stringMatching(/stop/i) });
    expect(processOf(ids[0]!).interrupted).toBe(1);
  });

  it('marks a thread the owner looked over as done', async () => {
    const { c, ids } = await running('Parser');
    put(cwdOf(ids[0]!), 'new.txt', 'new\n');
    answer(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'ready');
    await ok('chatThreads.reviewed', { sessionId: ids[0] });
    expect(stateOf(c, ids[0]!)).toBe('done');
    expect((await call('chatThreads.reviewed', { sessionId: c })).error?.code).toBe('NOT_FOUND');
  });

  it('gives the changed files, and the diff of one of them only', async () => {
    const { ids } = await running('Parser');
    const sessionId = ids[0]!;
    put(cwdOf(sessionId), 'src/new.txt', 'new\n');
    const files = [{ path: 'src/new.txt', added: 1, removed: 0 }];
    expect(await ok('chatThreads.diff', { sessionId })).toEqual({ files });
    const one = await ok<ChatThreadDiff>('chatThreads.diff', { sessionId, path: 'src/new.txt' });
    expect(one.files).toEqual(files);
    expect(one.diff).toContain('+new');
    for (const path of ['a.txt', 'src', '../../data', '/etc/passwd'])
      expect((await call('chatThreads.diff', { sessionId, path })).error?.code).toBe('NOT_FOUND');
  });

  it('gives no diff once the folder is removed', async () => {
    const { id } = await putAway();
    const r = await call('chatThreads.diff', { sessionId: id });
    expect(r.error).toEqual({ code: 'NOT_FOUND', message: "This thread's folder was removed." });
  });
});

describe.skipIf(!hasGit)('chats with threads: refusals', () => {
  useThreadService();

  const doors: [string, (id: string) => object][] = [
    ['move.check', (sessionId) => ({ sessionId })],
    ['move.exportBegin', (sessionId) => ({ sessionId, exportId: randomUUID() })],
    ['chat.switchAgent', (sessionId) => ({ sessionId, targetSessionId: CODEX, interrupt: true })],
    ['chat.continue', (sessionId) => ({ sessionId, targetSessionId: CODEX, stopSource: true })],
    ['chat.teamSend', (sessionId) => ({ sessionId, text: 'Both of you', mode: 'both', rounds: 1 })],
  ];
  it.each(doors)('%s', async (method, params) => {
    const { c, ids } = await running('Parser');
    for (const id of [c, ids[0]!]) {
      const r = await call(method, params(id));
      expect(r.error).toEqual({ code: 'NOT_SUPPORTED', message: NOT_YET });
    }
    // Threads that ended are threads still.
    await ok('chatThreads.stopAll', { sessionId: c });
    expect((await call(method, params(c))).error?.message).toBe(NOT_YET);
    expect(processOf(c).closed).toBe(false);
  });

  it.each(['chat.continue', 'chat.switchAgent'])(
    '%s checks again when a plan is approved while it prepares',
    async (method) => {
      const c = await coordinatorChat();
      keep(c);
      answer(c, 'Here is what I found.');
      await settle();
      // Whether Codex can run is asked after the first check, before anything is ended.
      let go = () => {};
      let asked = false;
      Object.assign(adapter, {
        requireCodex: () => {
          asked = true;
          return new Promise<void>((resolve) => (go = resolve));
        },
      });
      const params = doors.find(([name]) => name === method)![1](c);
      const answered = call(method, params);
      await eventually(() => asked);
      const plan = { threads: items('Parser'), permissionMode: 'auto' as const };
      const planned = processOf(c).options.threadgarden!.threads!.start(plan, []);
      go();
      expect((await answered).error).toEqual({ code: 'NOT_SUPPORTED', message: NOT_YET });
      expect(processOf(c).closed).toBe(false);
      expect(await planned).toHaveLength(1);
    },
  );

  it('refuses none of it in a chat without threads', async () => {
    const c = await coordinatorChat();
    keep(c);
    answer(c);
    await settle();
    expect(await ok('move.check', { sessionId: c })).toMatchObject({ busy: null });
    for (const [method, params] of doors)
      expect((await call(method, params(c))).error?.message).not.toBe(NOT_YET);
  });
});

describe.skipIf(!hasGit)('chats with threads: their project', () => {
  useThreadService();

  const projects = async () => (await ok<Project[]>('projects.list', {})).map((p) => p.path);
  /** The repository's own project. On Windows its id is in lower case, its path is not. */
  const projectOfRepo = () => ({
    id: projectIdFor(repo, process.platform, defaultGitCommonDir),
    path: projectPathFor(repo, process.platform, defaultGitCommonDir),
  });

  it('is the one of the coordinator, before and after the folder is gone', async () => {
    const { id, cwd } = await putAway();
    const home = projectOfRepo();
    expect(existsSync(cwd)).toBe(false);
    expect((await summaryOf(id))?.projectId).toBe(home.id);
    expect(await projects()).toEqual([home.path]);

    // All of it read again, with the folder gone.
    await stop();
    withDb((db) => {
      db.deleteSession(id);
      db.pruneEmptyProjects();
    });
    await start();
    const found = await eventually(async () => (await summaryOf(id)) ?? false);
    expect(found).toMatchObject({ projectId: home.id });
    expect(await projects()).toEqual([home.path]);
  });

  it('is known before the thread is indexed, also when its folder is gone', async () => {
    const { ids } = await running('Parser');
    expect((await summaryOf(ids[0]!))?.projectId).toBe(projectOfRepo().id);
    withDb((db) => new ThreadStore(db.raw).update(ids[0]!, { projectId: '/stored' }));
    expect((await summaryOf(ids[0]!))?.projectId).toBe('/stored');
  });

  it('is never where a new project would go', async () => {
    const { id } = await putAway();
    timers.advance(60_000);
    keep(id, rowOf(id).cwd);
    await stop();
    await start();
    await eventually(async () => (await summaryOf(id)) ?? false);
    const { path } = await ok<{ path: string }>('projects.createIn', {});
    expect(path).not.toContain('worktrees');
  });
});

describe.skipIf(!hasGit)('archiving a finished thread from its coordinator', () => {
  useThreadService();

  const putAwayOne = (c: string, id: string, signal?: AbortSignal) =>
    callThreadTool(tools(c), 'archive_thread', { id }, signal);
  const done = async () => {
    const { c, ids } = await running('Parser');
    const id = ids[0]!;
    keep(id, cwdOf(id));
    answer(id);
    await eventually(() => stateOf(c, id) === 'done');
    return { c, id };
  };

  it('ends only the chosen idle child, moves it to the archive and cleans its worktree', async () => {
    const { c, ids } = await running('Parser', 'Docs');
    const id = ids[0]!;
    keep(id, cwdOf(id));
    answer(id);
    await eventually(() => stateOf(c, id) === 'done');
    const other = await coordinatorChat();
    expect((await putAwayOne(other, id)).isError).toBe(true);
    await expect(tools(other).threads!.archive(id)).rejects.toThrow('no thread');
    expect(processOf(id).closed).toBe(false);
    expect((await putAwayOne(c, id)).isError).toBeUndefined();
    expect([c, ...ids].map(bucketOf)).toEqual(['active', 'archived', 'active']);
    expect(processOf(id).closed).toBe(true);
    expect(processOf(ids[1]!).closed).toBe(false);
    expect(processOf(c).closed).toBe(false);
    expect((await listed(c))[0]?.archived).toBe(true);
    expect((await callThreadTool(tools(c), 'list_threads', {})).content[0]?.text).toContain(
      'archived',
    );
    await removed(id);
    expect(branches()).toEqual(['main', 'threads/docs']);
  });

  it('refuses a busy, queued or waiting thread, and archives one stopped before its chat existed', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    for (const id of ids) expect((await putAwayOne(c, id)).isError).toBe(true);
    ask(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'needsYou');
    expect((await putAwayOne(c, ids[0]!)).isError).toBe(true);
    await ok('chatThreads.stop', { sessionId: ids[1] });
    const queued = ids[1]!;
    expect((await callThreadTool(tools(c), 'list_threads', {})).content[0]?.text).toContain(
      'stopped before starting, can archive',
    );
    expect((await putAwayOne(c, queued)).isError).toBeUndefined();
    expect(ids.map(bucketOf)).toEqual(['active', 'archived']);
    expect(processOf(ids[0]!).closed).toBe(false);
    await removed(queued);
    expect(branches()).toEqual(['main', 'threads/parser']);
    expect(runs(queued)).toBe(false);
  });

  it('protects files in a stopped queue entry and skips anything still queued', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs', 'Tests');
    const id = ids[1]!;
    const { dir: folder } = rowOf(id);
    await ok('chatThreads.stop', { sessionId: id });
    put(folder, 'draft.txt', 'Keep this!\n');
    expect((await putAwayOne(c, id)).content[0]?.text).toContain('uncommitted');
    expect(bucketOf(id)).toBe('active');
    expect(await moveStopped([id, ids[2]!], 'archived')).toEqual({
      updated: 1,
      skipped: [{ sessionId: ids[2], reason: 'NOT_FOUND' }],
    });
    await settled(id);
    expect(rowOf(id).worktree).toBe('present');
    expect(existsSync(join(folder, 'draft.txt'))).toBe(true);
    expect(stateOf(c, ids[2]!)).toBe('queued');
  });

  it.each(['reviewed', 'merged'])(
    'requires review or merge, keeping unmerged commits (%s)',
    async (how) => {
      const { c, ids } = await running('Parser');
      const id = ids[0]!;
      const cwd = cwdOf(id);
      keep(id, cwd);
      commitFiles(cwd, { 'parser.txt': 'p\n' });
      answer(id);
      await eventually(() => stateOf(c, id) === 'ready');
      expect((await putAwayOne(c, id)).isError).toBe(true);
      expect(bucketOf(id)).toBe('active');
      expect(processOf(id).closed).toBe(false);
      if (how === 'reviewed') await ok('chatThreads.reviewed', { sessionId: id });
      else sh(repo, 'merge', '-q', '--no-edit', 'threads/parser');
      const archive = await putAwayOne(c, id);
      expect(archive.isError, archive.content[0]?.text).toBeUndefined();
      await removed(id);
      expect(branches()).toEqual(how === 'reviewed' ? ['main', 'threads/parser'] : ['main']);
      expect(
        sh(repo, 'show', (how === 'reviewed' ? 'threads/parser' : 'main') + ':parser.txt'),
      ).toBe('p\n');
    },
  );

  it('checks the actual worktree again even if the thread is done', async () => {
    const { c, id } = await done();
    put(cwdOf(id), 'new.txt', 'new\n');
    expect((await putAwayOne(c, id)).content[0]?.text).toContain('uncommitted');
    expect(bucketOf(id)).toBe('active');
    expect(processOf(id).closed).toBe(false);
    expect(existsSync(join(cwdOf(id), 'new.txt'))).toBe(true);
  });

  it.each(['stopped', 'failed'])('can put away a clean, idle %s chat', async (state) => {
    const { c, ids } = await running('Parser');
    const id = ids[0]!;
    keep(id, cwdOf(id));
    if (state === 'stopped') await ok('chatThreads.stop', { sessionId: id });
    answer(id, 'Unable to continue', { is_error: true });
    await eventually(() => stateOf(c, id) === state && svc!.host!.get(id)?.status === 'idle');
    await settle();
    const archive = await putAwayOne(c, id);
    expect(archive.isError, archive.content[0]?.text).toBeUndefined();
    expect(bucketOf(id)).toBe('archived');
    await removed(id);
  });

  it('honours cancellation while checking Git and leaves owner work alone', async () => {
    const { c, id } = await done();
    const controller = new AbortController();
    const pending = putAwayOne(c, id, controller.signal);
    controller.abort();
    expect((await pending).isError).toBe(true);
    await moveTo([id], 'onHold');
    expect((await putAwayOne(c, id)).isError).toBe(true);
    expect(bucketOf(id)).toBe('onHold');
    await moveTo([id], 'active');
    await ok('meta.update', { sessionId: id, pinned: true });
    expect((await putAwayOne(c, id)).isError).toBe(true);
    await ok('meta.update', { sessionId: id, pinned: false });
    await ok('scheduled.create', { sessionId: id, text: 'Later', sendAt: timers.now() + 60_000 });
    expect((await putAwayOne(c, id)).isError).toBe(true);
    expect(bucketOf(id)).toBe('active');
    expect(processOf(id).closed).toBe(false);
  });

  it('leaves files open in a client alone', async () => {
    const { c, id } = await done();
    const client = await TestClient.connect(svc!.port, svc!.token);
    try {
      await client.call('files.watch', { sessionId: id, paths: ['a.txt'] });
      expect((await putAwayOne(c, id)).content[0]?.text).toContain('files open');
      expect(processOf(id).closed).toBe(false);
      expect(bucketOf(id)).toBe('active');
    } finally {
      await client.close();
    }
  });
});

describe.skipIf(!hasGit)('chats with threads: archiving', () => {
  useThreadService();

  it('a coordinator takes its finished threads and their folders with it', async () => {
    const { c, ids } = await finished('Parser', 'Docs');
    const folders = ids.map(cwdOf);
    expect(ids.every((id) => !processOf(id).closed)).toBe(true);
    expect(await archive(c)).toEqual({ updated: 3, skipped: [] });
    for (const id of ids) {
      expect(processOf(id).closed).toBe(true);
      expect(bucketOf(id)).toBe('archived');
    }
    await removed(...ids);
    expect(folders.some(existsSync)).toBe(false);
    // Neither had a commit of its own.
    expect(branches()).toEqual(['main']);
    expect((await listed(c)).map((t) => t.worktree)).toEqual(['removed', 'removed']);
  });

  it('leaves a folder until the process in it has ended', async () => {
    const { c, ids } = await finished('Parser', 'Docs');
    let ended = () => {};
    const session = svc!.host!.get(ids[0]!)!;
    session.whenExited = () => new Promise((resolve) => (ended = resolve));
    await archive(c);
    await removed(ids[1]!);
    expect(rowOf(ids[0]!).worktree).toBe('present');
    ended();
    await removed(ids[0]!);
  });

  it.each(['working', 'needsYou', 'queued'] as const)(
    'refuses a coordinator with a thread %s, and its threads stay',
    async (state) => {
      await ok('settings.set', { chatThreadsAtOnce: 1 });
      const { c, ids } = await running('Parser', 'Docs');
      if (state === 'needsYou') {
        ask(ids[0]!);
        await eventually(() => stateOf(c, ids[0]!) === 'needsYou');
      }
      await end(c); // which holds it: the next in line stays queued
      if (state === 'queued') {
        keep(ids[0]!, cwdOf(ids[0]!));
        answer(ids[0]!);
        await eventually(async () => (await listed(c))[0]!.state === 'done');
        expect((await listed(c))[1]!.state).toBe('queued');
      }
      expect(await archive(c)).toEqual({
        updated: 0,
        skipped: [{ sessionId: c, reason: 'THREADS_RUNNING' }],
      });
      expect([c, ...ids].map(bucketOf)).toEqual(['active', 'active', 'active']);
      expect(processOf(ids[0]!).closed).toBe(false);
      expect(existsSync(cwdOf(ids[0]!))).toBe(true);
    },
  );

  it('leaves the threads of a coordinator that is skipped itself', async () => {
    const { c, ids } = await finished('Parser');
    await ok('chat.wake', { sessionId: c });
    expect(await archive(c)).toEqual({ updated: 0, skipped: [{ sessionId: c, reason: 'LIVE' }] });
    expect(bucketOf(ids[0]!)).toBe('active');
    expect(processOf(ids[0]!).closed).toBe(false);
  });

  it('counts a thread once when it is named beside its coordinator', async () => {
    const { c, ids } = await finished('Parser');
    expect(await archive(ids[0]!, c)).toEqual({ updated: 2, skipped: [] });
  });

  it('leaves a live thread named alone to the question the app asks', async () => {
    const { ids } = await finished('Parser');
    expect(await archive(ids[0]!)).toEqual({
      updated: 0,
      skipped: [{ sessionId: ids[0], reason: 'LIVE' }],
    });
    expect(processOf(ids[0]!).closed).toBe(false);
  });

  it('brings back only the chat asked for', async () => {
    const { c, ids } = await finished('Parser');
    await archive(c);
    await removed(ids[0]!);
    await moveTo([c], 'active');
    expect([c, ids[0]!].map(bucketOf)).toEqual(['active', 'archived']);
    await archive(c);
    await ok('chat.send', { sessionId: c, text: 'Once more' });
    expect([c, ids[0]!].map(bucketOf)).toEqual(['active', 'archived']);
  });

  it('archives an ordinary chat when the threads can not be read', async () => {
    const id = await coordinatorChat();
    answer(id);
    await settle();
    await end(id);
    withDb((db) => db.raw.exec('DROP TABLE chat_threads'));
    expect(await archive(id)).toEqual({ updated: 1, skipped: [] });
    expect(await ok('chat.archiveOlder', { olderThanDays: 1, dryRun: true })).toBeDefined();
  });

  it('puts chats on hold without their threads', async () => {
    const { c, ids } = await finished('Parser');
    expect(await moveTo([c], 'onHold')).toEqual({ updated: 1, skipped: [] });
    await settle();
    expect(bucketOf(ids[0]!)).toBe('active');
    expect(existsSync(cwdOf(ids[0]!))).toBe(true);
  });

  it('keeps the folder and branch of uncommitted work', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    put(cwdOf(id), 'draft.txt', 'not saved\n');
    await end(id);
    await decided(id);
    expect(rowOf(id).worktree).toBe('present');
    expect(existsSync(join(cwdOf(id), 'draft.txt'))).toBe(true);
    expect(branches()).toContain('threads/parser');
  });

  it('keeps the folder when nobody can tell what else runs in it', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    await end(id);
    const failed = Promise.reject(new Error('Claude Code did not answer'));
    failed.catch(() => {});
    holdExternal(failed);
    await decided(id);
    expect(rowOf(id).worktree).toBe('present');
    expect(existsSync(cwdOf(id))).toBe(true);
  });

  it('keeps a worktree an agent made inside the folder', async () => {
    commitFiles(repo, { '.gitignore': '.claude/\n' });
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    const nested = join(cwdOf(id), '.claude', 'worktrees', 'x');
    sh(cwdOf(id), 'worktree', 'add', '-q', '-b', 'nested', nested);
    put(nested, 'draft.txt', 'not saved\n');
    await end(id);
    await decided(id);
    expect(rowOf(id).worktree).toBe('present');
    expect(existsSync(join(nested, 'draft.txt'))).toBe(true);
    await ok('chat.send', { sessionId: id, text: 'Go on' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'starts nothing in a folder that could only be half removed',
    async () => {
      commitFiles(repo, { '.gitignore': 'stuck/\n' });
      const { ids } = await finished('Parser');
      const id = ids[0]!;
      const stuck = join(cwdOf(id), 'stuck');
      put(stuck, 'file.log', 'x\n');
      chmodSync(stuck, 0o500);
      await end(id);
      await decided(id);
      chmodSync(stuck, 0o700);
      expect(rowOf(id).worktree).toBe('removed');
      const r = await call('chat.send', { sessionId: id, text: 'Go on' });
      expect(r.error).toEqual({ code: 'NOT_SUPPORTED', message: REMOVED });
    },
  );

  it('keeps an unmerged branch, and drops one merged into where the repository is', async () => {
    const { ids } = await finished('Parser', 'Docs');
    commitFiles(cwdOf(ids[0]!), { 'parser.txt': 'p\n' });
    commitFiles(cwdOf(ids[1]!), { 'docs.txt': 'd\n' });
    sh(repo, 'switch', '-q', '-c', 'next');
    sh(repo, 'merge', '-q', '--no-edit', 'threads/docs');
    for (const id of ids) await end(id);
    await archive(...ids);
    await removed(...ids);
    expect(branches()).toEqual(['main', 'next', 'threads/parser']);
    await eventually(() => rowOf(ids[1]!).archiveBranch === 'removed');
    expect(rowOf(ids[0]!).archiveBranch).toBe('kept');
  });

  it('keeps a branch merged only into a commit no branch holds', async () => {
    const { ids } = await finished('Parser');
    commitFiles(cwdOf(ids[0]!), { 'parser.txt': 'p\n' });
    sh(repo, 'switch', '-q', '--detach', 'threads/parser');
    await end(ids[0]!);
    await archive(ids[0]!);
    await removed(ids[0]!);
    expect(branches()).toContain('threads/parser');
    expect(head(repo)).toBe(sh(repo, 'rev-parse', 'threads/parser').trim());
  });

  it('keeps the folder while another chat runs in it', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    const cwd = cwdOf(id);
    const other = await ok<{ sessionId: string }>('chat.create', { cwd, text: 'In there' });
    await end(id);
    await decided(id);
    expect(rowOf(id).worktree).toBe('present');
    expect(existsSync(cwd)).toBe(true);
    expect(processOf(other.sessionId).closed).toBe(false);
  });

  it('cleans up after a thread that never had a chat', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    await ok('chatThreads.stopAll', { sessionId: c });
    processOf(ids[0]!).emit(result('stopped', { is_error: true }));
    await settle();
    keep(ids[0]!, cwdOf(ids[0]!));
    await end(c);
    const { dir: folder } = rowOf(ids[1]!);
    expect(existsSync(folder)).toBe(true);
    await archive(c);
    await removed(ids[1]!);
    // It has no chat to wait with.
    await eventually(() => !existsSync(folder));
  });

  it('does not pass process access or commands to a new thread with the same title', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    const cwd = cwdOf(id);
    const list = (sessionId: string) => ok<ProcessList>('processes.list', { sessionId });
    await ok('processes.setAgentAccess', { sessionId: id, enabled: true });
    await ok('processes.saveCommand', { sessionId: id, name: 'serve', command: 'make serve' });
    expect((await list(id)).agentAccess).toBe(true);
    expect((await list(id)).entries.some((e) => e.name === 'serve')).toBe(true);
    await end(id);
    await archive(id);
    await removed(id);

    const c = await coordinatorChat();
    const [t] = await propose(c, items('Parser'));
    await eventually(() => runs(t!.sessionId));
    const next = await list(t!.sessionId);
    expect(next.agentAccess).toBe(false);
    expect(next.entries.some((e) => e.name === 'serve')).toBe(false);
    expect(cwdOf(t!.sessionId)).not.toBe(cwd);
    expect(rowOf(t!.sessionId).branch).toBe('threads/parser');
  });

  it('refuses the old chat id even when its removed folder exists again', async () => {
    const { id, cwd } = await putAway();
    mkdirSync(cwd);
    // A cached editor or an older client can still send the first chat's id.
    const write = { path: 'note.txt', content: 'new', version: null };
    const refused = { code: 'NOT_SUPPORTED', message: REMOVED };
    expect((await call('files.write', { sessionId: id, ...write })).error).toEqual(refused);
    expect((await call('git.status', { sessionId: id })).error).toEqual(refused);
    expect((await call('processes.list', { sessionId: id })).error).toEqual(refused);
    expect(existsSync(join(cwd, write.path))).toBe(false);
  });
});

describe.skipIf(!hasGit)('chats with threads: tidying old chats away', () => {
  useThreadService();
  const tidy = (dryRun: boolean) =>
    ok<{ archived: number }>('chat.archiveOlder', { olderThanDays: 7, dryRun });
  /** Their processes ended and all of it read, long ago. */
  const old = async (ids: string[]) => {
    for (const id of ids) await end(id);
    await settle();
    for (const id of ids) await ok('chat.markSeen', { sessionId: id });
    timers.t += 30 * DAY;
  };

  it('takes a thread only with its coordinator, and counts the same before', async () => {
    const { c, ids } = await finished('Parser');
    await old(ids);
    // The coordinator was used just now.
    adapter.sessions.get(c)!.info.lastModified = timers.now();
    await ok('chat.send', { sessionId: c, text: 'Still here' });
    answer(c);
    await settle();
    await end(c);
    expect(await tidy(true)).toEqual({ archived: 0 });
    expect(await tidy(false)).toEqual({ archived: 0 });
    timers.t += 30 * DAY;
    await ok('chat.markSeen', { sessionId: c });
    expect(await tidy(true)).toEqual({ archived: 2 });
    expect([c, ids[0]!].map(bucketOf)).toEqual(['active', 'active']);
    expect(await tidy(false)).toEqual({ archived: 2 });
    expect([c, ids[0]!].map(bucketOf)).toEqual(['archived', 'archived']);
    await removed(ids[0]!);
  });

  it('leaves a coordinator with a thread at work or queued', async () => {
    const { c, ids } = await running('Parser');
    await old([c]);
    expect(await tidy(true)).toEqual({ archived: 0 });
    expect(await tidy(false)).toEqual({ archived: 0 });
    expect([c, ids[0]!].map(bucketOf)).toEqual(['active', 'active']);
  });
});

describe.skipIf(!hasGit)('chats with threads: a removed folder', () => {
  useThreadService();

  it('can be read, and nothing starts in it by any door', async () => {
    const { id } = await putAway();
    const before = adapter.started.length;
    for (const [method, params] of [
      ['chat.send', { text: 'Go on' }],
      ['chat.wake', {}],
      ['shell.start', { command: 'ls', cols: 80, rows: 24 }],
    ] as const) {
      const r = await call(method, { sessionId: id, ...params });
      expect(r.error, method).toEqual({ code: 'NOT_SUPPORTED', message: REMOVED });
    }
    await ok('scheduled.create', { sessionId: id, text: 'Later', sendAt: timers.now() + 60_000 });
    await minutes(3);
    expect(adapter.started).toHaveLength(before);
    expect(existsSync(rowOf(id).cwd)).toBe(false);
    expect(await ok('chat.open', { sessionId: id, tail: 50 })).toMatchObject({ items: [] });
    expect(bucketOf(id)).toBe('archived');
  });

  it('refuses also when the folder went some other way', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    await end(id);
    sh(repo, 'worktree', 'remove', rowOf(id).dir);
    const r = await call('chat.send', { sessionId: id, text: 'Go on' });
    expect(r.error).toEqual({ code: 'NOT_SUPPORTED', message: REMOVED });
  });

  it('starts no turn while the folder is being removed', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    await end(id);
    const before = adapter.started.length;
    await archive(id);
    // The removal runs now, or is over: either way this one waits for it.
    const r = await call('chat.send', { sessionId: id, text: 'Go on' });
    expect(r.error).toEqual({ code: 'NOT_SUPPORTED', message: REMOVED });
    expect(adapter.started).toHaveLength(before);
  });

  it('starts no new chat and no process while the folder is being removed', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    const cwd = cwdOf(id);
    await end(id);
    const saved = await ok<{ id: string }>('processes.saveCommand', {
      sessionId: id,
      name: 'Dev',
      command: 'dev',
    });
    const before = adapter.started.length;
    // Held at its look for other processes, the removal is surely under way.
    let go = () => {};
    holdExternal(new Promise((resolve) => (go = resolve)));
    await archive(id);
    const chat = call('chat.create', { cwd, text: 'Go on', permissionMode: 'default' });
    const run = call('processes.start', {
      sessionId: id,
      folder: '',
      entry: { kind: 'saved', id: saved.id },
      cols: 80,
      rows: 24,
    });
    await settle();
    expect(adapter.started).toHaveLength(before);
    expect(rowOf(id).worktree).toBe('present');
    go();
    const refused = { code: 'NOT_SUPPORTED', message: REMOVED };
    expect((await chat).error).toEqual(refused);
    expect((await run).error).toEqual(refused);
    expect(adapter.started).toHaveLength(before);
  });

  it('refuses a message that was on its way when the folder went', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    await end(id);
    const before = adapter.started.length;
    let go = () => {};
    holdExternal(new Promise((resolve) => (go = resolve)));
    const sent = call('chat.send', { sessionId: id, text: 'Go on' });
    await settle();
    // Only that message is held, not the removal's own look for other processes.
    holdExternal(Promise.resolve());
    await archive(id);
    await removed(id);
    go();
    expect((await sent).error).toEqual({ code: 'NOT_SUPPORTED', message: REMOVED });
    expect(adapter.started).toHaveLength(before);
  });

  it('is gone for good when the service stops while it is removed', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    await end(id);
    await archive(id);
    await stop();
    expect(existsSync(rowOf(id).dir)).toBe(false);
    expect(rowOf(id).worktree).toBe('removed');
  });

  it('starts in the folder of a thread that came back before it went', async () => {
    const { ids } = await finished('Parser');
    const id = ids[0]!;
    await end(id);
    await archive(id);
    await moveTo([id], 'active');
    await ok('chat.send', { sessionId: id, text: 'Go on' });
    expect(rowOf(id).worktree).toBe('present');
    expect(existsSync(cwdOf(id))).toBe(true);
  });
});

describe.skipIf(!hasGit)('chats with threads: the machine and the lists', () => {
  useThreadService();

  const machine = async () => {
    await stop();
    mkdirSync(join(dir, 'install', 'current'), { recursive: true });
    await start({
      headless: true,
      host: null,
      platform: 'linux',
      shell: { pty: null },
      remote: { addresses: ['127.0.0.1'], port: 0 },
      update: { installBase: join(dir, 'install'), platform: 'linux', arch: 'x64' },
    });
  };
  const isBusy = async () => (await ok<{ busy: boolean }>('power.status', {})).busy;
  const stoppedByUpdate = async () =>
    (await ok<{ busy?: number }>('update.start', { version: '99.0.0', force: false })).busy;

  it('counts working threads, and queued ones unless their coordinator is held', async () => {
    await machine();
    expect(await isBusy()).toBe(false);
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    expect(await isBusy()).toBe(true);
    expect(await stoppedByUpdate()).toBe(2);
    // Waiting for the owner is no work, as in any chat; the one in line behind it is.
    ask(ids[0]!);
    await eventually(() => stateOf(c, ids[0]!) === 'needsYou');
    expect(await isBusy()).toBe(true);
    await ok('chat.interrupt', { sessionId: c });
    expect(await isBusy()).toBe(false);
    expect(await stoppedByUpdate()).toBe(1);
  });

  it('a thread ends quietly, and its coordinator does not', async () => {
    const { c, ids } = await running('Parser');
    const id = ids[0]!;
    const client = await TestClient.connect(svc!.port, svc!.token);
    const finishedChats = () =>
      client.events.flatMap((e) => (e.event === 'chatFinished' ? [chatOf(e)] : []));
    const before = (await summaryOf(id))!.sortAt!;
    keep(id, cwdOf(id));
    keep(c);
    timers.advance(1000);
    answer(id);
    await eventually(() => reportsTo(c).length === 1);
    expect((await summaryOf(id))!.sortAt).toBeGreaterThan(before);
    // Also after a turn of the owner's own.
    await ok('chat.send', { sessionId: id, text: 'And this' });
    answer(id);
    await settle();
    answer(c, 'All done.');
    await eventually(() => finishedChats().includes(c));
    expect(finishedChats()).toEqual([c]);
    expect((await summaryOf(id))!.unread).toBe(false);
    expect((await summaryOf(c))!.unread).toBe(true);
    expect(client.events.some((e) => tells(e, id))).toBe(true);
    client.close();
  });

  it('a thread whose coordinator was deleted ends as any chat does', async () => {
    const { c, ids } = await running('Parser');
    const id = ids[0]!;
    keep(id, cwdOf(id));
    keep(c);
    await ok('chat.end', { sessionId: c });
    adapter.sessions.delete(c);
    // Asks for a sync of the history, as a new Codex home does.
    await ok('settings.set', { codexHome: join(dir, 'codex') });
    await eventually(async () => (await summaryOf(c)) === undefined);
    const client = await TestClient.connect(svc!.port, svc!.token);
    answer(id, 'Parsed.');
    await eventually(() => client.events.some((e) => e.event === 'chatFinished'));
    expect(client.events.filter((e) => e.event === 'chatFinished').map(chatOf)).toEqual([id]);
    expect((await summaryOf(id))!.unread).toBe(true);
    client.close();
  });

  it('a coordinator wakes no thread in the archive', async () => {
    const { c, ids } = await running('Parser');
    const id = ids[0]!;
    keep(id, cwdOf(id));
    put(cwdOf(id), 'new.txt', 'new\n');
    answer(id);
    await eventually(() => reportsTo(c).length === 1);
    await end(id);
    await decided(id);
    expect(rowOf(id).worktree).toBe('present');
    const processes = adapter.started.length;
    const r = await callThreadTool(tools(c), 'message_thread', { id, text: 'More' });
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0]!.text).toContain('This thread is archived.');
    expect(adapter.started).toHaveLength(processes);
    expect(textsTo(id)).toHaveLength(1);
    expect(rowOf(id).state).toBe('ready');
    expect(bucketOf(id)).toBe('archived');
  });

  it('a thread that asks something still says so', async () => {
    const { ids } = await running('Parser');
    const client = await TestClient.connect(svc!.port, svc!.token);
    ask(ids[0]!);
    await client.waitFor((e) => e.event === 'needsYou' && chatOf(e) === ids[0]);
    client.close();
  });

  it('keeps a report the coordinator had not read when the service was told to stop', async () => {
    const { c, ids } = await running('Parser');
    keep(c);
    keep(ids[0]!, cwdOf(ids[0]!));
    answer(ids[0]!, 'Parsed.');
    await eventually(() => reportsTo(c).length === 1);
    const p = processOf(c);
    await stop();
    // As before: what becomes of the processes is the system's.
    expect(p.closed).toBe(false);
    withDb((db) =>
      expect(new ThreadStore(db.raw).reports(c).map((r) => r.text)).toEqual([
        expect.stringContaining('Parsed.'),
      ]),
    );
  });

  it('does not repeat a report the coordinator had read by then', async () => {
    const { c, ids } = await running('Parser');
    answer(ids[0]!, 'Parsed.');
    await eventually(() => reportsTo(c).length === 1);
    answer(c, 'I see.');
    await settle();
    await stop();
    withDb((db) => expect(new ThreadStore(db.raw).reports(c)).toEqual([]));
  });
});

describe.skipIf(!hasGit)('chats with threads: lists', () => {
  useThreadService();

  const rows = async (extra: object = {}) =>
    (
      await ok<{ items: ChatSummary[] }>('sessions.list', {
        place: { kind: 'active' },
        limit: 50,
        order: 'stable',
        ...extra,
      })
    ).items;

  it('nests threads only for a client that asks, from their first moment on', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'Docs');
    const nested = await rows({ nest: true });
    expect(nested.map((s) => s.sessionId)).toEqual([c]);
    expect(nested[0]!.threads).toMatchObject([
      { sessionId: ids[0], title: 'Parser', state: 'working' },
      { sessionId: ids[1], title: 'Docs', state: 'queued' },
    ]);
    for (const extra of [{}, { nest: false }]) {
      const flat = await rows(extra);
      expect(flat.map((s) => s.sessionId).sort()).toEqual([c, ids[0]!].sort());
      expect(flat.some((s) => s.threads ?? s.threadOf)).toBe(false);
    }
  });

  it('ties a chat read by itself to its threads or its coordinator', async () => {
    const { c, ids } = await running('Parser');
    const title = (await summaryOf(c))!.title;
    const open = async (sessionId: string) =>
      (await ok<{ summary: ChatSummary }>('chat.open', { sessionId, tail: 1 })).summary;
    for (const read of [summaryOf, open]) {
      expect((await read(c))?.threads?.map((t) => t.sessionId)).toEqual(ids);
      expect((await read(ids[0]!))?.threadOf).toEqual({ coordinatorId: c, title });
    }
  });

  it('archives and restores a previous run’s stopped queue entry without moving a real chat', async () => {
    await ok('settings.set', { chatThreadsAtOnce: 1 });
    const { c, ids } = await running('Parser', 'OlderMusic');
    const real = ids[0]!;
    const empty = ids[1]!;
    keep(c);
    keep(real, cwdOf(real));
    await ok('chatThreads.stopAll', { sessionId: c });
    answer(real, 'Stopped', { is_error: true });
    await settle();
    await stop();
    await start();
    await eventually(async () => (await summaryOf(real)) !== undefined);
    const nested = async () => (await summaryOf(c))?.threads;
    const search = () => rows({ nest: true, query: 'OlderMusic' });
    expect((await nested())?.[0]?.canArchive).toBeUndefined();
    expect((await nested())?.[1]).toMatchObject({
      sessionId: empty,
      state: 'stopped',
      hasChat: false,
      canArchive: true,
    });
    expect((await search()).map((r) => r.sessionId)).toEqual([c]);
    expect(await moveStopped([real, empty], 'archived')).toEqual({
      updated: 1,
      skipped: [{ sessionId: real, reason: 'NOT_FOUND' }],
    });
    expect(bucketOf(real)).toBe('active');
    await removed(empty);
    await stop();
    await start();
    await eventually(async () => (await summaryOf(c)) !== undefined);
    expect((await nested())?.map((t) => t.sessionId)).toEqual([real]);
    expect(await search()).toEqual([]);
    expect((await listed(c))[1]).toMatchObject({
      sessionId: empty,
      archived: true,
      canArchive: true,
      hasChat: false,
    });
    expect(await moveStopped([empty], 'active')).toEqual({ updated: 1, skipped: [] });
    expect((await nested())?.map((t) => t.sessionId)).toEqual(ids);
    expect((await listed(c))[1]?.archived).toBeUndefined();
    expect(runs(empty)).toBe(false);
  });

  it('tells of the coordinator when a thread is renamed, moved or deleted', async () => {
    const { c, ids } = await finished('Parser', 'Docs');
    const client = await TestClient.connect(svc!.port, svc!.token);
    const told = async (id: string, act: () => Promise<unknown>) => {
      const from = client.events.length;
      await act();
      await eventually(() => client.events.slice(from).some((e) => tells(e, id) && tells(e, c)));
    };
    await told(ids[0]!, () => ok('meta.update', { sessionId: ids[0], customTitle: 'Renamed' }));
    expect((await rows({ nest: true }))[0]!.threads![0]!.title).toBe('Renamed');
    await told(ids[0]!, () => moveTo([ids[0]!], 'onHold'));
    await told(ids[0]!, () => moveTo([ids[0]!], 'active'));
    // Once for the move, and once for the folder that goes.
    const before = client.events.length;
    await ok('chat.end', { sessionId: ids[0] });
    expect(await archive(ids[0]!)).toEqual({ updated: 1, skipped: [] });
    await eventually(
      () => client.events.slice(before).filter((e) => tells(e, ids[0]!) && tells(e, c)).length >= 2,
    );
    await told(ids[1]!, async () => {
      await ok('chat.end', { sessionId: ids[1] });
      adapter.sessions.delete(ids[1]!);
      // Asks for a sync of the history, as a new Codex home does.
      await ok('settings.set', { codexHome: join(dir, 'codex') });
      await eventually(async () => (await rows({ nest: true }))[0]!.threads!.length === 0);
    });
    await client.close();
  });

  it('renaming the coordinator invalidates only its own row', async () => {
    // Separate from the archive test: background folder removal also invalidates the child.
    const { c } = await finished('Parser');
    const client = await TestClient.connect(svc!.port, svc!.token);
    await client.call('meta.update', { sessionId: c, customTitle: 'Lead' });
    expect(client.events).toContainEqual({ event: 'sessions.changed', data: { sessionIds: [c] } });
    await client.close();
  });

  it('lists chats as ordinary ones when the threads can not be read', async () => {
    const { c, ids } = await running('Parser');
    withDb((db) => db.raw.exec('DROP TABLE chat_threads'));
    const listed = await rows({ nest: true });
    expect(listed.map((s) => s.sessionId).sort()).toEqual([c, ids[0]!].sort());
    await ok('meta.update', { sessionId: c, customTitle: 'Lead' });
    expect((await summaryOf(c))?.title).toBe('Lead');
  });
});
