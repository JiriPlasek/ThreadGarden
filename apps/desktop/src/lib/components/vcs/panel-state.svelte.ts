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

export class GitPanelState {
  /** The action running (its name), or null. */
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
   * Runs one action on the repository: the bar is cleared first and shows its
   * failure after (`onError` may say it in its own words); status is asked
   * again either way. True when it worked.
   */
  run = async (
    name: string,
    action: (client: GitClient) => Promise<unknown>,
    onError?: (code: string, message: string) => PanelProblem | null | undefined,
  ): Promise<boolean> => {
    const client = this.client;
    if (!client) return false;
    this.problem = null;
    this.note = null;
    this.busy = name;
    try {
      await action(client);
      return true;
    } catch (err) {
      const { code, message } = codeOf(err);
      this.problem = onError?.(code, message) ?? this.problemOf(code, message);
      return false;
    } finally {
      this.busy = null;
      void this.store.refresh();
    }
  };

  /** The bar's words for a failure. */
  problemOf = (code: string, message: string): PanelProblem => ({
    code,
    text: gitProblemText(code, message, this.deps.machineName()),
    verbatim: code === GIT_ERRORS.hookFailed || message.includes('\n'),
  });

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
