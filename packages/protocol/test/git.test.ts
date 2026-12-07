import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES,
  FILES_ERRORS,
  GIT_CAPABILITY,
  GIT_DIFF_HUNKS_MAX,
  GIT_ERRORS,
  GIT_LOG_MAX,
  GIT_METHODS,
  GIT_OUTPUT_MAX,
  GIT_SHOW_FILES_MAX,
  GitBranchSchema,
  GitCommitDetailSchema,
  GitCommitSchema,
  GitDiffSchema,
  GitEntrySchema,
  GitFileStateSchema,
  GitHunkIdSchema,
  GitPathSchema,
  GitPrefixSchema,
  GitSequenceStateSchema,
  GitStashSchema,
  GitStatusSchema,
  PROTOCOL_VERSION,
  events,
  methods,
  type MethodName,
} from '../src/index.js';

const s = { sessionId: 's1' };
const sha = (c: string) => c.repeat(40);
const hunk = { oldStart: 3, oldLines: 2, newStart: 3, newLines: 4, hash: sha('a') };
const commit = {
  sha: sha('b'),
  parents: [sha('c')],
  author: 'Wobble',
  email: 'wobble@example.com',
  time: 1_765_000_000_000,
  summary: 'Fix the thing',
};
const status = {
  repoRoot: '/home/wobble/app',
  chatPrefix: 'packages/a',
  branch: 'main',
  head: sha('b'),
  upstream: 'origin/main',
  upstreamGone: false,
  ahead: 1,
  behind: 0,
  defaultRemote: 'origin',
  headPushed: false,
  state: 'none',
  entries: [
    { path: 'packages/a/x.ts', index: 'modified', worktree: 'unmodified', conflicted: false },
    {
      path: 'packages/a/new.ts',
      orig: 'packages/a/old.ts',
      index: 'renamed',
      worktree: 'modified',
      conflicted: false,
    },
    { path: 'notes.md', index: 'untracked', worktree: 'untracked', conflicted: false },
  ],
  truncated: false,
};
const diff = {
  path: 'a.ts',
  binary: false,
  tooLarge: false,
  oldMode: '100644',
  newMode: '100644',
  oldText: 'a\nb\n',
  newText: 'a\nB\nc\n',
  hunks: [{ id: hunk, header: '@@ -1,2 +1,3 @@', lines: [' a', '-b', '+B', '+c'] }],
  hunksTruncated: false,
};
const stash = { index: 0, name: 'stash@{0}', sha: sha('e'), message: 'On main: WIP', time: 1 };

/** Each method with params it takes and a result it answers. */
const cases: Record<string, { params: object; result: unknown }> = {
  'git.status': { params: s, result: status },
  'git.stage': { params: { ...s, paths: ['a.ts', 'b/c.ts'] }, result: {} },
  'git.unstage': { params: { ...s, paths: ['a.ts'] }, result: {} },
  'git.discard': { params: { ...s, paths: ['a.ts'], trash: true }, result: { trashed: true } },
  'git.diff': { params: { ...s, path: 'a.ts', staged: true }, result: diff },
  'git.applyHunk': { params: { ...s, path: 'a.ts', hunk, action: 'stage' }, result: {} },
  'git.commit': {
    params: { ...s, summary: 'Fix', description: 'Longer words.\nTwo lines.', amend: false },
    result: { sha: sha('d') },
  },
  'git.branches': {
    params: s,
    result: {
      branches: [
        { name: 'main', remote: null, upstream: 'origin/main', ahead: 0, behind: 2, current: true },
        {
          name: 'feature/x',
          remote: 'origin',
          upstream: null,
          ahead: 0,
          behind: 0,
          current: false,
        },
      ],
    },
  },
  'git.checkout': { params: { ...s, branch: 'feature/x', remote: 'origin' }, result: {} },
  'git.createBranch': {
    params: { ...s, name: 'feature/y', from: 'main', checkout: true },
    result: {},
  },
  'git.deleteBranch': { params: { ...s, name: 'feature/y' }, result: {} },
  'git.fetch': { params: s, result: {} },
  'git.pull': { params: s, result: {} },
  'git.push': { params: { ...s, publish: true }, result: {} },
  'git.log': { params: { ...s, skip: 0, limit: 50 }, result: { commits: [commit], more: true } },
  'git.show': {
    params: { ...s, sha: commit.sha },
    result: {
      ...commit,
      message: 'Fix the thing\n\nWith words.',
      files: [
        { path: 'a.ts', state: 'modified' },
        { path: 'b.ts', orig: 'old/b.ts', state: 'renamed' },
      ],
      truncated: false,
    },
  },
  'git.stash': {
    params: { ...s, message: 'WIP', includeUntracked: true },
    result: { stashed: true, sha: sha('e') },
  },
  'git.stashList': { params: s, result: { stashes: [stash] } },
  'git.stashApply': { params: { ...s, index: 0, expect: sha('e'), pop: true }, result: {} },
  'git.stashDrop': { params: { ...s, index: 0, expect: sha('e') }, result: {} },
  'git.continue': { params: s, result: {} },
  'git.abort': { params: s, result: {} },
};

