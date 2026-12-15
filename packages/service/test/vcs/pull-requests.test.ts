import { describe, expect, it, vi } from 'vitest';
import { PullRequestsSchema, type PullRequest } from '@threadgarden/protocol';
import { pullRequests } from '../../src/vcs/pull-requests.js';
import { Vcs } from '../../src/vcs/repo.js';
import { hasGit, makeRepo, sh } from './helpers.js';

const pr = {
  number: 7,
  title: 'Tidy up',
  author: { login: 'test-user' },
  headRefName: 'feat/tidy',
  baseRefName: 'main',
  isCrossRepository: false,
  isDraft: true,
  reviewDecision: 'CHANGES_REQUESTED',
  updatedAt: '2026-12-10T09:00:00Z',
  additions: 20,
  deletions: 7,
  changedFiles: 2,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
};
const response = (nodes: unknown[]) => ({
  code: 0,
  stdout: JSON.stringify({
    data: {
      repository: {
        nameWithOwner: 'Wobble/Example',
        defaultBranchRef: { name: 'main' },
        pullRequests: { totalCount: nodes.length, nodes },
      },
    },
  }),
  stderr: '',
});

describe.skipIf(!hasGit)('github.pullRequests', () => {
  it('resolves the chat repository through git and asks for a bounded page on GitHub', async () => {
    const root = makeRepo({ 'src/file': 'a' });
    sh(root, 'remote', 'add', 'origin', 'git@github.com:Wobble/Example.git');
    sh(root, 'remote', 'add', 'other', 'https://github.com/wobble/other');
    const repo = await new Vcs().open(root + '/src');
    const run = vi.fn().mockResolvedValue(response([pr]));
    const result = await pullRequests(repo, { run });
    expect(run).toHaveBeenCalledWith(
      'gh',
      [
        'api',
        '--hostname',
        'github.com',
        'graphql',
        '-f',
        'owner=wobble',
        '-f',
        'name=example',
        '-f',
        expect.stringContaining('pullRequests(states:OPEN, first:50'),
      ],
      { timeoutMs: 20000 },
    );
    const expected: PullRequest = {
      number: 7,
      title: 'Tidy up',
      author: 'test-user',
      head: 'feat/tidy',
      base: 'main',
      fork: false,
      draft: true,
      updatedAt: Date.parse(pr.updatedAt),
      files: 2,
      additions: 20,
      deletions: 7,
      checks: 'failed',
      review: 'changes',
    };
    expect(PullRequestsSchema.parse(result)).toEqual({
      repository: 'Wobble/Example',
      defaultBranch: 'main',
      total: 1,
      requests: [expected],
    });
  });

  it('uses the single remote, strips credentials and maps missing authors, statuses and reviews', async () => {
    const root = makeRepo();
    sh(root, 'remote', 'add', 'upstream', 'https://example@github.com/wobble/example.git');
    const repo = await new Vcs().open(root);
    const run = vi.fn().mockResolvedValue(
      response([
        {
          ...pr,
          author: null,
          reviewDecision: null,
          commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
        },
        {
          ...pr,
          number: 8,
          reviewDecision: 'APPROVED',
          commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
        },
        {
          ...pr,
          number: 9,
          reviewDecision: 'REVIEW_REQUIRED',
          commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
        },
      ]),
    );
    expect((await pullRequests(repo, { run })).requests).toMatchObject([
      { author: null, checks: 'none', review: 'none' },
      { checks: 'passed', review: 'approved' },
      { checks: 'pending', review: 'required' },
    ]);
    expect(JSON.stringify(run.mock.calls)).not.toContain('example@');
  });

  it('never sends git URLs or ambiguous repositories to gh', async () => {
    const root = makeRepo();
    const repo = await new Vcs().open(root);
    const run = vi.fn();
    const refused = () =>
      expect(pullRequests(repo, { run })).rejects.toMatchObject({ code: 'NO_GITHUB_REMOTE' });
    await refused();
    sh(root, 'remote', 'add', 'other', 'https://github.com/wobble/example.git');
    sh(root, 'remote', 'add', 'another', 'https://github.com/wobble/another.git');
    await refused();
    sh(root, 'remote', 'add', 'origin', 'https://github.com.invalid/wobble/example.git');
    await refused();
    sh(root, 'remote', 'set-url', 'origin', 'https://github.com/wobble/..');
    await refused();
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps command errors and unreadable responses private', async () => {
    const root = makeRepo();
    sh(root, 'remote', 'add', 'origin', 'git@github.com:wobble/example.git');
    const repo = await new Vcs().open(root);
    for (const code of [127, -1, 1, 0]) {
      const run = vi.fn().mockResolvedValue({ code, stdout: 'secret', stderr: 'secret' });
      await expect(pullRequests(repo, { run })).rejects.toMatchObject({
        code: code === 127 ? 'GH_NOT_READY' : 'GH_FAILED',
        message: expect.not.stringContaining('secret'),
      });
    }
  });
});
