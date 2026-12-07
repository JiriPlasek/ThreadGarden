/** How git runs for the Git panel: the repository found, no prompts, literal paths, SSH in BatchMode. */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGitRunner, type GitRunner } from '../../src/files/git.js';
import { BATCH_SSH, Vcs } from '../../src/vcs/repo.js';
import { hasGit, makeRepo, sh } from './helpers.js';

type Call = { args: string[]; env: Record<string, string | undefined>; timeoutMs?: number };

/** The real runner, noting each call's arguments and environment. */
const recording = (): { run: GitRunner; calls: Call[] } => {
  const real = createGitRunner({
    baseArgs: ['-c', 'core.quotepath=off', '-c', 'safe.directory=', '-c', 'core.askPass='],
  });
  const calls: Call[] = [];
  const run: GitRunner = (args, cwd, opts = {}) => {
    calls.push({
      args,
      env: opts.env ?? {},
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    });
    return real(args, cwd, opts);
  };
  return { run, calls };
};

describe.skipIf(!hasGit)('Repo', () => {
  it('finds the top, the chat folder in it, and the git folders', async () => {
    const root = makeRepo({ 'packages/a/x.txt': 'x\n' });
    const repo = await new Vcs().open(path.join(root, 'packages', 'a'));
    const top = realpathSync.native(root);
    expect(repo.top).toBe(top);
    expect(repo.prefix).toBe('packages/a');
    expect(repo.gitDir).toBe(path.join(top, '.git'));
    expect(repo.commonDir).toBe(path.join(top, '.git'));
    // A folder whose name starts with two dots is still inside.
    const dots = makeRepo({ '..odd/x.txt': 'x\n' });
    expect((await new Vcs().open(path.join(dots, '..odd'))).prefix).toBe('..odd');
  });

  it('never lets git prompt, and reads paths literally where paths are given', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const { run, calls } = recording();
    const repo = await new Vcs({ run }).open(root);
    await repo.git(['status']);
    await repo.git(['commit', '--allow-empty', '-q', '-m', 'x'], { kind: 'commit' });
    const [read, hooks] = calls.slice(-2);
    for (const c of [read!, hooks!]) {
      expect(c.env).toMatchObject({
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_EDITOR: 'true',
        GIT_SEQUENCE_EDITOR: 'true',
      });
      expect('GIT_ASKPASS' in c.env && c.env.GIT_ASKPASS === undefined).toBe(true);
      expect('SSH_ASKPASS' in c.env && c.env.SSH_ASKPASS === undefined).toBe(true);
    }
    expect(read!.env.GIT_LITERAL_PATHSPECS).toBe('1');
    // A commit's hooks keep their own pathspecs.
    expect(hooks!.env.GIT_LITERAL_PATHSPECS).toBeUndefined();
    expect(hooks!.timeoutMs).toBe(120_000);
  });

  it('runs SSH in BatchMode for the network, the user’s own command too', async () => {
    const root = makeRepo({ 'a.txt': 'a\n' });
    const { run, calls } = recording();
    const repo = await new Vcs({ run }).open(root);
    await repo.git(['remote'], { kind: 'network' });
    expect(calls.at(-1)!.env.GIT_SSH_COMMAND).toBe(BATCH_SSH);
    await repo.git(['remote']);
    expect(calls.at(-1)!.env.GIT_SSH_COMMAND).toBeUndefined();
    sh(root, 'config', 'core.sshCommand', 'ssh -i ~/.ssh/wobble');
    await repo.git(['remote'], { kind: 'network' });
    expect(calls.at(-1)!.env.GIT_SSH_COMMAND).toBe('ssh -i ~/.ssh/wobble -o BatchMode=yes');
    sh(root, 'config', 'core.sshCommand', 'ssh -o BatchMode=yes -i ~/.ssh/wobble');
    await repo.git(['remote'], { kind: 'network' });
    expect(calls.at(-1)!.env.GIT_SSH_COMMAND).toBe('ssh -o BatchMode=yes -i ~/.ssh/wobble');
  });
});
