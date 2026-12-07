/**
 * What the Git panel's parts share: the chat's git client and status store,
 * the action running, and the one problem shown in the panel's bar (spec
 * "Errors": git's own message, trimmed, or the plain line for its code).
 */
import { GIT_ERRORS } from '@threadgarden/protocol';
import type { GitClient } from '../../git/git-client';
import { gitProblemText } from '../../git/git-client';
import type { GitStatusStore } from '../../git/git-status.svelte';
import { RequestError } from '../../service/client';

/** A problem in the panel's bar. */
export type PanelProblem = {
  text: string;
  code: string;
  /** Kept as git wrote it (a hook's output): shown in a block, line breaks and all. */
  verbatim?: boolean;
  /** A switch refused for local changes (`DIRTY`): the bar offers Stash and switch. */
  switchTo?: { branch: string; remote?: string };
};

/**
 * What the failure handler of `run` may answer: a problem in its own words,
 * null or undefined for the usual words, or false for nothing shown (the
 * caller takes it from there).
 */
export type OnError = (code: string, message: string) => PanelProblem | null | undefined | false;

/** The commit box's text, kept per chat while the panel isn't shown (a diff opened over it). */
export type CommitDraft = {
  summary: string;
  description: string;
  amend: boolean;
  /** The merge whose message filled the box last (it is filled once). */
  prefilled: string;
};

const drafts = new WeakMap<object, Map<string, CommitDraft>>();

/**
 * Chat `chatKey`'s commit draft, kept as long as `owner` (the status stores)
 * is: the panel closing and opening again finds it as it was.
 */
export const commitDraft = (owner: object, chatKey: string): CommitDraft => {
  let all = drafts.get(owner);
  if (!all) drafts.set(owner, (all = new Map()));
  const kept = all.get(chatKey);
  if (kept) return kept;
  const fresh = $state<CommitDraft>({ summary: '', description: '', amend: false, prefilled: '' });
  all.set(chatKey, fresh);
  return fresh;
};

export class GitPanelState {
  /** The action running (its name), or null: one at a time, the others refused meanwhile. */
  busy = $state<string | null>(null);
  problem = $state<PanelProblem | null>(null);
  /** A short note after an action ("Nothing to stash."). */
  note = $state<string | null>(null);
  /** The stash Stash and switch left behind, offered back with Apply. */
  switchStash = $state<{ message: string; sha: string } | null>(null);

  constructor(
    private readonly deps: {
      client: () => GitClient | null;
      store: () => GitStatusStore;
      machineName: () => string;
    },
  ) {}

  get client(): GitClient | null {
    return this.deps.client();
  }

  get store(): GitStatusStore {
    return this.deps.store();
  }

  /**
   * Runs one action on the repository, unless one is running already (then
   * nothing happens and the answer is false): the bar is cleared first and
   * shows its failure after (`onError` may say it in its own words); status
   * is asked again either way. True when it worked.
   */
  run = async (
    name: string,
    action: (client: GitClient) => Promise<unknown>,
    onError?: OnError,
  ): Promise<boolean> => {
    const client = this.client;
    if (!client || this.busy !== null) return false;
    this.problem = null;
    this.note = null;
    this.busy = name;
    try {
      await action(client);
      return true;
    } catch (err) {
      const { code, message } = codeOf(err);
      const own = onError?.(code, message);
      this.problem = own === false ? null : (own ?? this.problemOf(code, message));
      return false;
    } finally {
      this.busy = null;
      void this.store.refresh();
    }
  };

  /** The bar's words for a failure. */
  problemOf = (code: string, message: string): PanelProblem => {
    const text = gitProblemText(code, message, this.deps.machineName());
    return { code, text, verbatim: code === GIT_ERRORS.hookFailed || text.includes('\n') };
  };

  /**
   * The stashes as listed now: the Stash and switch line goes once its stash
   * isn't among them (applied with Pop, dropped, here or elsewhere).
   */
  stashesSeen = (shas: readonly string[]): void => {
    if (this.switchStash && !shas.includes(this.switchStash.sha)) this.switchStash = null;
  };

  /** A stash was applied (or popped): the Stash and switch line goes when it was that one. */
  stashApplied = (sha: string): void => {
    if (this.switchStash?.sha === sha) this.switchStash = null;
  };

  dismiss = (): void => {
    this.problem = null;
  };

  /**
   * Push needs a branch and a commit; a branch with no upstream is published
   * to the default remote (none: there is nowhere to push).
   */
  get pushable(): 'push' | 'publish' | null {
    const s = this.store.status;
    if (!s?.branch || !s.head) return null;
    if (s.upstream) return 'push';
    return s.defaultRemote ? 'publish' : null;
  }

  /** Pushes the branch, or publishes it (never forced). */
  push = (): Promise<boolean> => {
    const how = this.pushable;
    if (!how) return Promise.resolve(false);
    return this.run(how, (c) => c.push(how === 'publish' ? { publish: true } : {}));
  };
}

export const codeOf = (err: unknown): { code: string; message: string } => ({
  code: err instanceof RequestError ? err.code : 'ERROR',
  message: err instanceof Error ? err.message : String(err),
});
