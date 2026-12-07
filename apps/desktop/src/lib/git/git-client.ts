/**
 * Git in a chat: the `git.*` methods as plain calls for one chat, so the Git
 * panel, the diff tabs and the Files tree need not know the wire shape.
 * Spec: docs/superpowers/specs/2026-12-07-git-panel-design.md.
 */
import {
  GIT_ERRORS,
  GIT_METHODS,
  type GitCommit,
  type GitMethodName,
  type Params,
  type Result,
} from '@threadgarden/protocol';
import type { Api } from '../state/api';

/** What a client needs of a connection: the chat's machine's `request`. */
export type GitConn = Pick<Api, 'request'>;

type Short<M extends string> = M extends `git.${infer S}` ? S : never;
type Args<M extends GitMethodName> = Omit<Params<M>, 'sessionId'>;
type Call<M extends GitMethodName> =
  // Nothing to give but the chat: the argument may be left out.
  object extends Args<M> ? (p?: Args<M>) => Promise<Result<M>> : (p: Args<M>) => Promise<Result<M>>;

/**
 * One method per `git.*` method, named without `git.` (`status`, `stage`,
 * `applyHunk`, `continue`, …), each taking that method's params without
 * `sessionId`: `client.stage({ paths: ['src/a.ts'] })`, `client.status()`.
 * Failures reject with the service's `RequestError` (its `code`: `GIT_ERRORS`).
 */
export type GitClient = { [M in GitMethodName as Short<M>]: Call<M> };

export const gitClient = (conn: GitConn, sessionId: string): GitClient =>
  Object.fromEntries(
    GIT_METHODS.map((method) => [
      method.slice('git.'.length),
      (p: object = {}) => conn.request(method, { ...p, sessionId } as Params<typeof method>),
    ]),
  ) as GitClient;

/** What the panel says when the chat's folder is in no repository. */
export const NOT_A_REPO_TEXT = 'Not a git repository';

/** What the panel says for a machine whose service has no `git`. */
export const gitUnsupportedText = (machineName: string): string =>
  `Update Threadgarden on ${machineName} for Git.`;

/** Longest git message the panel shows; the rest is cut. */
const MESSAGE_MAX = 2000;

/** What the panel says when a push is refused because the remote has new commits (`REJECTED`). */
export const REJECTED_TEXT = 'The remote has new commits. Pull first.';

/**
 * A git failure in the panel's words: plain lines for the codes that have
 * them (spec, "Errors"), else git's own message, trimmed. A hook's output
 * (`HOOK_FAILED`) keeps its end when cut, where the hook says what failed;
 * other messages keep their start.
 */
export const gitProblemText = (code: string, message: string, machineName: string): string => {
  switch (code) {
    case GIT_ERRORS.auth:
      return `Push needs a login on ${machineName}. Set up an SSH key or run \`gh auth setup-git\` there.`;
    case GIT_ERRORS.notARepo:
      return NOT_A_REPO_TEXT;
    case GIT_ERRORS.diverged:
      return 'The branches have diverged. Pull with merge or rebase in a terminal for now.';
    case GIT_ERRORS.rejected:
      return REJECTED_TEXT;
    case GIT_ERRORS.locked:
      return 'Another git is working in this repository. If none is, delete .git/index.lock there.';
    case GIT_ERRORS.hookFailed: {
      const text = message.trim();
      return text.length > MESSAGE_MAX ? `…${text.slice(-MESSAGE_MAX)}` : text;
    }
    default: {
      const text = message.trim();
      return text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX)}…` : text;
    }
  }
};

/**
 * History so far with the next `git.log` page after it, each sha once: pages
 * overlap when commits arrive between them.
 */
export const appendCommits = (
  shown: readonly GitCommit[],
  page: readonly GitCommit[],
): GitCommit[] => {
  const seen = new Set(shown.map((c) => c.sha));
  return [...shown, ...page.filter((c) => !seen.has(c.sha) && seen.add(c.sha))];
};
