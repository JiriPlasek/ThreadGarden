/**
 * `files.blame` (blame in the editor): who last changed each line of a file,
 * from `git blame --porcelain` in real temp repos. No blame outside a repo,
 * for a file git doesn't track, a binary or too large file; answers cached
 * until the file or HEAD changes; git that hangs is stopped.
 */
import { readFileSync, statSync, utimesSync } from 'node:fs';
import { FILES_ERRORS } from '@threadgarden/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { versionOf } from '../../src/files/content.js';
import { ServiceError } from '../../src/errors.js';
import { BLAME_TIMEOUT_MS, Blamer } from '../../src/files/blame.js';
import { gitWith, type Git } from '../../src/power/push-check.js';
import { git, hasGit, initRepo, put, tmpProject } from './helpers.js';

const ANA_AT = Date.parse('2026-10-01T09:00:00Z');
const BO_AT = Date.parse('2026-11-20T15:30:00Z');

/** A commit of everything by `author` at `at`, with `message` (a title, then a body). */
const commitAs = (root: string, author: string, at: number, ...message: string[]): string => {
  const date = new Date(at).toISOString();
  git(root, 'add', '-A');
  git(
    root,
    'commit',
    '-q',
    `--author=${author}`,
    `--date=${date}`,
    ...message.flatMap((m) => ['-m', m]),
  );
  return git(root, 'rev-parse', 'HEAD').trim();
};

/** A repo where Ana wrote three lines and Bo changed the middle one. */
const twoAuthors = () => {
  const root = tmpProject('tg-blame-');
  initRepo(root);
  put(root, 'src/greet.ts', 'one\ntwo\nthree\n');
  const ana = commitAs(root, 'Ana Wobble <ana@example.com>', ANA_AT, 'Add greet', 'With a body.');
  put(root, 'src/greet.ts', 'one\nTWO\nthree\n');
  const bo = commitAs(root, 'Bo Wobbletron <bo@example.com>', BO_AT, 'Shout two');
  return { root, ana, bo };
};

/** Real git, counting the blames it runs. */
const counting = () => {
  const real = gitWith();
  const seen: string[][] = [];
  const run: Git = (args, cwd) => {
    seen.push(args);
    return real(args, cwd);
  };
  return { run, blames: () => seen.filter((a) => a.includes('blame')).length };
};

const failure = async (p: Promise<unknown>): Promise<ServiceError> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof ServiceError) return err;
    throw err;
  }
  throw new Error('expected a failure');
};

