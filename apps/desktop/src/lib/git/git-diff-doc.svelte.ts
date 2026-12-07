import { FILES_ERRORS, GIT_ERRORS, type GitDiff, type GitEntry } from '@threadgarden/protocol';
import { coalesced } from '../files/coalesce';
import { commitOfSource, type GitDiffSource } from '../files/diff-source';
import {
  CONNECTION_CODES,
  UNREACHABLE,
  type Ask,
  type FileProblem,
} from '../files/file-doc.svelte';
import { baseName } from '../files/paths';
import { RequestError } from '../service/client';
import type { Api } from '../state/api';
import { gitProblemText, gitUnsupportedText } from './git-client';
import {
  chatRelative,
  GIT_UNSUPPORTED,
  gitStatuses,
  isInsideChat,
  type GitStatuses,
  type GitStatusStore,
} from './git-status.svelte';
import type { HunkAction } from './hunks';

const toLf = (s: string): string => s.replace(/\r\n?/g, '\n');

const problemOf = (err: unknown): FileProblem =>
  err instanceof RequestError
    ? { code: err.code, message: err.message }
    : { code: 'ERROR', message: err instanceof Error ? err.message : String(err) };

const DONE: Record<HunkAction, string> = {
  stage: 'staged',
  unstage: 'unstaged',
  discard: 'discarded',
};

/** The two diffs show the same thing (so the view needn't be drawn again). */
const sameDiff = (a: GitDiff | null, b: GitDiff): boolean =>
  !!a &&
  a.oldText === b.oldText &&
  a.newText === b.newText &&
  a.oldMode === b.oldMode &&
  a.newMode === b.newMode &&
  a.binary === b.binary &&
  a.tooLarge === b.tooLarge &&
  a.orig === b.orig &&
  a.hunksTruncated === b.hunksTruncated &&
  a.hunks.length === b.hunks.length &&
  a.hunks.every((h, i) => h.id.hash === b.hunks[i]!.id.hash && h.header === b.hunks[i]!.header);

/**
 * A git diff tab (Git panel spec, "Diff tabs from the panel"): one file's
 * unstaged or staged changes, or a commit's, from `git.diff`, by hunk. The
 * unstaged and staged ones stage, unstage or discard a hunk at a time, by
 * the hunk's id (`git.applyHunk`); a commit's is read-only, and so is a file
 * outside the chat's folder. `path` is relative to the repository's top.
 *
 * It follows the chat's git status: each new status (a change on disk, a
 * tool call ending, the Git panel's own actions, the poll) asks for the
 * diff again, and the view is drawn again only when it changed.
 */
export class GitDiffDoc {
  readonly sessionId: string;
  readonly chatKey: string;
  readonly path: string;
  readonly source: GitDiffSource;
  /** A commit's renamed file's earlier path. */
  readonly orig: string | undefined;

  status = $state<'loading' | 'ready' | 'error'>('loading');
  error = $state<FileProblem | null>(null);
  diff = $state.raw<GitDiff | null>(null);
  /** Unified (one column) or side by side (old | new). */
  layout = $state<'unified' | 'split'>('unified');
  /** Bumped whenever the diff changes, so the view redraws. */
  revision = $state(0);
  /** A hunk's action is running: the others wait. */
  busy = $state(false);
  /** What the last action came to, when it didn't go through. */
  notice = $state<{ kind: 'stale' | 'error'; text: string } | null>(null);
  /** Where the tab was scrolled to. */
  scrollTop = 0;

  private readonly api: () => Api | null;
  private readonly statuses: GitStatuses;
  private readonly ask: Ask;
  private loading: Promise<void> | null = null;

  constructor(o: {
    api: () => Api | null;
    sessionId: string;
    /** The chat's key (`machineId/sessionId`): its git status says where its folder is. */
    chatKey: string;
    path: string;
    source: GitDiffSource;
    orig?: string;
    /** Asks before a discard. */
    ask: Ask;
    statuses?: GitStatuses;
  }) {
    this.api = o.api;
    this.sessionId = o.sessionId;
    this.chatKey = o.chatKey;
    this.path = o.path;
    this.source = o.source;
    this.orig = o.orig;
    this.ask = o.ask;
    this.statuses = o.statuses ?? gitStatuses;
  }

