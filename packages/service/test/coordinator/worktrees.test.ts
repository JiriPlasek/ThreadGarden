import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ThreadRow } from '../../src/coordinator/store.js';
import { quietArgs, Worktrees, type Origin } from '../../src/coordinator/worktrees.js';
import { createGitRunner, GitError, type GitRunner } from '../../src/files/git.js';
import { Vcs } from '../../src/vcs/repo.js';
import { commitFiles, hasGit, head, hook, makeRepo, put, sh, tmpProject } from '../vcs/helpers.js';

const errors: string[] = [];
const setup = (files: Record<string, string> = { 'a.txt': 'one\ntwo\n' }, vcs = new Vcs()) => {
  errors.length = 0;
  const repo = makeRepo(files);
  const root = path.join(tmpProject('tg-trees-'), 'worktrees');
  return {
    repo,
    root,
    trees: new Worktrees({ vcs, root, onError: (e) => errors.push(String(e)) }),
  };
};

/** A new worktree for `title`, and the row a coordinator would store for it. */
const made = async (
  trees: Worktrees,
  repo: string,
  title = 'Work',
): Promise<{ o: Origin; row: ThreadRow; dir: string }> => {
  const o = await trees.origin(repo);
  const t = await trees.create(o, title);
  const row = { repo: o.repo, base: o.base, ...t } as ThreadRow;
  return { o, row, dir: t.dir };
};

const branches = (repo: string): string[] =>
  sh(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean);

