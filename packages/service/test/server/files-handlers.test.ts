/** files.* against the real service wiring, a fake adapter and a real temp project. */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import {
  FILES_BLAME_CAPABILITY,
  FILES_CAPABILITY,
  FILES_ERRORS,
  FILES_FORMAT_CAPABILITY,
  FILES_RESOLVE_CAPABILITY,
  FILES_DEFINITION_CAPABILITY,
  FILES_MANAGE_CAPABILITY,
  PROTOCOL_VERSION,
  type FileChanges,
  type FileBlame,
  type FileContent,
  type FileListing,
} from '@threadgarden/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Definitions } from '../../src/files/definition.js';
import { FileIndex } from '../../src/files/file-index.js';
import { ChatFiles } from '../../src/files/changes.js';
import { resolveInProject } from '../../src/files/project-path.js';
import { FILE_TABLES, FilesStore } from '../../src/files/store.js';
import { FileWatches } from '../../src/files/watch.js';
import { startService, type ServiceHandle } from '../../src/main.js';
import { registerFileHandlers } from '../../src/server/handlers/files.js';
import { Router, type HandlerCtx } from '../../src/server/router.js';
import type { SessionMessage } from '../../src/sdk/adapter.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { eventually, TestClient } from '../e2e/ws-client.js';
import { commitAll, hasGit, initRepo, put, tmpProject } from '../files/helpers.js';
import { PROBE, untilWatchLive, writer } from '../watch-live.js';
import { DatabaseSync } from 'node:sqlite';

let dir: string;
let svc: ServiceHandle | undefined;
const clients: TestClient[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'threadgarden-files-svc-'));
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await svc?.close();
  svc = undefined;
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const T0 = Date.parse('2026-12-01T10:00:00Z');

const withChat = (adapter: FakeAdapter, sessionId: string, cwd: string, messages: unknown[] = []) =>
  adapter.sessions.set(sessionId, {
    info: { sessionId, summary: `Chat ${sessionId}`, lastModified: T0, fileSize: 100, cwd },
    messages: messages as SessionMessage[],
  });

const start = async (adapter: FakeAdapter) => {
  svc = await startService({
    dataDir: join(dir, 'data'),
    claudeConfigDir: join(dir, 'claude-missing'),
    adapter,
    claude: { path: '/bin/claude', version: '2.1.314' },
    installSignalHandlers: false,
  });
  return svc;
};

/** The `files.changed` notice `c` got for `rel` (of chat `sessionId`), if any. */
const noticeOf = (c: TestClient, rel: string, sessionId = 'chat-1') =>
  c.events.find(
    (e) =>
      e.event === 'files.changed' &&
      (e.data as { sessionId: string; path: string }).sessionId === sessionId &&
      (e.data as { path: string }).path === rel,
  );

/** Waits until `c`'s watch of the chat folder `root` is live: it hears of `PROBE` there (watched too). */
const live = (c: TestClient, root: string, sessionId = 'chat-1') =>
  untilWatchLive(writer(join(root, PROBE)), () => !!noticeOf(c, PROBE, sessionId));

const connect = async (s: ServiceHandle): Promise<TestClient> => {
  const c = await TestClient.connect(s.port, s.token);
  clients.push(c);
  await c.call('hello', { protocolVersion: PROTOCOL_VERSION, client: 't' });
  return c;
};

