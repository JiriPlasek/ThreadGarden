import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES,
  FILES_ERRORS,
  GIT_CAPABILITY,
  GIT_ERRORS,
  GIT_LOG_MAX,
  GIT_METHODS,
  GIT_OUTPUT_MAX,
  GitBranchSchema,
  GitCommitSchema,
  GitDiffSchema,
  GitEntrySchema,
  GitFileStateSchema,
  GitHunkIdSchema,
  GitStatusSchema,
  PROTOCOL_VERSION,
  events,
  methods,
  type MethodName,
} from '../src/index.js';

const s = { sessionId: 's1' };
const hunk = { oldStart: 3, oldLines: 2, newStart: 3, newLines: 4, hash: 'a'.repeat(40) };
const commit = {
  sha: 'b'.repeat(40),
  parents: ['c'.repeat(40)],
  author: 'Wobble',
  email: 'wobble@example.com',
  time: 1_765_000_000_000,
  summary: 'Fix the thing',
};
const status = {
  repoRoot: '/home/wobble/app',
  chatPrefix: 'packages/a',
  branch: 'main',
  head: 'b'.repeat(40),
  upstream: 'origin/main',
  ahead: 1,
  behind: 0,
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

/** Each method with params it takes and a result it answers (the plan's shapes). */
const cases: Record<string, { params: object; result: unknown }> = {
  'git.status': { params: s, result: status },
  'git.stage': { params: { ...s, paths: ['a.ts', 'b/c.ts'] }, result: {} },
  'git.unstage': { params: { ...s, paths: ['a.ts'] }, result: {} },
  'git.discard': { params: { ...s, paths: ['a.ts'], trash: true }, result: { trashed: true } },
  'git.diff': {
    params: { ...s, path: 'a.ts', staged: true, context: 3 },
    result: {
      path: 'a.ts',
      binary: false,
      oldText: 'a\nb\n',
      newText: 'a\nB\nc\n',
      hunks: [{ id: hunk, header: '@@ -1,2 +1,3 @@', lines: [' a', '-b', '+B', '+c'] }],
    },
  },
  'git.applyHunk': { params: { ...s, path: 'a.ts', hunk, action: 'stage' }, result: {} },
  'git.commit': {
    params: { ...s, summary: 'Fix', description: 'Longer words.', amend: false },
    result: { sha: 'd'.repeat(40) },
  },
  'git.branches': {
    params: s,
    result: {
      branches: [
        {
          name: 'main',
          remote: null,
          upstream: 'origin/main',
          ahead: 0,
          behind: 2,
          current: true,
        },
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
  'git.checkout': { params: { ...s, branch: 'feature/x' }, result: {} },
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
      files: [{ path: 'a.ts', state: 'modified' }],
    },
  },
  'git.stash': { params: { ...s, message: 'WIP', includeUntracked: true }, result: {} },
  'git.stashList': {
    params: s,
    result: {
      stashes: [{ index: 0, name: 'stash@{0}', message: 'On main: WIP', time: commit.time }],
    },
  },
  'git.stashApply': { params: { ...s, index: 0, pop: true }, result: {} },
  'git.stashDrop': { params: { ...s, index: 0 }, result: {} },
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
  });

  it('status covers a detached HEAD, no commits yet, and a rebase in progress', () => {
    const detached = { ...status, branch: null, upstream: null };
    expect(GitStatusSchema.parse(detached)).toEqual(detached);
    const empty = { ...status, branch: 'main', head: null, upstream: null, entries: [] };
    expect(GitStatusSchema.parse(empty)).toEqual(empty);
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
    expect(GitStatusSchema.safeParse({ ...status, truncated: undefined }).success).toBe(false);
  });

  it('a commit and a branch have their fields', () => {
    expect(GitCommitSchema.parse(commit)).toEqual(commit);
    expect(GitCommitSchema.safeParse({ ...commit, parents: undefined }).success).toBe(false);
    const b = { name: 'x', remote: null, upstream: null, ahead: 0, behind: 0, current: false };
    expect(GitBranchSchema.parse(b)).toEqual(b);
    expect(GitBranchSchema.safeParse({ ...b, ahead: -1 }).success).toBe(false);
  });

  it('a hunk is known by its ranges and the sha1 of its lines', () => {
    expect(GitHunkIdSchema.parse(hunk)).toEqual(hunk);
    expect(GitHunkIdSchema.safeParse({ ...hunk, hash: 'nope' }).success).toBe(false);
    expect(GitHunkIdSchema.safeParse({ ...hunk, oldStart: -1 }).success).toBe(false);
  });

  it('a diff of an added file has no old text, a binary one no hunks', () => {
    const added = {
      path: 'n.ts',
      binary: false,
      oldText: null,
      newText: 'x\n',
      hunks: [
        { id: { ...hunk, oldStart: 0, oldLines: 0 }, header: '@@ -0,0 +1 @@', lines: ['+x'] },
      ],
    };
    expect(GitDiffSchema.parse(added)).toEqual(added);
    const binary = { path: 'a.png', binary: true, oldText: null, newText: null, hunks: [] };
    expect(GitDiffSchema.parse(binary)).toEqual(binary);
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

  it('a diff is unstaged, staged, or of a commit, never both', () => {
    const p = methods['git.diff'].params;
    expect(p.safeParse({ ...s, path: 'a.ts' }).success).toBe(true);
    expect(p.safeParse({ ...s, path: 'a.ts', commit: commit.sha }).success).toBe(true);
    expect(p.safeParse({ ...s, path: 'a.ts', staged: true, commit: commit.sha }).success).toBe(
      false,
    );
    expect(p.safeParse({ ...s, path: 'a.ts', context: -1 }).success).toBe(false);
  });

  it('applyHunk takes stage, unstage or discard', () => {
    const p = methods['git.applyHunk'].params;
    expect(p.safeParse({ ...s, path: 'a.ts', hunk, action: 'discard' }).success).toBe(true);
    expect(p.safeParse({ ...s, path: 'a.ts', hunk, action: 'revert' }).success).toBe(false);
  });

  it('a commit needs a summary and says whether it amends', () => {
    const p = methods['git.commit'].params;
    expect(p.safeParse({ ...s, summary: '', amend: false }).success).toBe(false);
    expect(p.safeParse({ ...s, summary: 'x' }).success).toBe(false);
    expect(p.safeParse({ ...s, summary: 'x', amend: true }).success).toBe(true);
  });

  it('log pages within its limit', () => {
    const p = methods['git.log'].params;
    expect(p.safeParse({ ...s, skip: 0, limit: GIT_LOG_MAX }).success).toBe(true);
    expect(p.safeParse({ ...s, skip: 0, limit: GIT_LOG_MAX + 1 }).success).toBe(false);
    expect(p.safeParse({ ...s, skip: -1, limit: 10 }).success).toBe(false);
  });

  it('branch names never start with a dash (they are arguments)', () => {
    expect(methods['git.checkout'].params.safeParse({ ...s, branch: '-f' }).success).toBe(false);
    expect(
      methods['git.createBranch'].params.safeParse({ ...s, name: '--x', checkout: false }).success,
    ).toBe(false);
    expect(methods['git.deleteBranch'].params.safeParse({ ...s, name: '-D' }).success).toBe(false);
  });

  it('stash entries are known by their index', () => {
    expect(methods['git.stashApply'].params.safeParse({ ...s, index: 0 }).success).toBe(false);
    expect(methods['git.stashDrop'].params.safeParse({ ...s, index: -1 }).success).toBe(false);
  });
});