describe('git in a chat (capability git, no protocol bump)', () => {
  it('stays protocol 17, behind its own capability', () => {
    expect(PROTOCOL_VERSION).toBe(17);
    expect(GIT_CAPABILITY).toBe('git');
    expect(CAPABILITIES).not.toContain('git');
  });

  it('has every method of the spec, plus continue and abort, and nothing else git', () => {
    expect([...GIT_METHODS].sort()).toEqual(Object.keys(cases).sort());
    const listed = Object.keys(methods).filter((m) => m.startsWith('git.'));
    expect(listed.sort()).toEqual(Object.keys(cases).sort());
  });

  it.each(Object.entries(cases))('%s round-trips its params and its result', (name, c) => {
    const m = methods[name as MethodName];
    expect(m.params.parse(c.params)).toEqual(c.params);
    expect(m.result.parse(c.result)).toEqual(c.result);
  });

  it('every method needs the chat', () => {
    for (const name of GIT_METHODS) {
      const rest: Record<string, unknown> = { ...cases[name]!.params };
      delete rest.sessionId;
      expect(methods[name].params.safeParse(rest).success, name).toBe(false);
    }
  });

  it('has the error codes', () => {
    expect(GIT_ERRORS).toEqual({
      notARepo: 'NOT_A_REPO',
      stale: 'STALE',
      hookFailed: 'HOOK_FAILED',
      dirty: 'DIRTY',
      auth: 'AUTH',
      diverged: 'DIVERGED',
      conflict: 'CONFLICT',
      rejected: 'REJECTED',
      locked: 'LOCKED',
      failed: 'GIT_FAILED',
    });
    // Shared with files.*: a path outside the chat's folder, a bin that refused.
    expect(FILES_ERRORS.outsideProject).toBe('OUTSIDE_PROJECT');
    expect(FILES_ERRORS.trashFailed).toBe('TRASH_FAILED');
    expect(GIT_OUTPUT_MAX).toBe(64 * 1024);
  });

  it('sends git.changed with the chat', () => {
    expect(events['git.changed'].parse({ sessionId: 's1' })).toEqual({ sessionId: 's1' });
    expect(events['git.changed'].safeParse({}).success).toBe(false);
  });
});