describe('files.* in the service', () => {
  it('offers the files capability', async () => {
    const adapter = new FakeAdapter();
    const s = await start(adapter);
    const c = await connect(s);
    const hello = await c.call<{ machine: { capabilities: string[] } }>('hello', {
      protocolVersion: PROTOCOL_VERSION,
      client: 't',
    });
    expect(hello.machine.capabilities).toContain(FILES_CAPABILITY);
    expect(hello.machine.capabilities).toContain(FILES_FORMAT_CAPABILITY);
    expect(hello.machine.capabilities).toContain(FILES_RESOLVE_CAPABILITY);
    expect(hello.machine.capabilities).toContain(FILES_DEFINITION_CAPABILITY);
    expect(hello.machine.capabilities).toContain(FILES_BLAME_CAPABILITY);
    expect(hello.machine.capabilities).toContain(FILES_MANAGE_CAPABILITY);
  });

  it('finds where a name is defined, in the unsaved text or the saved file', async () => {
    const root = tmpProject();
    put(root, 'lib/tools.py', '\ndef tidy(s):\n    return s\n');
    put(root, 'main.py', 'tidy(" a ")\n');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const c = await connect(await start(adapter));
    const want = {
      targets: [{ path: 'lib/tools.py', line: 2, column: 5, preview: 'def tidy(s):' }],
      via: 'search',
    };
    expect(
      await c.call('files.definition', {
        sessionId: 'chat-1',
        path: 'main.py',
        line: 1,
        column: 2,
      }),
    ).toEqual(want);
    expect(
      await c.call('files.definition', {
        sessionId: 'chat-1',
        path: 'main.py',
        line: 2,
        column: 5,
        content: '# unsaved\nx = tidy(1)\n',
      }),
    ).toEqual(want);
    expect(
      (
        await c.raw('files.definition', {
          sessionId: 'chat-1',
          path: '../x.py',
          line: 1,
          column: 1,
        })
      ).error?.code,
    ).toBe(FILES_ERRORS.outsideProject);
    expect(
      (await c.raw('files.definition', { sessionId: 'nope', path: 'a.py', line: 1, column: 1 }))
        .error?.code,
    ).toBe(FILES_ERRORS.noProject);
  });

  it('finds the files a path ends with, and refuses a path outside the folder', async () => {
    const root = tmpProject();
    put(root, 'libs/pay/components/PaymentDetailsDialog.tsx', 'x');
    put(root, 'apps/web/components/Button.tsx', 'x');
    put(root, 'libs/ui/components/Button.tsx', 'x');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const c = await connect(await start(adapter));
    const resolve = (p: string) =>
      c.call<{ matches: string[] }>('files.resolve', { sessionId: 'chat-1', path: p });
    expect(await resolve('components/PaymentDetailsDialog.tsx')).toEqual({
      matches: ['libs/pay/components/PaymentDetailsDialog.tsx'],
    });
    expect((await resolve('components/Button.tsx')).matches.sort()).toEqual([
      'apps/web/components/Button.tsx',
      'libs/ui/components/Button.tsx',
    ]);
    expect(await resolve('components/Nope.tsx')).toEqual({ matches: [] });
    expect(await resolve('./ponents/Button.tsx')).toEqual({ matches: [] });
    for (const out of ['../x/Button.tsx', '/etc/passwd']) {
      expect((await c.raw('files.resolve', { sessionId: 'chat-1', path: out })).error?.code).toBe(
        FILES_ERRORS.outsideProject,
      );
    }
    expect((await c.raw('files.resolve', { sessionId: 'nope', path: 'a.ts' })).error?.code).toBe(
      FILES_ERRORS.noProject,
    );
  });

  it('says how many more files a path ends with than it answers', async () => {
    const root = tmpProject();
    for (let i = 0; i < 25; i++) put(root, `p${String(i).padStart(2, '0')}/index.ts`, 'x');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const c = await connect(await start(adapter));
    const r = await c.call<{ matches: string[]; more?: number }>('files.resolve', {
      sessionId: 'chat-1',
      path: 'index.ts',
    });
    expect(r.matches).toHaveLength(20);
    expect(r.more).toBe(5);
  });

  it.skipIf(!hasGit)("blames a chat's file", async () => {
    const root = tmpProject();
    initRepo(root);
    put(root, 'src/a.ts', 'one\ntwo\n');
    const commit = commitAll(root, 'Add a');
    put(root, 'src/a.ts', 'one\nmine\n');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const c = await connect(await start(adapter));
    const r = await c.call<FileBlame>('files.blame', { sessionId: 'chat-1', path: 'src/a.ts' });
    expect(r.lines).toEqual([{ commit }, { commit: null }]);
    expect(r.commits[commit]).toMatchObject({ author: 'T', summary: 'Add a' });
    expect((await c.raw('files.blame', { sessionId: 'nope', path: 'a.ts' })).error?.code).toBe(
      FILES_ERRORS.noProject,
    );
  });

  it("formats a chat's file with the project's formatter, without writing it", async () => {
    const root = tmpProject();
    put(root, '.prettierrc', '{}');
    put(
      root,
      'node_modules/prettier/package.json',
      JSON.stringify({ name: 'prettier', bin: 'p.js' }),
    );
    put(
      root,
      'node_modules/prettier/p.js',
      "let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => process.stdout.write(s.toUpperCase()));",
    );
    put(root, 'src/a.ts', 'on disk\r\n');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const c = await connect(await start(adapter));
    const r = await c.call<{ content: string | null; tools: string[] }>('files.format', {
      sessionId: 'chat-1',
      path: 'src/a.ts',
      content: 'mine\r\n',
      eol: 'crlf',
    });
    expect(r).toEqual({ content: 'MINE\r\n', tools: ['prettier'] });
    expect(readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('on disk\r\n');
    const none = await c.call('files.format', {
      sessionId: 'chat-1',
      path: 'notes.txt',
      content: 'x',
      eol: 'lf',
    });
    expect(none).toEqual({ content: null, tools: [] });
    expect(
      (await c.raw('files.format', { sessionId: 'nope', path: 'a.ts', content: '', eol: 'lf' }))
        .error?.code,
    ).toBe(FILES_ERRORS.noProject);
  });

  it("lists, reads and saves a chat's files, and refuses a stale save", async () => {
    const root = tmpProject();
    put(root, 'src/a.ts', 'one\r\n');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const c = await connect(await start(adapter));
    const top = await c.call<FileListing>('files.list', { sessionId: 'chat-1', path: '' });
    expect(top.entries.map((e) => e.name)).toEqual(['src']);
    const read = await c.call<FileContent>('files.read', { sessionId: 'chat-1', path: 'src/a.ts' });
    expect(read).toMatchObject({ kind: 'text', content: 'one\r\n', eol: 'crlf' });
    if (read.kind !== 'text') throw new Error('text');

    // Claude edits the file meanwhile: the user's save is refused.
    writeFileSync(path.join(root, 'src', 'a.ts'), 'claude\r\n');
    const stale = await c.raw('files.write', {
      sessionId: 'chat-1',
      path: 'src/a.ts',
      content: 'mine\r\n',
      version: read.version,
    });
    expect(stale.error?.code).toBe(FILES_ERRORS.changedOnDisk);
    expect(readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('claude\r\n');

    const fresh = await c.call<FileContent>('files.read', {
      sessionId: 'chat-1',
      path: 'src/a.ts',
    });
    const saved = await c.call<{ version: string }>('files.write', {
      sessionId: 'chat-1',
      path: 'src/a.ts',
      content: 'mine\r\n',
      version: fresh.version,
    });
    expect(saved.version).not.toBe(fresh.version);
    expect(readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('mine\r\n');
  });

  it('answers NO_PROJECT for a chat it does not know, OUTSIDE_PROJECT for a path out', async () => {
    const root = tmpProject();
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const c = await connect(await start(adapter));
    expect((await c.raw('files.list', { sessionId: 'nope', path: '' })).error?.code).toBe(
      FILES_ERRORS.noProject,
    );
    expect((await c.raw('files.read', { sessionId: 'chat-1', path: '../x' })).error?.code).toBe(
      FILES_ERRORS.outsideProject,
    );
  });

  it('lists the files the chat edited from its transcript', async () => {
    const root = tmpProject();
    put(root, 'src/a.ts', 'x');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root, [
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 'chat-1',
        timestamp: new Date(T0).toISOString(),
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'Edit',
              input: { file_path: join(root, 'src', 'a.ts') },
            },
          ],
        },
        parent_tool_use_id: null,
      },
    ]);
    const c = await connect(await start(adapter));
    const changes = await c.call<FileChanges>('files.changes', { sessionId: 'chat-1' });
    expect(changes.edited).toEqual([{ path: 'src/a.ts', change: 'modified', at: T0 }]);
    expect(changes.sinceStart).toBeNull();
  });

  it('sends files.changed to the watching connection only', async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', '1');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const s = await start(adapter);
    const watcher = await connect(s);
    const other = await connect(s);
    await watcher.call('files.watch', { sessionId: 'chat-1', paths: ['a.ts', PROBE] });
    await live(watcher, root);
    writeFileSync(file, '22');
    await eventually(() => noticeOf(watcher, 'a.ts'), 10_000);
    expect(other.events.filter((e) => e.event === 'files.changed')).toEqual([]);
  });

  it("tells about the Changed list's files too (files.watch's changed)", async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', '1');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    const c = await connect(await start(adapter));
    await c.call('files.watch', { sessionId: 'chat-1', paths: [], changed: ['a.ts', PROBE] });
    await live(c, root);
    writeFileSync(file, '22');
    await eventually(() => noticeOf(c, 'a.ts'), 10_000);
  });

  it('stops telling about an archived chat’s files', async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', '1');
    const adapter = new FakeAdapter();
    withChat(adapter, 'chat-1', root);
    withChat(adapter, 'chat-2', root);
    const c = await connect(await start(adapter));
    // Watched by chat-1 first: its notice would come first.
    await c.call('files.watch', { sessionId: 'chat-1', paths: ['a.ts'] });
    await c.call('files.watch', { sessionId: 'chat-2', paths: ['a.ts', PROBE] });
    await eventually(async () => {
      const r = await c.call<{ updated: number }>('chat.setBucket', {
        sessionIds: ['chat-1'],
        bucket: 'archived',
      });
      return r.updated === 1;
    }, 10_000);
    await live(c, root, 'chat-2');
    writeFileSync(file, '22');
    await eventually(() => noticeOf(c, 'a.ts', 'chat-2'), 10_000);
    expect(
      c.events.filter(
        (e) =>
          e.event === 'files.changed' && (e.data as { sessionId: string }).sessionId === 'chat-1',
      ),
    ).toEqual([]);
  });

  it('snapshots a file when a live turn starts editing it (its baseline)', async () => {
    const root = tmpProject();
    const file = put(root, 'a.ts', 'before\n');
    const adapter = new FakeAdapter();
    const c = await connect(await start(adapter));
    const { sessionId } = await c.call<{ sessionId: string }>('chat.create', {
      cwd: root,
      text: 'edit it',
    });
    const live = adapter.lastSession();
    live.emit({
      type: 'assistant',
      session_id: sessionId,
      uuid: 'u1',
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu1',
            name: 'Edit',
            input: { file_path: file, old_string: 'before', new_string: 'after' },
          },
        ],
      },
    } as never);
    await eventually(async () => {
      const b = await c.call<{ kind: string; content?: string }>('files.baseline', {
        sessionId,
        path: 'a.ts',
        source: 'edited',
      });
      return b.kind === 'text' && b.content === 'before\n';
    }, 10_000);
  });
});

