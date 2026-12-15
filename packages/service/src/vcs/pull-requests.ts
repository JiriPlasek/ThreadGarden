import { z } from 'zod';
import {
  GITHUB_REPO,
  PULL_REQUEST_LIMIT,
  PullRequestsSchema,
  type PullRequest,
  type PullRequests,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';
import { githubRepoOf, systemTools, type Tools } from '../projects/github.js';
import type { Repo } from './repo.js';
import { defaultRemoteOf, remotesOf } from './status.js';

// Ask for GitHub's aggregate status, including checks beyond the first page.
// Owner and name are variables. The query and API host are never repository input.
const query = `query($owner:String!, $name:String!) {
  repository(owner:$owner, name:$name) {
    nameWithOwner
    defaultBranchRef { name }
    pullRequests(states:OPEN, first:${PULL_REQUEST_LIMIT}, orderBy:{field:UPDATED_AT,direction:DESC}) {
      totalCount
      nodes {
        number title author { login } isDraft headRefName baseRefName isCrossRepository
        reviewDecision updatedAt additions deletions changedFiles
        commits(last:1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

const pull = z.object({
  number: z.number(),
  title: z.string(),
  author: z.object({ login: z.string() }).nullable(),
  headRefName: z.string(),
  baseRefName: z.string(),
  isCrossRepository: z.boolean(),
  isDraft: z.boolean(),
  reviewDecision: z.string().nullable(),
  updatedAt: z.string(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }),
      }),
    ),
  }),
});

const result = z.object({
  data: z.object({
    repository: z.object({
      nameWithOwner: z.string(),
      defaultBranchRef: z.object({ name: z.string() }).nullable(),
      pullRequests: z.object({ totalCount: z.number(), nodes: z.array(pull) }),
    }),
  }),
});

const summary = (pr: z.infer<typeof pull>): PullRequest => {
  const state = pr.commits.nodes[0]?.commit.statusCheckRollup?.state;
  const decision = pr.reviewDecision;
  return {
    number: pr.number,
    title: pr.title,
    author: pr.author?.login ?? null,
    head: pr.headRefName,
    base: pr.baseRefName,
    fork: pr.isCrossRepository,
    draft: pr.isDraft,
    updatedAt: Date.parse(pr.updatedAt),
    files: pr.changedFiles,
    additions: pr.additions,
    deletions: pr.deletions,
    checks:
      state === 'SUCCESS'
        ? 'passed'
        : state === 'FAILURE' || state === 'ERROR'
          ? 'failed'
          : state === 'PENDING' || state === 'EXPECTED'
            ? 'pending'
            : state
              ? 'unknown'
              : 'none',
    review:
      decision === 'APPROVED'
        ? 'approved'
        : decision === 'CHANGES_REQUESTED'
          ? 'changes'
          : decision === 'REVIEW_REQUIRED'
            ? 'required'
            : 'none',
  };
};

export const pullRequests = async (
  repo: Repo,
  tools: Pick<Tools, 'run'> = systemTools,
): Promise<PullRequests> => {
  // A read follows any pending git writes. Don't hold a lane over the network.
  const slug = await repo.read(async () => {
    const remote = defaultRemoteOf(await remotesOf(repo));
    if (!remote) return null;
    return githubRepoOf(await repo.text(['remote', 'get-url', '--', remote]));
  });
  if (!slug || !GITHUB_REPO.test(slug)) {
    throw new ServiceError(
      'NO_GITHUB_REMOTE',
      'This repository needs a github.com origin or a single GitHub remote.',
    );
  }

  const [owner, name] = slug.split('/');
  const r = await tools.run(
    'gh',
    [
      'api',
      '--hostname',
      'github.com',
      'graphql',
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-f',
      `query=${query}`,
    ],
    { timeoutMs: 20000 },
  );
  if (r.code === 127)
    throw new ServiceError('GH_NOT_READY', 'Install GitHub CLI (gh) on the chat’s machine.');
  if (r.code === -1)
    throw new ServiceError('GH_FAILED', 'GitHub timed out. Check the connection and try again.');
  if (r.code !== 0) {
    // Don't relay raw stderr, remote URLs, configuration or credentials.
    throw new ServiceError(
      'GH_FAILED',
      `Cannot read ${slug}. Check repository access and run gh auth login on the chat’s machine.`,
    );
  }
  try {
    const {
      nameWithOwner,
      defaultBranchRef,
      pullRequests: page,
    } = result.parse(JSON.parse(r.stdout)).data.repository;
    return PullRequestsSchema.parse({
      repository: nameWithOwner,
      defaultBranch: defaultBranchRef?.name ?? null,
      total: page.totalCount,
      requests: page.nodes.map(summary),
    });
  } catch {
    throw new ServiceError('GH_FAILED', 'GitHub returned an unreadable pull request list.');
  }
};
