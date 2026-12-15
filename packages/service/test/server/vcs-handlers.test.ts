/** `git.*` through the router, and the `git` capability in the real service's `hello`. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  FILES_ERRORS,
  GIT_CAPABILITY,
  PULL_REQUESTS_CAPABILITY,
  GIT_ERRORS,
  GIT_METHODS,
  PROTOCOL_VERSION,
  type EventMsg,
} from '@threadgarden/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { startService, type ServiceHandle } from '../../src/main.js';
import { registerVcsHandlers } from '../../src/server/handlers/vcs.js';
import { Router, type HandlerCtx } from '../../src/server/router.js';
import { FakeAdapter } from '../../src/testing/fake-adapter.js';
import { TestClient } from '../e2e/ws-client.js';
import { hasGit, makeRepo, put, tmpProject } from '../vcs/helpers.js';

const ctx: HandlerCtx = { clientId: 'c1', origin: 'local' };
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

const setup = (folders: Record<string, string>) => {
  const router = new Router();
  const events: EventMsg[] = [];
  const home = tmpProject('tg-home-');
  const h = registerVcsHandlers(router, {
    cwdOf: async (id) => folders[id],
    emit: (e) => events.push(e),
    trash: { platform: 'linux', home },
    settleMs: 10_000,
  });
  closers.push(() => h.close());
  let n = 0;
  const call = async (method: string, params: Record<string, unknown>) =>
    (await router.dispatch({ id: String(++n), method, params } as never, ctx)) as {
      result?: unknown;
      error?: { code: string; message: string };
    };
  return { call, events };
};

describe.skipIf(!hasGit)('git.* handlers', () => {
  it('serves every git method', async () => {
    const { call } = setup({});
    for (const method of GIT_METHODS) {
      const r = await call(method, { sessionId: 'nope' });
      expect(r.error?.code, method).not.toBe('METHOD_NOT_FOUND');
    }
  });

  it('answers status, stages, and sends git.changed after a write', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'a.txt', 'b\n');
    const { call, events } = setup({ s1: root });
    expect((await call('github.pullRequests', { sessionId: 's1' })).error?.code).toBe(
      'NO_GITHUB_REMOTE',
    );
    const status = await call('git.status', { sessionId: 's1' });
    expect(status.result).toMatchObject({ branch: 'main', entries: [{ path: 'a.txt' }] });
    expect(events).toEqual([]);
    expect((await call('git.stage', { sessionId: 's1', paths: ['a.txt'] })).result).toEqual({});
    expect(events).toEqual([{ event: 'git.changed', data: { sessionId: 's1' } }]);
    const commit = await call('git.commit', { sessionId: 's1', summary: 'Change', amend: false });
    expect((commit.result as { sha: string }).sha).toMatch(/^[0-9a-f]{40}$/);
    const log = await call('git.log', { sessionId: 's1', skip: 0, limit: 10 });
    expect((log.result as { commits: { summary: string }[] }).commits[0]!.summary).toBe('Change');
  });

  it('sends git.changed after a write that failed too', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const { call, events } = setup({ s1: root });
    const r = await call('git.commit', { sessionId: 's1', summary: 'Nothing', amend: false });
    expect(r.error?.code).toBe(GIT_ERRORS.failed);
    expect(events).toHaveLength(1);
  });

  it('answers NO_PROJECT, NOT_A_REPO and INVALID_PARAMS', async () => {
    const plain = tmpProject();
    const root = makeRepo({ 'a.txt': 'a\n' });
    const { call } = setup({ plain, s1: root });
    expect((await call('git.status', { sessionId: 'nope' })).error?.code).toBe(
      FILES_ERRORS.noProject,
    );
    expect((await call('git.status', { sessionId: 'plain' })).error?.code).toBe(
      GIT_ERRORS.notARepo,
    );
    for (const p of ['../x', '/etc/passwd', '-rf', ':(glob)*', 'a\\b', 'a//b']) {
      expect((await call('git.stage', { sessionId: 's1', paths: [p] })).error?.code, p).toBe(
        'INVALID_PARAMS',
      );
    }
  });

  it('discards an untracked file to the bin it was given', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    put(root, 'new.txt', 'n\n');
    const { call } = setup({ s1: path.join(root) });
    const dry = await call('git.discard', { sessionId: 's1', paths: ['new.txt'], dryRun: true });
    // No freedesktop bin in that home: it would go for good.
    expect(dry.result).toEqual({ trashed: false });
    const r = await call('git.discard', { sessionId: 's1', paths: ['new.txt'], trash: true });
    expect(r.error?.code).toBe(FILES_ERRORS.trashFailed);
  });
});

describe.skipIf(!hasGit)('the git capability', () => {
  it('is in the service’s hello', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'threadgarden-vcs-svc-'));
    const svc: ServiceHandle = await startService({
      dataDir: path.join(dir, 'data'),
      claudeConfigDir: path.join(dir, 'claude-missing'),
      adapter: new FakeAdapter(),
      claude: { path: '/bin/claude', version: '2.1.314' },
      installSignalHandlers: false,
    });
    const c = await TestClient.connect(svc.port, svc.token);
    closers.push(
      () => c.close(),
      () => svc.close(),
      () => rm(dir, { recursive: true, force: true, maxRetries: 5 }),
    );
    const hello = await c.call<{ machine: { capabilities: string[] } }>('hello', {
      protocolVersion: PROTOCOL_VERSION,
      client: 't',
    });
    expect(hello.machine.capabilities).toContain(GIT_CAPABILITY);
    expect(hello.machine.capabilities).toContain(PULL_REQUESTS_CAPABILITY);
  });
});
