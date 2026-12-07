/**
 * Real temp repositories for the Git panel's tests. Importing this isolates
 * git's configuration for the test file: no system config, and a global
 * config of its own (an identity, no line-ending conversion, `main`), so a
 * developer's or a CI runner's settings (Windows' `core.autocrlf`, a
 * credential manager) never change an answer.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, vi } from 'vitest';
import { Vcs, type Repo } from '../../src/vcs/repo.js';
import { put, tmpProject } from '../files/helpers.js';

export { hasGit, put, tmpProject } from '../files/helpers.js';

// Every test here runs real git many times (clones, pushes, merges): 3–8 s each on a
// Windows CI runner, so the suite's 15 s CI limit is too tight. 45 s for each test
// of a file that imports this.
if (process.env.CI) vi.setConfig({ testTimeout: 45_000 });

const saved: Record<string, string | undefined> = {};
const ISOLATED = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_SSH_COMMAND', 'GIT_SSH'];

let home = '';
beforeAll(() => {
  for (const k of ISOLATED) saved[k] = process.env[k];
  // Not a `tmpProject`: those go after each test, this stays for the file.
  home = mkdtempSync(path.join(tmpdir(), 'tg-vcs-home-'));
  const global = path.join(home, 'gitconfig');
  writeFileSync(
    global,
    [
      '[user]',
      '\tname = Wobble',
      '\temail = wobble@example.com',
      '[core]',
      '\tautocrlf = false',
      '[init]',
      '\tdefaultBranch = main',
      '[commit]',
      '\tgpgsign = false',
      '[advice]',
      '\tdetachedHead = false',
      '',
    ].join('\n'),
  );
  process.env.GIT_CONFIG_GLOBAL = global;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_SSH_COMMAND;
  delete process.env.GIT_SSH;
});
afterAll(() => {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  for (const k of ISOLATED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** git in `cwd` (the isolated config); its stdout. */
export const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/** A new repository (on `main`) with `files` committed, if any. */
export const makeRepo = (
  files: Record<string, string | Buffer> = {},
  message = 'First',
): string => {
  const root = tmpProject('tg-vcs-');
  sh(root, 'init', '-q');
  if (Object.keys(files).length > 0) {
    for (const [rel, body] of Object.entries(files)) put(root, rel, body);
    sh(root, 'add', '-A');
    sh(root, 'commit', '-q', '-m', message);
  }
  return root;
};

/** Writes and commits files; returns the new HEAD. */
export const commitFiles = (
  root: string,
  files: Record<string, string>,
  message = 'Change',
): string => {
  for (const [rel, body] of Object.entries(files)) put(root, rel, body);
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', message);
  return head(root);
};

export const head = (root: string): string => sh(root, 'rev-parse', 'HEAD').trim();

/** A bare repository to push to and fetch from. */
export const makeBare = (): string => {
  const bare = tmpProject('tg-vcs-origin-');
  sh(bare, 'init', '-q', '--bare');
  return bare;
};

/** A repository with `origin` (a bare one) holding its first commit as `origin/main`. */
export const withOrigin = (
  files: Record<string, string> = { 'a.txt': 'a\n' },
): { root: string; origin: string } => {
  const origin = makeBare();
  const root = makeRepo(files);
  sh(root, 'remote', 'add', 'origin', origin);
  sh(root, 'push', '-q', '-u', 'origin', 'main');
  return { root, origin };
};

/** Another clone of `origin`, for "someone else pushed". */
export const cloneOf = (origin: string): string => {
  const dir = tmpProject('tg-vcs-other-');
  sh(dir, 'clone', '-q', origin, '.');
  return dir;
};

/** The service's view of the chat in `dir`. */
export const open = (dir: string, vcs: Vcs = new Vcs()): Promise<Repo> => vcs.open(dir);

/** A hook script (`#!/bin/sh`), made executable. */
export const hook = (root: string, name: string, body: string): void => {
  chmodSync(put(root, `.git/hooks/${name}`, `#!/bin/sh\n${body}\n`), 0o755);
};