describe('files.watch and the connection', () => {
  it("drops the connection's watches when it closes", async () => {
    const root = tmpProject();
    put(root, 'a.ts');
    const db = new DatabaseSync(':memory:');
    db.exec(FILE_TABLES);
    const watches = new FileWatches({
      resolve: (cwd, rel) => resolveInProject(cwd, rel, { allowMissing: true }),
    });
    const router = new Router();
    registerFileHandlers(router, {
      index: new FileIndex(),
      files: {
        cwdOf: async () => root,
        chatFiles: new ChatFiles({
          store: new FilesStore(db),
          transcripts: { main: async () => [] },
          now: () => T0,
        }),
        watches,
        definitions: new Definitions({ index: new FileIndex() }),
      },
    });
    const closers: (() => void)[] = [];
    const ctx: HandlerCtx = {
      clientId: 'c1',
      origin: 'remote',
      deviceId: 'd',
      send: () => {},
      onClose: (cb) => closers.push(cb),
    };
    const res = await router.dispatch(
      { id: 1, method: 'files.watch', params: { sessionId: 's', paths: ['a.ts'] } },
      ctx,
    );
    expect(res).toEqual({ id: 1, result: {} });
    expect(watches.watchedFolders()).toEqual([root]);
    // A second watch call does not add a second close hook.
    await router.dispatch(
      { id: 2, method: 'files.watch', params: { sessionId: 's', paths: ['a.ts'] } },
      ctx,
    );
    expect(closers).toHaveLength(1);
    closers[0]!();
    expect(watches.watchedFolders()).toEqual([]);
    watches.close();
  });
});