const worktreeCount = (repo: string): number =>
  sh(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree ')).length;

/** git as the service runs it, with `around` in the way. */
const vcsWith = (around: (args: string[], run: () => Promise<Buffer>) => Promise<Buffer>): Vcs => {
  const real = createGitRunner({ baseArgs: ['-c', 'safe.directory='] });
  const run: GitRunner = (args, cwd, opts) => around(args, () => real(args, cwd, opts));
  return new Vcs({ run });
};

describe.skipIf(!hasGit)('origin', () => {
  it('names the repository, the subfolder, the commit and uncommitted work', async () => {
    const { repo, trees } = setup({ 'sub/a.txt': 'a\n' });
    const sub = path.join(repo, 'sub');
    expect(await trees.origin(sub)).toEqual({
      repo,
      prefix: 'sub',
      base: head(repo),
      dirty: false,
      copies: [],
    });
    put(repo, 'new.txt', 'x\n');
    expect((await trees.origin(sub)).dirty).toBe(true);
  });

  it('needs a repository with a commit', async () => {
    const { trees } = setup();
    const refusal = {
      code: 'THREADS_NO_GIT',
      message: 'Threads need a git repository with at least one commit.',
    };
    await expect(trees.origin(tmpProject())).rejects.toMatchObject(refusal);
    await expect(trees.origin(makeRepo())).rejects.toMatchObject(refusal);
  });
});

describe.skipIf(!hasGit)('create', () => {
  it('names a taken branch with a number', async () => {
    const { repo, trees } = setup();
    const o = await trees.origin(repo);
    expect((await trees.create(o, 'Fix: the Add!')).branch).toBe('threads/fix-the-add');
    expect((await trees.create(o, 'Fix: the Add!')).branch).toBe('threads/fix-the-add-2');
  });

  it.each(['threads', 'Threads'])('works beside a branch named %s', async (name) => {
    const { repo, trees } = setup();
    sh(repo, 'branch', name);
    const { row, dir } = await made(trees, repo, 'Fix it');
    expect(row.branch).toBe('threads-fix-it');
    expect(sh(dir, 'branch', '--show-current').trim()).toBe('threads-fix-it');
    expect((await trees.create(await trees.origin(repo), 'Fix it')).branch).toBe(
      'threads-fix-it-2',
    );
    expect(await trees.remove(row, 'main')).toEqual({ worktree: 'removed', branchKept: false });
    expect(branches(repo)).toContain(name);
  });

  it('lets git pass the length Windows allows a path, there only', () => {
    expect(quietArgs('win32')).toContain('core.longpaths=true');
    expect(quietArgs('linux')).not.toContain('core.longpaths=true');
  });

  it('gives two repositories distinct folders for the same branch name', async () => {
    const { repo, trees } = setup();
    const first = await made(trees, repo);
    const other = await made(trees, makeRepo({ 'b.txt': 'b\n' }));
    expect(other.dir).not.toBe(first.dir);
    expect(other.row.branch).toBe('threads/work');
  });

  it.each([
    ['--upload-pack=touch x', 'upload-pack-touch-x'],
    ['../../outside', 'outside'],
    ['ěšč !!', 'thread'],
    ['CON', 'thread'],
    [`${'a'.repeat(39)} bcd`, 'a'.repeat(39)],
  ])('makes a safe name of %j', async (title, name) => {
    const { repo, trees, root } = setup();
    const t = await trees.create(await trees.origin(repo), title);
    expect(t.branch).toBe(`threads/${name}`);
    expect(t.cwd).toBe(t.dir);
    expect(path.dirname(t.dir)).toBe(root);
    expect(path.basename(t.dir)).toMatch(/^[a-z0-9-]+-[0-9a-f]{16}$/);
    expect(path.basename(t.dir).length).toBeLessThanOrEqual(40);
  });

  it('starts at the base in the same subfolder, tracked or not', async () => {
    const { repo, trees } = setup({ 'sub/a.txt': 'a\n' });
    const o = await trees.origin(path.join(repo, 'sub'));
    commitFiles(repo, { 'later.txt': 'x\n' });
    const t = await trees.create(o, 'Sub');
    expect(t.cwd).toBe(path.join(t.dir, 'sub'));
    expect(head(t.dir)).toBe(o.base);
    put(repo, 'fresh/x.txt', 'x\n');
    const fresh = await trees.create(await trees.origin(path.join(repo, 'fresh')), 'Fresh');
    expect(existsSync(fresh.cwd)).toBe(true);
  });

  it('copies the ignored local files and .worktreeinclude matches', async () => {
    const { repo, trees } = setup({
      '.gitignore': 'CLAUDE.local.md\n.claude/settings.local.json\n*.env\nsecrets/\n',
    });
    put(repo, 'tracked.env', 'committed\n');
    sh(repo, 'add', '-f', 'tracked.env');
    sh(repo, 'commit', '-q', '-m', 'Tracked');
    put(repo, 'CLAUDE.local.md', 'local\n');
    put(repo, '.claude/settings.local.json', '{}\n');
    put(repo, '.worktreeinclude', '*.env\nsecrets/\nplain.txt\n');
    put(repo, 'app.env', 'A=1\n');
    put(repo, 'secrets/key', 'k\n');
    put(repo, 'plain.txt', 'not ignored\n');
    put(repo, 'tracked.env', 'edited\n');
    const o = await trees.origin(repo);
    expect([...o.copies].sort()).toEqual([
      '.claude/settings.local.json',
      'CLAUDE.local.md',
      'app.env',
      'secrets/key',
    ]);
    const t = await trees.create(o, 'Copy');
    expect(readFileSync(path.join(t.dir, 'CLAUDE.local.md'), 'utf8')).toBe('local\n');
    expect(readFileSync(path.join(t.dir, 'secrets', 'key'), 'utf8')).toBe('k\n');
    expect(readFileSync(path.join(t.dir, 'tracked.env'), 'utf8')).toBe('committed\n');
    expect(existsSync(path.join(t.dir, 'plain.txt'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('copies no symlink and nothing under one', async () => {
    const { repo, trees } = setup({ '.gitignore': '*.env\nlinked\n' });
    const away = tmpProject();
    put(away, 'x.env', 'secret\n');
    symlinkSync(path.join(away, 'x.env'), path.join(repo, 'link.env'));
    symlinkSync(away, path.join(repo, 'linked'));
    put(repo, '.worktreeinclude', '*.env\nlinked\n');
    const o = await trees.origin(repo);
    expect(o.copies).toEqual([]);
    // The folder was swapped for a link after the plan listed the file.
    const t = await trees.create({ ...o, copies: ['link.env', 'linked/x.env'] }, 'Links');
    expect(existsSync(path.join(t.dir, 'link.env'))).toBe(false);
    expect(existsSync(path.join(t.dir, 'linked'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('writes no copy through a link of the base', async () => {
    const { repo, trees } = setup({ 'a.txt': 'a\n' });
    const away = tmpProject();
    symlinkSync(away, path.join(repo, 'cfg'));
    commitFiles(repo, { '.gitignore': '*.env\n' });
    const o = await trees.origin(repo);
    rmSync(path.join(repo, 'cfg'));
    put(repo, 'cfg/x.env', 'secret\n');
    await trees.create({ ...o, copies: ['cfg/x.env'] }, 'Through');
    expect(existsSync(path.join(away, 'x.env'))).toBe(false);
  });

  it('keeps no copy the worktree would not ignore', async () => {
    const { repo, trees } = setup();
    // Ignored only by a .gitignore that is not committed: the thread would commit it.
    put(repo, '.gitignore', 'CLAUDE.local.md\n');
    put(repo, 'CLAUDE.local.md', 'private\n');
    const o = await trees.origin(repo);
    expect(o.copies).toEqual(['CLAUDE.local.md']);
    const t = await trees.create(o, 'Unignored');
    expect(existsSync(path.join(t.dir, 'CLAUDE.local.md'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'leaves nothing behind when a copy fails',
    async () => {
      const { repo, trees, root } = setup({ '.gitignore': 'CLAUDE.local.md\n' });
      chmodSync(put(repo, 'CLAUDE.local.md', 'x\n'), 0o000);
      await expect(trees.create(await trees.origin(repo), 'Fail')).rejects.toThrow();
      expect(branches(repo)).toEqual(['main']);
      expect(worktreeCount(repo)).toBe(1);
      expect(readdirSync(root)).toEqual([]);
    },
  );

  it('leaves nothing behind when git fails after making the worktree', async () => {
    const vcs = vcsWith(async (args, run) => {
      const out = await run();
      if (args.includes('add')) throw new GitError('no', 1, 'error: no', 'exit');
      return out;
    });
    const { repo, trees, root } = setup(undefined, vcs);
    await expect(trees.create(await trees.origin(repo), 'Fail')).rejects.toMatchObject({
      code: 'GIT_FAILED',
    });
    expect(branches(repo)).toEqual(['main']);
    expect(worktreeCount(repo)).toBe(1);
    expect(readdirSync(root)).toEqual([]);
  });

  it('leaves an older entry and its commits alone, and takes another name', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    sh(row.dir, 'switch', '-q', '--detach');
    const only = commitFiles(row.dir, { 'c.txt': 'c\n' });
    rmSync(row.dir, { recursive: true });
    expect(await trees.remove(row, 'main')).toEqual({ worktree: 'removed', branchKept: false });
    const again = await made(trees, repo);
    expect(again.dir).not.toBe(row.dir);
    expect(worktreeCount(repo)).toBe(3);
    expect(sh(repo, 'fsck', '--unreachable', '--no-progress')).not.toContain(only);
  });

  it('cleans up the locked entry a killed checkout leaves', async () => {
    const vcs = vcsWith(async (args, run) => {
      const out = await run();
      if (args.includes('worktree') && args.includes('add')) {
        const dir = args.at(-2)!;
        sh(dir, 'worktree', 'lock', '--reason', 'initializing', dir);
        throw new GitError('git timed out', null, '', 'timeout');
      }
      return out;
    });
    const { repo, trees, root } = setup(undefined, vcs);
    await expect(trees.create(await trees.origin(repo), 'Slow')).rejects.toMatchObject({
      code: 'GIT_FAILED',
    });
    expect(worktreeCount(repo)).toBe(1);
    expect(branches(repo)).toEqual(['main']);
    expect(readdirSync(root)).toEqual([]);
  });

  it('is not blocked by an older locked entry, and leaves it', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    sh(row.dir, 'switch', '-q', '--detach');
    sh(repo, 'branch', '-q', '-D', row.branch);
    sh(repo, 'worktree', 'lock', row.dir);
    rmSync(row.dir, { recursive: true });
    expect((await made(trees, repo)).dir).not.toBe(row.dir);
    expect(sh(repo, 'worktree', 'list', '--porcelain')).toContain('locked');
    expect(worktreeCount(repo)).toBe(3);
  });

  it('runs no hook', async () => {
    const { repo, trees } = setup();
    for (const name of ['post-checkout', 'post-index-change', 'reference-transaction']) {
      hook(repo, name, `echo ran >> "${path.join(repo, 'ran')}"`);
    }
    await trees.create(await trees.origin(repo), 'Quiet');
    expect(existsSync(path.join(repo, 'ran'))).toBe(false);
  });
});

describe.skipIf(!hasGit)('changes, files and diff', () => {
  const worked = async () => {
    const s = setup();
    const { dir, o } = await made(s.trees, s.repo);
    commitFiles(dir, { 'b.txt': '1\n2\n' });
    put(dir, 'a.txt', 'one\nTWO\n');
    put(dir, 'new.txt', 'x\ny\nz\n');
    return { ...s, dir, base: o.base };
  };

  it('counts committed, uncommitted and untracked lines together', async () => {
    const { trees, dir, base } = await worked();
    const index = sh(dir, 'status', '--porcelain');
    expect(await trees.changes(dir, base)).toEqual({
      files: 3,
      added: 6,
      removed: 1,
      uncommitted: true,
    });
    expect(await trees.files(dir, base)).toEqual([
      { path: 'a.txt', added: 1, removed: 1 },
      { path: 'b.txt', added: 2, removed: 0 },
      { path: 'new.txt', added: 3, removed: 0 },
    ]);
    // The worktree's own index is left alone.
    expect(sh(dir, 'status', '--porcelain')).toBe(index);
  });

  it('waits for a background snapshot to clean up its temporary index at shutdown', async () => {
    const { trees, dir, base } = await worked();
    const order: string[] = [];
    const files = trees.files(dir, base).then(() => order.push('cleaned'));
    await trees.snapshotsSettled();
    order.push('shutdown');
    await files;
    expect(order).toEqual(['cleaned', 'shutdown']);
  });

  it('counts no lines for a binary file', async () => {
    const { repo, trees } = setup();
    const { dir, o } = await made(trees, repo);
    put(dir, 'blob.bin', Buffer.from([0, 1, 10, 10]));
    expect(await trees.files(dir, o.base)).toEqual([{ path: 'blob.bin', added: 0, removed: 0 }]);
  });

  it('shows one file, untracked ones too', async () => {
    const { trees, dir, base } = await worked();
    expect(await trees.diff(dir, base, 'a.txt')).toContain('-two\n+TWO\n');
    const added = await trees.diff(dir, base, 'new.txt');
    expect(added).toContain('+x\n+y\n+z\n');
    expect(added).not.toContain('a.txt');
  });

  it('takes the path literally and stays in the worktree', async () => {
    const { trees, dir, base } = await worked();
    expect(await trees.diff(dir, base, '*.txt')).toBe('');
    for (const bad of ['../a.txt', '/etc/passwd', ':(top)a.txt', '.', '']) {
      await expect(trees.diff(dir, base, bad)).rejects.toMatchObject({
        code: 'OUTSIDE_PROJECT',
      });
    }
  });

  it('refuses a folder that is not one of its worktrees', async () => {
    const { repo, trees, root } = setup();
    const { o } = await made(trees, repo);
    await expect(trees.changes(repo, o.base)).rejects.toMatchObject({ code: 'OUTSIDE_PROJECT' });
    await expect(trees.changes(root, o.base)).rejects.toMatchObject({ code: 'OUTSIDE_PROJECT' });
  });
});

describe.skipIf(!hasGit)('core.fsmonitor', () => {
  it('runs no configured program', async () => {
    const { repo, trees } = setup();
    const ran = path.join(repo, '.git', 'ran');
    hook(repo, 'watcher', `echo ran >> "${ran.replaceAll('\\', '/')}"`);
    const watcher = path.join(repo, '.git', 'hooks', 'watcher').replaceAll('\\', '/');
    sh(repo, 'config', 'core.fsmonitor', `"${watcher}"`);
    sh(repo, 'status');
    expect(existsSync(ran)).toBe(true);
    rmSync(ran);
    const { row, o } = await made(trees, repo);
    put(row.dir, 'new.txt', 'x\n');
    await trees.changes(row.dir, o.base);
    await trees.diff(row.dir, o.base, 'new.txt');
    await trees.commit(row.dir, row.branch, 'Work');
    await trees.merged(repo, row.branch, 'main');
    await trees.remove(row, 'main');
    expect(existsSync(ran)).toBe(false);
  });
});

describe.skipIf(!hasGit)('commit', () => {
  it('takes changed and untracked files and runs no hook', async () => {
    const { repo, trees } = setup();
    const { dir, o } = await made(trees, repo);
    for (const name of ['pre-commit', 'commit-msg', 'post-commit', 'post-index-change']) {
      hook(repo, name, `echo ran >> "${path.join(repo, 'ran')}"\nexit 1`);
    }
    put(dir, 'a.txt', 'changed\n');
    put(dir, 'new.txt', 'x\n');
    await trees.changes(dir, o.base);
    expect(await trees.commit(dir, 'threads/work', '-m is only text')).toBe(true);
    expect(existsSync(path.join(repo, 'ran'))).toBe(false);
    expect(sh(dir, 'status', '--porcelain')).toBe('');
    expect(sh(dir, 'log', '-1', '--format=%s').trim()).toBe('-m is only text');
    expect(await trees.commit(dir, 'threads/work', 'Again')).toBe(false);
  });

  it('refuses while a merge is unfinished, and changes nothing', async () => {
    const { repo, trees } = setup();
    const { dir } = await made(trees, repo);
    commitFiles(repo, { 'a.txt': 'theirs\n' });
    commitFiles(dir, { 'a.txt': 'ours\n' });
    expect(() => sh(dir, 'merge', '-q', 'main')).toThrow();
    put(dir, 'new.txt', 'x\n');
    const state = () => [
      head(dir),
      sh(dir, 'ls-files', '-s'),
      sh(dir, 'status', '--porcelain'),
      readFileSync(path.join(dir, 'a.txt'), 'utf8'),
    ];
    const before = state();
    await expect(trees.commit(dir, 'threads/work', 'No')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'This thread has an unfinished merge. Ask it to finish the merge first.',
    });
    expect(state()).toEqual(before);
  });

  it('refuses on another branch', async () => {
    const { repo, trees } = setup();
    const { dir, o } = await made(trees, repo);
    sh(dir, 'switch', '-q', '-c', 'elsewhere');
    put(dir, 'new.txt', 'x\n');
    await expect(trees.commit(dir, 'threads/work', 'No')).rejects.toMatchObject({
      code: 'GIT_FAILED',
    });
    expect(head(dir)).toBe(o.base);
  });

  it('refuses a folder outside its root', async () => {
    const { repo, trees } = setup();
    put(repo, 'new.txt', 'x\n');
    await expect(trees.commit(repo, 'main', 'No')).rejects.toMatchObject({
      code: 'OUTSIDE_PROJECT',
    });
  });
});

describe.skipIf(!hasGit)('landed', () => {
  it('is true only for commits past the base that the folder has checked out', async () => {
    const { repo, trees } = setup();
    const { o, row } = await made(trees, repo);
    const landed = () => trees.landed(row.repo, row.branch, row.base);
    // Nothing of its own, also once the folder went on.
    expect(await landed()).toBe(false);
    commitFiles(repo, { 'b.txt': 'b\n' });
    expect(await landed()).toBe(false);
    commitFiles(row.dir, { 'c.txt': 'c\n' });
    expect(await landed()).toBe(false);
    sh(repo, 'switch', '-q', '-c', 'other');
    sh(repo, 'merge', '-q', '--no-ff', '-m', 'Merge', row.branch);
    expect(await landed()).toBe(true);
    // Merged into a branch that is not checked out.
    sh(repo, 'switch', '-q', 'main');
    expect(await landed()).toBe(false);
    sh(repo, 'switch', '-q', '--detach', 'other');
    expect(await landed()).toBe(true);
    expect(await trees.landed(row.repo, 'threads/none', o.base)).toBe(false);
    expect(await trees.landed(path.join(repo, 'gone'), row.branch, o.base)).toBe(false);
  });
});

describe.skipIf(!hasGit)('remove', () => {
  const removed = { worktree: 'removed', branchKept: false };
  const kept = { worktree: 'present', branchKept: true };
  const branchOnly = { worktree: 'removed', branchKept: true };

  it('names the branch a repository is on, and none for a detached one', async () => {
    const { repo, trees } = setup();
    expect(await trees.branchOf(repo)).toBe('main');
    sh(repo, 'switch', '-q', '-c', 'topic/one');
    expect(await trees.branchOf(repo)).toBe('topic/one');
    sh(repo, 'switch', '-q', '--detach');
    expect(await trees.branchOf(repo)).toBeNull();
    await expect(trees.branchOf('/nowhere')).rejects.toThrow();
  });

  it('keeps a worktree with uncommitted work', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    put(row.dir, 'new.txt', 'x\n');
    expect(await trees.remove(row, 'main')).toEqual(kept);
    expect(existsSync(path.join(row.dir, 'new.txt'))).toBe(true);
  });

  it.each(['in use', 'locked', 'with a broken link'])(
    'keeps the folder while another worktree is inside it (%s)',
    async (how) => {
      const { repo, trees } = setup({ '.gitignore': '.claude/\n' });
      const { row } = await made(trees, repo);
      const nested = path.join(row.dir, '.claude', 'worktrees', 'x');
      sh(row.dir, 'worktree', 'add', '-q', '-b', 'nested', nested);
      put(nested, 'draft.txt', 'not saved\n');
      if (how === 'locked') sh(repo, 'worktree', 'lock', nested);
      if (how === 'with a broken link') rmSync(path.join(nested, '.git'));
      expect(sh(row.dir, 'status', '--porcelain')).toBe('');
      expect(await trees.remove(row, 'main')).toEqual(kept);
      expect(readFileSync(path.join(nested, 'draft.txt'), 'utf8')).toBe('not saved\n');
      expect(worktreeCount(repo)).toBe(3);
    },
  );

  it.each([
    ['a repository', []],
    ['a bare repository', ['--bare']],
  ])('keeps the folder while %s is in an ignored one', async (_, args) => {
    const { repo, trees } = setup({ '.gitignore': 'tmp/\n' });
    const { row } = await made(trees, repo);
    const own = path.join(row.dir, 'tmp', 'try', 'it');
    put(own, 'draft.txt', 'not saved\n');
    sh(own, 'init', '-q', ...args);
    expect(await trees.remove(row, 'main')).toEqual(kept);
    expect(existsSync(path.join(own, 'draft.txt'))).toBe(true);
  });

  it('removes one whose other worktree inside is gone, and looks at no node_modules', async () => {
    const { repo, trees } = setup({ '.gitignore': 'tmp/\nnode_modules/\n' });
    const { row } = await made(trees, repo);
    const nested = path.join(row.dir, 'tmp', 'x');
    sh(row.dir, 'worktree', 'add', '-q', '-b', 'nested', nested);
    rmSync(nested, { recursive: true });
    put(row.dir, 'node_modules/dep/.git/HEAD', 'ref: refs/heads/main\n');
    expect(await trees.remove(row, 'main')).toEqual(removed);
  });

  // Windows and root delete it all the same.
  const canStick = process.platform !== 'win32' && process.getuid?.() !== 0;
  it.skipIf(!canStick)('gives up a folder git could only half remove, and says why', async () => {
    const { repo, trees } = setup({ '.gitignore': 'stuck/\n' });
    const { row } = await made(trees, repo);
    const file = put(row.dir, 'stuck/file.log', 'x\n');
    chmodSync(path.dirname(file), 0o500);
    try {
      expect(await trees.remove(row, 'main')).toEqual(removed);
      expect(worktreeCount(repo)).toBe(1);
      expect(existsSync(file)).toBe(true);
      expect(errors).toEqual([expect.stringContaining('git exited')]);
    } finally {
      chmodSync(path.dirname(file), 0o700);
    }
  });

  it('gives up a folder when git was stopped while removing it', async () => {
    const vcs = vcsWith(async (args, run) => {
      if (args.includes('remove')) {
        rmSync(path.join(at, 'a.txt'));
        throw new GitError('git timed out', null, '', 'timeout');
      }
      return run();
    });
    const { repo, trees } = setup(undefined, vcs);
    const { row } = await made(trees, repo);
    const at = row.dir;
    expect(await trees.remove(row, 'main')).toEqual(branchOnly);
    expect(errors).toEqual([expect.stringContaining('timed out')]);
  });

  it('keeps a file that appears just before git removes the folder', async () => {
    const vcs = vcsWith((args, run) => {
      if (args.includes('remove')) put(at, 'late.txt', 'x\n');
      return run();
    });
    const { repo, trees } = setup(undefined, vcs);
    const { row } = await made(trees, repo);
    const at = row.dir;
    let begun = 0;
    expect(
      await trees.remove(row, 'main', () => {
        begun++;
        return true;
      }),
    ).toEqual(kept);
    expect(begun).toBe(1);
    expect(existsSync(path.join(at, 'late.txt'))).toBe(true);
    expect(errors).toHaveLength(1);
  });

  it('leaves the worktree and branch alone when cleanup is cancelled after Git checks', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    expect(await trees.remove(row, 'main', () => false)).toEqual(kept);
    expect(worktreeCount(repo)).toBe(2);
    expect(existsSync(row.dir)).toBe(true);
    expect(errors).toEqual([]);
  });

  it('removes nothing when it can not be noted first', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    const full = () => {
      throw new Error('disk full');
    };
    expect(await trees.remove(row, 'main', full)).toEqual(kept);
    expect(worktreeCount(repo)).toBe(2);
  });

  it('keeps untracked work that the user has git hide', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    sh(repo, 'config', 'status.showUntrackedFiles', 'no');
    put(row.dir, 'new.txt', 'x\n');
    expect(await trees.remove(row, 'main')).toEqual(kept);
    expect(existsSync(path.join(row.dir, 'new.txt'))).toBe(true);
  });

  it.each(['--skip-worktree', '--assume-unchanged'])(
    'keeps edits that %s hides from status',
    async (mark) => {
      const { repo, trees } = setup();
      const { row } = await made(trees, repo);
      sh(row.dir, 'update-index', mark, 'a.txt');
      put(row.dir, 'a.txt', 'hidden\n');
      expect(sh(row.dir, 'status', '--porcelain')).toBe('');
      expect(await trees.remove(row, 'main')).toEqual(kept);
      expect(readFileSync(path.join(row.dir, 'a.txt'), 'utf8')).toBe('hidden\n');
    },
  );

  it('removes a worktree whose marked files are absent, as in a sparse checkout', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    sh(row.dir, 'update-index', '--skip-worktree', 'a.txt');
    rmSync(path.join(row.dir, 'a.txt'));
    expect(await trees.remove(row, 'main')).toEqual(removed);
  });

  it('removes a worktree with nothing of its own, ignored files and all', async () => {
    const { repo, trees } = setup({ '.gitignore': '*.log\n' });
    const { row } = await made(trees, repo);
    put(row.dir, 'x.log', 'x\n');
    expect(await trees.remove(row, 'main')).toEqual(removed);
    expect(existsSync(row.dir)).toBe(false);
    expect(branches(repo)).toEqual(['main']);
  });

  it('removes a clean worktree but keeps an unmerged branch', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    commitFiles(row.dir, { 'c.txt': 'c\n' });
    expect(await trees.remove(row, 'main')).toEqual(branchOnly);
    expect(branches(repo)).toContain('threads/work');
  });

  it('deletes a merged branch', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    commitFiles(row.dir, { 'c.txt': 'c\n' });
    expect(await trees.merged(row.repo, row.branch, 'main')).toBe(false);
    sh(repo, 'merge', '-q', '--no-ff', '-m', 'Merge', row.branch);
    expect(await trees.merged(row.repo, row.branch, 'main')).toBe(true);
    expect(await trees.remove(row, 'main')).toEqual(removed);
    expect(branches(repo)).toEqual(['main']);
  });

  it('keeps a branch that gets a commit while it is being deleted', async () => {
    let late = '';
    const vcs = vcsWith((args, run) => {
      if (args.includes('update-ref')) {
        const tree = sh(late, 'rev-parse', 'main^{tree}').trim();
        const commit = sh(late, 'commit-tree', tree, '-p', 'main', '-m', 'Late').trim();
        sh(late, 'update-ref', 'refs/heads/threads/work', commit);
      }
      return run();
    });
    const { repo, trees } = setup(undefined, vcs);
    late = repo;
    const { row } = await made(trees, repo);
    expect(await trees.remove(row, 'main')).toEqual(branchOnly);
    expect(sh(repo, 'log', '-1', '--format=%s', row.branch).trim()).toBe('Late');
  });

  it.each(['merge-base', 'for-each-ref'])('keeps the branch when %s fails', async (command) => {
    let broken = false;
    const vcs = vcsWith((args, run) =>
      broken && args.includes(command)
        ? Promise.reject(new GitError('no', 128, 'fatal: no', 'exit'))
        : run(),
    );
    const { repo, trees } = setup(undefined, vcs);
    const { row } = await made(trees, repo);
    broken = true;
    expect(await trees.remove(row, 'main')).toEqual(branchOnly);
    expect(branches(repo)).toContain('threads/work');
  });

  it('keeps the worktree when status fails', async () => {
    const vcs = vcsWith((args, run) =>
      args.includes('status')
        ? Promise.reject(new GitError('no', 128, 'fatal: no', 'exit'))
        : run(),
    );
    const { repo, trees } = setup(undefined, vcs);
    const o: Origin = { repo, prefix: '', base: head(repo), dirty: false, copies: [] };
    const t = await trees.create(o, 'Work');
    const row = { repo, base: o.base, ...t } as ThreadRow;
    expect(await trees.remove(row, 'main')).toEqual(kept);
  });

  it('keeps a worktree on a detached commit', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    sh(row.dir, 'switch', '-q', '--detach');
    commitFiles(row.dir, { 'c.txt': 'c\n' });
    expect(await trees.remove(row, 'main')).toEqual(kept);
  });

  it('keeps a branch checked out elsewhere, or merged only into itself', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    commitFiles(row.dir, { 'c.txt': 'c\n' });
    expect(await trees.remove(row, row.branch)).toEqual(branchOnly);
    const second = await made(trees, repo, 'Second');
    sh(second.dir, 'switch', '-q', '-c', 'other');
    sh(repo, 'switch', '-q', second.row.branch);
    expect(await trees.remove(second.row, 'main')).toEqual(branchOnly);
  });

  it('forgets only its own entry when the folder is gone', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    const other = await made(trees, repo, 'Other');
    rmSync(row.dir, { recursive: true });
    rmSync(other.dir, { recursive: true });
    expect(await trees.remove(row, 'main')).toEqual(removed);
    expect(worktreeCount(repo)).toBe(2);
    expect(branches(repo)).toEqual(['main', 'threads/other']);
  });

  it('keeps the branch of a gone folder that has commits', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    commitFiles(row.dir, { 'c.txt': 'c\n' });
    rmSync(row.dir, { recursive: true });
    expect(await trees.remove(row, 'main')).toEqual(branchOnly);
  });

  it('keeps the entry of a gone folder that alone holds its commits', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    sh(row.dir, 'switch', '-q', '--detach');
    commitFiles(row.dir, { 'c.txt': 'c\n' });
    rmSync(row.dir, { recursive: true });
    await trees.remove(row, 'main');
    expect(worktreeCount(repo)).toBe(2);
  });

  it('refuses a folder outside its root', async () => {
    const { repo, trees } = setup();
    const { row } = await made(trees, repo);
    const outside = path.join(tmpProject(), 'w');
    sh(repo, 'worktree', 'add', '-q', '-b', 'mine', outside);
    await expect(trees.remove({ ...row, dir: outside }, 'main')).rejects.toMatchObject({
      code: 'OUTSIDE_PROJECT',
    });
    expect(existsSync(outside)).toBe(true);
  });
});