describe('git paths', () => {
  it('takes a plain path in the repository', () => {
    for (const p of [
      'a.ts',
      'src/a b.ts',
      'packages/a/.env',
      'x/-y.ts',
      'ab:c.ts',
      '.github/w.yml',
    ]) {
      expect(GitPathSchema.safeParse(p).success, p).toBe(true);
    }
  });

  it('refuses anything git could read as something else, or that leaves the repository', () => {
    for (const p of [
      '',
      '.',
      '..',
      'a/../b',
      'a/./b',
      'a//b',
      'a/',
      '/etc/passwd',
      'C:/x',
      'c:x',
      'a\\b',
      'a\0b',
      '-rf',
      '--all',
      ':(glob)*',
      ':/x',
    ]) {
      expect(GitPathSchema.safeParse(p).success, JSON.stringify(p)).toBe(false);
    }
  });

  it('every path a method takes or answers is a git path', () => {
    const bad = '../x';
    expect(methods['git.stage'].params.safeParse({ ...s, paths: [bad] }).success).toBe(false);
    expect(methods['git.discard'].params.safeParse({ ...s, paths: ['-x'] }).success).toBe(false);
    expect(methods['git.diff'].params.safeParse({ ...s, path: ':x' }).success).toBe(false);
    expect(
      methods['git.applyHunk'].params.safeParse({ ...s, path: '/a', hunk, action: 'stage' })
        .success,
    ).toBe(false);
    const entry = { index: 'modified', worktree: 'unmodified', conflicted: false };
    expect(GitEntrySchema.safeParse({ ...entry, path: bad }).success).toBe(false);
    expect(GitEntrySchema.safeParse({ ...entry, path: 'a', orig: bad }).success).toBe(false);
    expect(GitDiffSchema.safeParse({ ...diff, path: bad }).success).toBe(false);
  });

  it("the chat's folder is normalised", () => {
    for (const p of ['', 'packages/a', 'a', '-odd/name']) {
      expect(GitPrefixSchema.safeParse(p).success, p).toBe(true);
    }
    for (const p of ['.', '/a', 'a/', 'a\\b', 'a/../b', '..', 'a//b', 'a/./b']) {
      expect(GitPrefixSchema.safeParse(p).success, p).toBe(false);
    }
    expect(GitStatusSchema.safeParse({ ...status, chatPrefix: 'packages/a/' }).success).toBe(false);
  });
});