  get name(): string {
    return baseName(this.path);
  }

  /** The chat's git status (shared with the Git panel and the Files tree). */
  get store(): GitStatusStore {
    return this.statuses.of(this.chatKey);
  }

  /** The tab is on screen: the chat's status is kept fresh. Returns the function that says it went. */
  markVisible = (): (() => void) => this.statuses.markVisible(this.chatKey);

  /** The commit shown; null for the unstaged and staged diffs. */
  get commit(): string | null {
    return commitOfSource(this.source);
  }

  /** The file is under the chat's folder; false until a status says so. */
  get inside(): boolean {
    const s = this.store.status;
    return !!s && isInsideChat(s.chatPrefix, this.path);
  }

  /** The file's path in the chat's folder (for Open file, Add to chat); null outside it. */
  get chatPath(): string | null {
    const s = this.store.status;
    return s ? chatRelative(s.chatPrefix, this.path) || null : null;
  }

  /** The file's entry in the chat's git status; none when it has no changes (or no status yet). */
  get entry(): GitEntry | undefined {
    return this.store.status?.entries.find((e) => e.path === this.path);
  }

  /** Not tracked on disk (new, or deleted in the index and back): its discard is a delete. */
  get untracked(): boolean {
    const e = this.entry;
    return !!e && (e.index === 'untracked' || e.worktree === 'untracked');
  }

  /**
   * Each hunk's buttons: Stage and Discard on the unstaged diff, Unstage on
   * the staged one; none on a commit's, outside the chat's folder (the
   * service refuses those, `OUTSIDE_PROJECT`), or on a conflicted file (the
   * user fixes it in the editor and stages it whole).
   */
  get actions(): HunkAction[] {
    if (this.commit !== null || !this.inside || this.entry?.conflicted) return [];
    return this.source === 'git:staged' ? ['unstage'] : ['stage', 'discard'];
  }

  /** The old side, plain line breaks (`''` where the file wasn't); null when binary or too large. */
  get before(): string | null {
    const d = this.diff;
    return !d || d.binary || d.tooLarge ? null : toLf(d.oldText ?? '');
  }

  /** The new side, as `before`. */
  get after(): string | null {
    const d = this.diff;
    return !d || d.binary || d.tooLarge ? null : toLf(d.newText ?? '');
  }

  load = (): Promise<void> => (this.loading ??= this.read().finally(() => (this.loading = null)));

  ensure = (): Promise<void> =>
    this.status === 'ready' || this.loading ? (this.loading ?? Promise.resolve()) : this.load();

  /** The chat's machine connected (again): read again. */
  reconnected = async (): Promise<void> => {
    if (this.status === 'error') {
      const code = this.error?.code ?? '';
      // A machine updated for git (or back) reads it now.
      if (CONNECTION_CODES.has(code) || code === GIT_UNSUPPORTED) await this.load();
      return;
    }
    await this.refresh();
  };

  /** Something may have changed: the diff is asked for again (one at a time, at most one more queued). */
  refresh = (): Promise<void> => this.refreshOnce();

  /**
   * Stages, unstages or discards hunk `index` of the diff shown, by its id; a
   * discard asks first. The service checks the id against the file as it is
   * now: `STALE` (it changed, Claude editing it meanwhile) applies nothing,
   * says so, and shows the diff as it is now.
   */
  act = async (index: number, action: HunkAction): Promise<void> => {
    const hunk = this.diff?.hunks[index];
    if (this.busy || !hunk || !this.actions.includes(action)) return;
    this.busy = true;
    try {
      if (action === 'discard' && this.untracked) {
        await this.discardNewFile();
        return;
      }
      if (
        action === 'discard' &&
        !(await this.ask({
          title: `Discard this change to ${this.name}?`,
          description: "Its lines go back to how they were staged. This can't be undone.",
          confirmLabel: 'Discard',
          destructive: true,
        }))
      ) {
        return;
      }
      const api = this.api();
      if (!api) {
        this.notice = { kind: 'error', text: "The chat's machine isn't connected." };
        return;
      }
      this.notice = null;
      try {
        await api.request('git.applyHunk', {
          sessionId: this.sessionId,
          path: this.path,
          hunk: hunk.id,
          action,
        });
      } catch (err) {
        const p = problemOf(err);
        this.notice =
          p.code === GIT_ERRORS.stale
            ? {
                kind: 'stale',
                text: `The file changed, so nothing was ${DONE[action]}. These are its changes now.`,
              }
            : { kind: 'error', text: gitProblemText(p.code, p.message, '') };
      }
      // The diff as it is now (drawn again, so the buttons come back), and the panels' status.
      await this.readDiff(true);
      void this.store.refresh();
    } finally {
      this.busy = false;
    }
  };

