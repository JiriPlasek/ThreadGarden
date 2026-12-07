/** `git.fetch`, `.pull` and `.push` against a bare `origin` (and a server that wants a login). */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GIT_ERRORS } from '@threadgarden/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { abortSequence } from '../../src/vcs/sequence.js';
import { fetchAll, pull, push } from '../../src/vcs/remote.js';
import { readStatus } from '../../src/vcs/status.js';
import { cloneOf, commitFiles, hasGit, head, makeRepo, open, sh, withOrigin } from './helpers.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

/** An HTTP server that answers every request with a demand for a login. */
const loginWall = async (): Promise<string> => {
  const server = createServer((_req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="wobble"' });
    res.end('Who are you?');
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/wobble/app.git`;
};

// Each test runs git a dozen times or more; on a Windows runner that's 3–8 s, so 15 s is too tight.
describe.skipIf(!hasGit)('fetch, pull and push', { timeout: 45_000 }, () => {
  it('fetches, then pulls a fast-forward', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    const theirs = commitFiles(other, { 'theirs.txt': 't\n' });
    sh(other, 'push', '-q');
    const repo = await open(root);
    await fetchAll(repo);
    expect(await readStatus(repo)).toMatchObject({ behind: 1, ahead: 0 });
    await pull(repo);
    expect(head(root)).toBe(theirs);
  });

  it('prunes a branch deleted on the remote', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    sh(other, 'push', '-q', 'origin', 'main:gone-soon');
    const repo = await open(root);
    await fetchAll(repo);
    expect(sh(root, 'branch', '-r').trim()).toContain('origin/gone-soon');
    sh(other, 'push', '-q', 'origin', '--delete', 'gone-soon');
    await fetchAll(repo);
    expect(sh(root, 'branch', '-r').trim()).not.toContain('origin/gone-soon');
  });

  it('pushes, and publishes a new branch on the default remote', async () => {
    const { root, origin } = withOrigin();
    const mine = commitFiles(root, { 'mine.txt': 'm\n' });
    const repo = await open(root);
    await push(repo, {});
    expect(sh(origin, 'rev-parse', 'main').trim()).toBe(mine);
    sh(root, 'switch', '-q', '-c', 'topic');
    const topic = commitFiles(root, { 'topic.txt': 't\n' });
    await expect(push(repo, {})).rejects.toMatchObject({ code: GIT_ERRORS.failed });
    await push(repo, { publish: true });
    expect(sh(origin, 'rev-parse', 'topic').trim()).toBe(topic);
    expect(await readStatus(repo)).toMatchObject({
      upstream: 'origin/topic',
      ahead: 0,
      headPushed: true,
    });
  });

  it('never forces through a forced push refspec in the config', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    const theirs = commitFiles(other, { 'theirs.txt': 't\n' });
    sh(other, 'push', '-q');
    commitFiles(root, { 'mine.txt': 'm\n' });
    sh(root, 'config', 'remote.origin.push', '+refs/heads/main:refs/heads/main');
    await expect(push(await open(root), {})).rejects.toMatchObject({ code: GIT_ERRORS.rejected });
    expect(sh(origin, 'rev-parse', 'main').trim()).toBe(theirs);
  });

  it('never mirrors: other branches on the remote stay', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    const kept = commitFiles(other, { 'k.txt': 'k\n' });
    sh(other, 'push', '-q', 'origin', 'HEAD:refs/heads/keep-me');
    sh(root, 'config', 'remote.origin.mirror', 'true');
    const mine = commitFiles(root, { 'mine.txt': 'm\n' });
    await push(await open(root), {});
    expect(sh(origin, 'rev-parse', 'main').trim()).toBe(mine);
    expect(sh(origin, 'rev-parse', 'keep-me').trim()).toBe(kept);
  });

  it('pushes only the current branch, whatever push.default says', async () => {
    const { root, origin } = withOrigin();
    sh(root, 'push', '-q', 'origin', 'main:side');
    const before = sh(origin, 'rev-parse', 'side').trim();
    sh(root, 'switch', '-q', '-c', 'side');
    commitFiles(root, { 'side.txt': 's\n' });
    sh(root, 'switch', '-q', 'main');
    const mine = commitFiles(root, { 'mine.txt': 'm\n' });
    sh(root, 'config', 'push.default', 'matching');
    await push(await open(root), {});
    expect(sh(origin, 'rev-parse', 'main').trim()).toBe(mine);
    expect(sh(origin, 'rev-parse', 'side').trim()).toBe(before);
  });

  it('pushes to an upstream of another name', async () => {
    const { root, origin } = withOrigin();
    sh(root, 'switch', '-q', '-c', 'local-name');
    sh(root, 'branch', '-q', '--set-upstream-to', 'origin/main');
    const mine = commitFiles(root, { 'mine.txt': 'm\n' });
    await push(await open(root), {});
    expect(sh(origin, 'rev-parse', 'main').trim()).toBe(mine);
  });

  it('answers REJECTED when the remote has commits the branch lacks', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    commitFiles(other, { 'theirs.txt': 't\n' });
    sh(other, 'push', '-q');
    commitFiles(root, { 'mine.txt': 'm\n' });
    await expect(push(await open(root), {})).rejects.toMatchObject({ code: GIT_ERRORS.rejected });
  });

  it('answers DIVERGED for a diverged pull with no strategy set, and changes nothing', async () => {
    const { root, origin } = withOrigin();
    const other = cloneOf(origin);
    commitFiles(other, { 'theirs.txt': 't\n' });
    sh(other, 'push', '-q');
    const mine = commitFiles(root, { 'mine.txt': 'm\n' });
    const repo = await open(root);
    await expect(pull(repo)).rejects.toMatchObject({ code: GIT_ERRORS.diverged });
    expect(head(root)).toBe(mine);
    expect((await readStatus(repo)).state).toBe('none');
  });

  it('follows pull.rebase: a conflict leaves the rebase, and Abort brings back the exact HEAD', async () => {
    const { root, origin } = withOrigin({ 'a.txt': 'base\n' });
    const other = cloneOf(origin);
    commitFiles(other, { 'a.txt': 'theirs\n' });
    sh(other, 'push', '-q');
    const mine = commitFiles(root, { 'a.txt': 'mine\n' });
    sh(root, 'config', 'pull.rebase', 'true');
    const repo = await open(root);
    await expect(pull(repo)).rejects.toMatchObject({ code: GIT_ERRORS.conflict });
    const s = await readStatus(repo);
    expect(s.state).toBe('rebasing');
    expect(s.entries).toEqual([
      { path: 'a.txt', index: 'modified', worktree: 'modified', conflicted: true },
    ]);
    await abortSequence(repo);
    expect(head(root)).toBe(mine);
    expect(await readStatus(repo)).toMatchObject({ state: 'none', branch: 'main', entries: [] });
  });

  it('follows pull.rebase=false: a conflict leaves the merge', async () => {
    const { root, origin } = withOrigin({ 'a.txt': 'base\n' });
    const other = cloneOf(origin);
    commitFiles(other, { 'a.txt': 'theirs\n' });
    sh(other, 'push', '-q');
    commitFiles(root, { 'a.txt': 'mine\n' });
    sh(root, 'config', 'pull.rebase', 'false');
    const repo = await open(root);
    await expect(pull(repo)).rejects.toMatchObject({
      code: GIT_ERRORS.conflict,
      message: expect.stringContaining('CONFLICT'),
    });
    expect((await readStatus(repo)).state).toBe('merging');
  });

  it('answers AUTH at once when the remote wants a login the machine lacks', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    sh(root, 'remote', 'add', 'origin', await loginWall());
    // A credential helper that has nothing to give.
    sh(root, 'config', 'credential.helper', '!f() { exit 1; }; f');
    const repo = await open(root);
    const started = Date.now();
    await expect(fetchAll(repo)).rejects.toMatchObject({ code: GIT_ERRORS.auth });
    await expect(push(repo, { publish: true })).rejects.toMatchObject({ code: GIT_ERRORS.auth });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