const globalBefore = process.env.GIT_CONFIG_GLOBAL;
afterEach(() => {
  if (globalBefore === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = globalBefore;
});

describe.skipIf(!hasGit)('files.blame', () => {
  it('says which version of the file it blamed', async () => {
    const { root } = twoAuthors();
    const file = `${root}/src/greet.ts`;
    const r = await new Blamer().blame(root, 'src/greet.ts');
    expect(r.version).toBe(versionOf(readFileSync(file), statSync(file).mtimeMs));
    put(root, 'notes.txt', 'mine\n');
    const none = await new Blamer().blame(root, 'notes.txt');
    expect(none.version).toBe(
      versionOf(readFileSync(`${root}/notes.txt`), statSync(`${root}/notes.txt`).mtimeMs),
    );
  });

  it('a file saved while it is blamed is blamed again: the answer is the new version', async () => {
    const { root } = twoAuthors();
    const file = `${root}/src/greet.ts`;
    const real = gitWith();
    let saved = false;
    const run: Git = async (args, cwd) => {
      if (args.includes('blame') && !saved) {
        saved = true;
        put(root, 'src/greet.ts', 'one\nTWO\nthree\nfour\n');
      }
      return real(args, cwd);
    };
    const r = await new Blamer({ git: run }).blame(root, 'src/greet.ts');
    expect(r.version).toBe(versionOf(readFileSync(file), statSync(file).mtimeMs));
    expect(r.lines).toHaveLength(4);
  });

  it('a global blame.ignoreRevsFile the repo lacks: blamed without it', async () => {
    const { root, ana, bo } = twoAuthors();
    const config = put(
      tmpProject('tg-blame-home-'),
      'gitconfig',
      '[blame]\n\tignoreRevsFile = .git-blame-ignore-revs\n',
    );
    process.env.GIT_CONFIG_GLOBAL = config;
    const r = await new Blamer().blame(root, 'src/greet.ts');
    expect(r.lines).toEqual([{ commit: ana }, { commit: bo }, { commit: ana }]);
  });

  it("a failure says git's own reason", async () => {
    const { root } = twoAuthors();
    const real = gitWith();
    // git blame refuses a revision it doesn't know: its words reach the user.
    const run: Git = (args, cwd) =>
      real(args.includes('blame') ? ['blame', 'nope-not-a-rev', '--', 'greet.ts'] : args, cwd);
    const err = await failure(new Blamer({ git: run }).blame(root, 'src/greet.ts'));
    expect(err.code).toBe(FILES_ERRORS.blameFailed);
    expect(err.message).toMatch(/nope-not-a-rev/);
  });

  it("answers each line's commit, with each commit's author, time and message once", async () => {
    const { root, ana, bo } = twoAuthors();
    const r = await new Blamer().blame(root, 'src/greet.ts');
    expect(r.noBlame).toBeUndefined();
    expect(r.lines).toEqual([{ commit: ana }, { commit: bo }, { commit: ana }]);
    expect(r.commits).toEqual({
      [ana]: {
        author: 'Ana Wobble',
        authorMail: 'ana@example.com',
        time: ANA_AT,
        summary: 'Add greet',
        message: 'Add greet\n\nWith a body.',
      },
      [bo]: {
        author: 'Bo Wobbletron',
        authorMail: 'bo@example.com',
        time: BO_AT,
        summary: 'Shout two',
        message: 'Shout two',
      },
    });
  });

  it('a line edited or added since the last commit has no commit', async () => {
    const { root, ana, bo } = twoAuthors();
    put(root, 'src/greet.ts', 'one\nTWO\nthree!\nfour\n');
    const r = await new Blamer().blame(root, 'src/greet.ts');
    expect(r.lines).toEqual([{ commit: ana }, { commit: bo }, { commit: null }, { commit: null }]);
    expect(Object.keys(r.commits).sort()).toEqual([ana, bo].sort());
  });

  it('has none for a file git does not track, or in a repo without a commit', async () => {
    const { root } = twoAuthors();
    put(root, 'notes.txt', 'mine\n');
    expect(await new Blamer().blame(root, 'notes.txt')).toEqual({
      version: expect.any(String),
      lines: [],
      commits: {},
      noBlame: 'untracked',
    });
    const empty = tmpProject('tg-blame-');
    initRepo(empty);
    put(empty, 'a.txt', 'x\n');
    expect((await new Blamer().blame(empty, 'a.txt')).noBlame).toBe('untracked');
  });

  it('has none outside a git repo', async () => {
    const root = tmpProject('tg-blame-');
    put(root, 'a.txt', 'x\n');
    expect(await new Blamer().blame(root, 'a.txt')).toEqual({
      version: expect.any(String),
      lines: [],
      commits: {},
      noBlame: 'not-repo',
    });
  });

  it('has none for a binary file or one too large, without running git blame', async () => {
    const { root } = twoAuthors();
    put(root, 'logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    put(root, 'big.txt', 'x'.repeat(200) + '\n');
    commitAs(root, 'Ana Wobble <ana@example.com>', BO_AT, 'Add files');
    const g = counting();
    const b = new Blamer({ git: g.run, maxBytes: 100 });
    expect((await b.blame(root, 'logo.png')).noBlame).toBe('binary');
    expect((await b.blame(root, 'big.txt')).noBlame).toBe('too-large');
    expect(g.blames()).toBe(0);
  });

  it('stays inside the chat folder', async () => {
    const { root } = twoAuthors();
    const err = await failure(new Blamer().blame(`${root}/src`, '../src/greet.ts'));
    expect(err.code).toBe(FILES_ERRORS.outsideProject);
    expect((await failure(new Blamer().blame(root, 'nope.ts'))).code).toBe(FILES_ERRORS.notFound);
  });

  // Windows allows no `*` in a file name.
  it.skipIf(process.platform === 'win32')(
    'a file whose name looks like a pattern is that file only',
    async () => {
      const { root } = twoAuthors();
      put(root, 'src/*.ts', 'star\n');
      expect((await new Blamer().blame(root, 'src/*.ts')).noBlame).toBe('untracked');
    },
  );

  it('answers again from its cache until the file or HEAD changes', async () => {
    const { root, bo } = twoAuthors();
    const g = counting();
    const b = new Blamer({ git: g.run });
    const first = await b.blame(root, 'src/greet.ts');
    expect(await b.blame(root, 'src/greet.ts')).toEqual(first);
    expect(g.blames()).toBe(1);

    // Edited on disk (another size): blamed again.
    const file = put(root, 'src/greet.ts', 'one\nTWO\nthree\nfour\n');
    expect((await b.blame(root, 'src/greet.ts')).lines.at(-1)).toEqual({ commit: null });
    expect(g.blames()).toBe(2);

    // Only touched (another mtime): blamed again.
    const later = new Date(Date.now() + 60_000);
    utimesSync(file, later, later);
    await b.blame(root, 'src/greet.ts');
    expect(g.blames()).toBe(3);

    // Committed (another HEAD), with the very same file: blamed again.
    const next = commitAs(root, 'Bo Wobbletron <bo@example.com>', BO_AT + 1000, 'Add four');
    utimesSync(file, later, later);
    const r = await b.blame(root, 'src/greet.ts');
    expect(g.blames()).toBe(4);
    expect(r.lines.map((l) => l.commit)).toEqual([
      expect.any(String),
      bo,
      expect.any(String),
      next,
    ]);
  });

  it('git that takes too long is stopped: BLAME_FAILED', async () => {
    expect(BLAME_TIMEOUT_MS).toBe(5000);
    const { root } = twoAuthors();
    const real = gitWith();
    // git blame "hangs": a program that never ends, stopped by the same limit git runs with.
    const hang = gitWith(() => process.execPath, 300);
    const run: Git = (args, cwd) =>
      args.includes('blame') ? hang(['-e', 'setInterval(() => {}, 1000)'], cwd) : real(args, cwd);
    const err = await failure(new Blamer({ git: run }).blame(root, 'src/greet.ts'));
    expect(err.code).toBe(FILES_ERRORS.blameFailed);
    expect(err.message).toBe('git timed out');
  });
});