describe('files.rename, files.delete and files.mkdir (files-manage)', () => {
  /** The handlers on a router, a real project, and one connection watching files. */
  const setup = (root: string, platform: NodeJS.Platform = 'linux') => {
    const db = new DatabaseSync(':memory:');
    db.exec(FILE_TABLES);
    const watches = new FileWatches({
      resolve: (cwd, rel) => resolveInProject(cwd, rel, { allowMissing: true }),
    });
    const index = new FileIndex();
    const invalidate = vi.spyOn(index, 'invalidate');
    const router = new Router();
    registerFileHandlers(router, {
      index,
      files: {
        cwdOf: async () => root,
        chatFiles: new ChatFiles({
          store: new FilesStore(db),
          transcripts: { main: async () => [] },
          now: () => T0,
        }),
        watches,
        definitions: new Definitions({ index: new FileIndex() }),
        // No bin: a headless Linux server.
        trash: { platform, home: tmpProject('tg-home-') },
      },
    });
    const sent: { event: string; data: unknown }[] = [];
    const ctx: HandlerCtx = {
      clientId: 'c1',
      origin: 'remote',
      deviceId: 'd',
      send: (e) => void sent.push(e as { event: string; data: unknown }),
      onClose: () => {},
    };
    let id = 0;
    const call = (method: string, params: Record<string, unknown>) =>
      router.dispatch({ id: ++id, method, params: { sessionId: 's', ...params } } as never, ctx);
    const notices = () => sent.filter((e) => e.event === 'files.changed').map((e) => e.data);
    return { call, notices, invalidate, close: () => watches.close() };
  };

  it('renames, telling the watchers of the old path at once, and forgets the file list', async () => {
    const root = tmpProject();
    put(root, 'src/a.ts', 'A');
    put(root, 'b.ts', 'B');
    const t = setup(root);
    await t.call('files.watch', { paths: ['src/a.ts', 'b.ts'] });
    expect(await t.call('files.rename', { from: 'src', to: 'lib' })).toMatchObject({ result: {} });
    expect(readFileSync(join(root, 'lib', 'a.ts'), 'utf8')).toBe('A');
    expect(t.notices()).toEqual([{ sessionId: 's', path: 'src/a.ts', version: null }]);
    expect(t.invalidate).toHaveBeenCalledWith(root);
    t.close();
  });

  it('never overwrites: EXISTS', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'A');
    put(root, 'b.ts', 'B');
    const t = setup(root);
    expect(await t.call('files.rename', { from: 'a.ts', to: 'b.ts' })).toMatchObject({
      error: { code: FILES_ERRORS.exists },
    });
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toBe('B');
    t.close();
  });

  it('deletes (for good without a bin), and dryRun only says where it would go', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'A');
    const t = setup(root);
    await t.call('files.watch', { paths: ['a.ts'] });
    expect(await t.call('files.delete', { path: 'a.ts', dryRun: true })).toMatchObject({
      result: { trashed: false },
    });
    expect(existsSync(join(root, 'a.ts'))).toBe(true);
    expect(t.notices()).toEqual([]);
    expect(await t.call('files.delete', { path: 'a.ts' })).toMatchObject({
      result: { trashed: false },
    });
    expect(existsSync(join(root, 'a.ts'))).toBe(false);
    expect(t.notices()).toEqual([{ sessionId: 's', path: 'a.ts', version: null }]);
    t.close();
  });

  it("refuses the chat's folder itself", async () => {
    const root = tmpProject();
    put(root, 'a.ts');
    const t = setup(root);
    for (const [method, params] of [
      ['files.delete', { path: '' }],
      ['files.rename', { from: '.', to: 'x' }],
      ['files.mkdir', { path: '' }],
    ] as const) {
      expect(await t.call(method, params), method).toMatchObject({
        error: { code: FILES_ERRORS.outsideProject },
      });
    }
    expect(readdirSync(root)).toEqual(['a.ts']);
    t.close();
  });

  it('trash: true is TRASH_FAILED without a bin, and nothing is deleted', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'A');
    const t = setup(root);
    expect(await t.call('files.delete', { path: 'a.ts', trash: true })).toMatchObject({
      error: { code: FILES_ERRORS.trashFailed },
    });
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('A');
    expect(await t.call('files.delete', { path: 'a.ts', trash: false })).toMatchObject({
      result: { trashed: false },
    });
    expect(existsSync(join(root, 'a.ts'))).toBe(false);
    t.close();
  });

  it('on a Windows disk, a new file, folder or name Windows would not keep is INVALID_NAME', async () => {
    const root = tmpProject();
    put(root, 'a.ts', 'A');
    const t = setup(root, 'win32');
    for (const [method, params] of [
      ['files.write', { path: 'notes.', content: '', version: null }],
      ['files.write', { path: 'aux.md', content: '', version: null }],
      ['files.mkdir', { path: 'dir ' }],
      ['files.rename', { from: 'a.ts', to: 'a.ts.' }],
    ] as const) {
      expect(await t.call(method, params), method).toMatchObject({
        error: { code: FILES_ERRORS.invalidName },
      });
    }
    expect(readdirSync(root)).toEqual(['a.ts']);
    t.close();
  });

  it('makes a folder with its parents; EXISTS when taken', async () => {
    const root = tmpProject();
    const t = setup(root);
    expect(await t.call('files.mkdir', { path: 'a/b' })).toMatchObject({ result: {} });
    expect(existsSync(join(root, 'a', 'b'))).toBe(true);
    expect(await t.call('files.mkdir', { path: 'a/b' })).toMatchObject({
      error: { code: FILES_ERRORS.exists },
    });
    t.close();
  });
});