describe('git shapes', () => {
  it('names every file state', () => {
    expect(GitFileStateSchema.options).toEqual([
      'unmodified',
      'modified',
      'added',
      'deleted',
      'renamed',
      'copied',
      'untracked',
      'ignored',
      'typechange',
    ]);
  });

  it('an entry has its index and worktree states, a rename its orig', () => {
    const e = { path: 'b.ts', orig: 'a.ts', index: 'renamed', worktree: 'unmodified' };
    expect(GitEntrySchema.parse({ ...e, conflicted: false })).toEqual({ ...e, conflicted: false });
    expect(GitEntrySchema.safeParse(e).success).toBe(false);
    expect(GitEntrySchema.safeParse({ ...e, conflicted: false, index: 'U' }).success).toBe(false);
    // Deleted in the index and on disk again: one entry.
    const back = { path: 'a.ts', index: 'deleted', worktree: 'untracked', conflicted: false };
    expect(GitEntrySchema.parse(back)).toEqual(back);
  });

  it('names every sequence in progress', () => {
    expect(GitSequenceStateSchema.options).toEqual([
      'none',
      'merging',
      'rebasing',
      'cherry-picking',
      'reverting',
      'applying',
    ]);
  });

  it('status covers a detached HEAD, no commits yet, a gone upstream, and a rebase', () => {
    const detached = { ...status, branch: null, upstream: null };
    expect(GitStatusSchema.parse(detached)).toEqual(detached);
    const empty = {
      ...status,
      head: null,
      upstream: null,
      defaultRemote: null,
      entries: [],
    };
    expect(GitStatusSchema.parse(empty)).toEqual(empty);
    const gone = { ...status, upstreamGone: true, ahead: 0, behind: 0 };
    expect(GitStatusSchema.parse(gone)).toEqual(gone);
    const rebasing = {
      ...status,
      state: 'rebasing',
      rebaseStep: { done: 3, total: 7 },
      stateRef: 'feature/x',
    };
    expect(GitStatusSchema.parse(rebasing)).toEqual(rebasing);
    const merging = { ...status, state: 'merging', mergeMessage: "Merge branch 'feature/x'" };
    expect(GitStatusSchema.parse(merging)).toEqual(merging);
    expect(GitStatusSchema.safeParse({ ...status, state: 'bisecting' }).success).toBe(false);
    for (const k of ['truncated', 'upstreamGone', 'defaultRemote', 'headPushed'] as const) {
      expect(GitStatusSchema.safeParse({ ...status, [k]: undefined }).success, k).toBe(false);
    }
  });

  it('a commit, a branch and a stash have their fields', () => {
    expect(GitCommitSchema.parse(commit)).toEqual(commit);
    expect(GitCommitSchema.safeParse({ ...commit, parents: undefined }).success).toBe(false);
    const b = { name: 'x', remote: null, upstream: null, ahead: 0, behind: 0, current: false };
    expect(GitBranchSchema.parse(b)).toEqual(b);
    expect(GitBranchSchema.safeParse({ ...b, ahead: -1 }).success).toBe(false);
    expect(GitStashSchema.safeParse({ ...stash, sha: undefined }).success).toBe(false);
  });

  it('show cuts its files', () => {
    const detail = { ...commit, message: 'm', files: [], truncated: true };
    expect(GitCommitDetailSchema.parse(detail)).toEqual(detail);
    const many = Array.from({ length: GIT_SHOW_FILES_MAX + 1 }, (_, i) => ({
      path: `f${i}`,
      state: 'added',
    }));
    expect(GitCommitDetailSchema.safeParse({ ...detail, files: many }).success).toBe(false);
  });

  it('a hunk is known by its ranges and the sha1 of its lines', () => {
    expect(GitHunkIdSchema.parse(hunk)).toEqual(hunk);
    expect(GitHunkIdSchema.safeParse({ ...hunk, hash: 'nope' }).success).toBe(false);
    expect(GitHunkIdSchema.safeParse({ ...hunk, oldStart: -1 }).success).toBe(false);
  });

  it('a diff of an added file, a binary one, a too large one, a mode change', () => {
    const added = {
      ...diff,
      oldMode: null,
      oldText: null,
      newText: 'x\n',
      hunks: [
        { id: { ...hunk, oldStart: 0, oldLines: 0 }, header: '@@ -0,0 +1 @@', lines: ['+x'] },
      ],
    };
    expect(GitDiffSchema.parse(added)).toEqual(added);
    const binary = { ...diff, binary: true, oldText: null, newText: null, hunks: [] };
    expect(GitDiffSchema.parse(binary)).toEqual(binary);
    const large = { ...diff, tooLarge: true, oldText: null, newText: null, hunks: [] };
    expect(GitDiffSchema.parse(large)).toEqual(large);
    const mode = { ...diff, newMode: '100755', newText: diff.oldText, hunks: [] };
    expect(GitDiffSchema.parse(mode)).toEqual(mode);
    expect(GitDiffSchema.safeParse({ ...diff, newMode: '755' }).success).toBe(false);
    for (const k of ['tooLarge', 'hunksTruncated', 'oldMode'] as const) {
      expect(GitDiffSchema.safeParse({ ...diff, [k]: undefined }).success, k).toBe(false);
    }
    const tooMany = Array.from({ length: GIT_DIFF_HUNKS_MAX + 1 }, () => diff.hunks[0]);
    expect(GitDiffSchema.safeParse({ ...diff, hunks: tooMany }).success).toBe(false);
  });
});