  /**
   * Discarding a new file's change deletes the file: as the Git panel's
   * Discard does (`git.discard`), to the bin where the machine has one, after
   * a confirm that says where; a bin that refuses asks again before for good.
   */
  private discardNewFile = async (): Promise<void> => {
    const api = this.api();
    if (!api) {
      this.notice = { kind: 'error', text: "The chat's machine isn't connected." };
      return;
    }
    const paths = [this.path];
    const call = (o: { dryRun?: boolean; trash?: boolean }) =>
      api.request('git.discard', { sessionId: this.sessionId, paths, ...o });
    try {
      const { trashed } = await call({ dryRun: true });
      const ok = await this.ask({
        title: `Discard changes to ${this.name}?`,
        description: trashed
          ? 'The file is new: it goes to the bin.'
          : "The file is new and this machine has no bin: it's deleted for good.",
        confirmLabel: 'Discard',
        destructive: true,
      });
      if (!ok) return;
      this.notice = null;
      try {
        await call({ trash: trashed });
      } catch (err) {
        const p = problemOf(err);
        if (p.code !== FILES_ERRORS.trashFailed) throw err;
        const reason =
          p.message
            .replace(/^It couldn't go to the bin:\s*/, '')
            .replace(/[.\s]+$/, '')
            .trim() || 'no reason given';
        const forGood = await this.ask({
          title: `The bin refused: ${reason}. Delete ${this.name} for good?`,
          description: '',
          confirmLabel: 'Delete for good',
          destructive: true,
        });
        if (!forGood) return;
        await call({ trash: false });
      }
    } catch (err) {
      const p = problemOf(err);
      this.notice = { kind: 'error', text: gitProblemText(p.code, p.message, '') };
    }
    await this.readDiff(true);
    void this.store.refresh();
  };

  private readonly refreshOnce = coalesced(() => this.readDiff(false));

  private request = (api: Api): Promise<GitDiff> =>
    api.request('git.diff', {
      sessionId: this.sessionId,
      path: this.path,
      ...(this.source === 'git:staged' ? { staged: true } : {}),
      ...(this.commit !== null ? { commit: this.commit } : {}),
      ...(this.commit !== null && this.orig ? { orig: this.orig } : {}),
    });

  /** Asks for the diff again once it was read; `force`: draws it again even when the same. */
  private readDiff = async (force: boolean): Promise<void> => {
    const api = this.api();
    if (!api || this.status !== 'ready') return;
    try {
      const d = await this.request(api);
      if (!force && sameDiff(this.diff, d)) return;
      this.diff = d;
      this.revision++;
    } catch (err) {
      // Gone from the diff's side (staged away, say): it says so; else it keeps what it showed.
      const p = problemOf(err);
      if (!CONNECTION_CODES.has(p.code) && p.code !== 'ERROR') {
        this.error = p;
        this.status = 'error';
      }
    }
  };

  private read = async (): Promise<void> => {
    const deps = this.statuses.deps;
    const machineId = this.store.machineId;
    if (deps.supports(machineId) === false) {
      // A tab restored on a machine whose service has no `git`.
      this.status = 'error';
      this.error = {
        code: GIT_UNSUPPORTED,
        message: gitUnsupportedText(deps.machineName(machineId)),
      };
      return;
    }
    const api = this.api();
    if (!api) {
      this.status = 'error';
      this.error = { code: UNREACHABLE, message: "The chat's machine isn't connected." };
      return;
    }
    try {
      this.diff = await this.request(api);
      this.error = null;
      this.status = 'ready';
      this.revision++;
    } catch (err) {
      this.error = problemOf(err);
      this.status = 'error';
    }
  };
}