describe('git params', () => {
  it('stage, unstage and discard need at least one path', () => {
    for (const m of ['git.stage', 'git.unstage', 'git.discard'] as const) {
      expect(methods[m].params.safeParse({ ...s, paths: [] }).success, m).toBe(false);
    }
  });

  it('discard says where untracked files go, as files.delete does', () => {
    const p = methods['git.discard'].params;
    expect(p.safeParse({ ...s, paths: ['a'], dryRun: true }).success).toBe(true);
    expect(p.safeParse({ ...s, paths: ['a'], trash: false }).success).toBe(true);
    expect(p.safeParse({ ...s, paths: ['a'], trash: 'bin' }).success).toBe(false);
  });

  it('a diff is unstaged, staged, or of a commit (with orig for a rename), always at -U3', () => {
    const p = methods['git.diff'].params;
    expect(p.safeParse({ ...s, path: 'a.ts' }).success).toBe(true);
    expect(p.safeParse({ ...s, path: 'a.ts', commit: commit.sha, orig: 'b.ts' }).success).toBe(
      true,
    );
    expect(p.safeParse({ ...s, path: 'a.ts', orig: 'b.ts' }).success).toBe(false);
    expect(p.safeParse({ ...s, path: 'a.ts', staged: true, commit: commit.sha }).success).toBe(
      false,
    );
    // No context: hunk ids are always at git's default.
    expect(p.parse({ ...s, path: 'a.ts', context: 10 })).not.toHaveProperty('context');
  });

  it('applyHunk takes stage, unstage or discard', () => {
    const p = methods['git.applyHunk'].params;
    expect(p.safeParse({ ...s, path: 'a.ts', hunk, action: 'discard' }).success).toBe(true);
    expect(p.safeParse({ ...s, path: 'a.ts', hunk, action: 'revert' }).success).toBe(false);
  });

  it('a commit needs a one-line summary and says whether it amends', () => {
    const p = methods['git.commit'].params;
    expect(p.safeParse({ ...s, summary: '', amend: false }).success).toBe(false);
    expect(p.safeParse({ ...s, summary: '  ', amend: false }).success).toBe(false);
    expect(p.safeParse({ ...s, summary: 'x' }).success).toBe(false);
    expect(p.safeParse({ ...s, summary: 'x', amend: true }).success).toBe(true);
    expect(p.safeParse({ ...s, summary: 'x\ny', amend: true }).success).toBe(false);
    expect(p.safeParse({ ...s, summary: 'x\r', amend: true }).success).toBe(false);
  });

  it('a stash message is one line', () => {
    const p = methods['git.stash'].params;
    expect(p.safeParse({ ...s, message: 'a\nb', includeUntracked: false }).success).toBe(false);
    expect(methods['git.stash'].result.parse({ stashed: false })).toEqual({ stashed: false });
  });

  it('log pages within its limit', () => {
    const p = methods['git.log'].params;
    expect(p.safeParse({ ...s, skip: 0, limit: GIT_LOG_MAX }).success).toBe(true);
    expect(p.safeParse({ ...s, skip: 0, limit: GIT_LOG_MAX + 1 }).success).toBe(false);
    expect(p.safeParse({ ...s, skip: -1, limit: 10 }).success).toBe(false);
  });

  it('branch and remote names never start with a dash (they are arguments)', () => {
    expect(methods['git.checkout'].params.safeParse({ ...s, branch: '-f' }).success).toBe(false);
    expect(
      methods['git.checkout'].params.safeParse({ ...s, branch: 'x', remote: '--x' }).success,
    ).toBe(false);
    expect(
      methods['git.createBranch'].params.safeParse({ ...s, name: '--x', checkout: false }).success,
    ).toBe(false);
    expect(methods['git.deleteBranch'].params.safeParse({ ...s, name: '-D' }).success).toBe(false);
  });

  it('a stash is named by its index and checked by its sha', () => {
    const apply = methods['git.stashApply'].params;
    const drop = methods['git.stashDrop'].params;
    expect(apply.safeParse({ ...s, index: 0, pop: false }).success).toBe(false);
    expect(apply.safeParse({ ...s, index: 0, expect: sha('e') }).success).toBe(false);
    expect(drop.safeParse({ ...s, index: 0 }).success).toBe(false);
    expect(drop.safeParse({ ...s, index: -1, expect: sha('e') }).success).toBe(false);
    expect(drop.safeParse({ ...s, index: 0, expect: 'stash@{0}' }).success).toBe(false);
  });
});
