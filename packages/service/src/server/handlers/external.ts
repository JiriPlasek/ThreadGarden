/** Router handlers for external sessions, resume safety and system status. */
import { endProcessTree } from '../../external/end-process.js';
import type { ExternalPoller, ExternalSession } from '../../external/poller.js';
import {
  checkResume,
  isEnded,
  resumeCommand,
  type ResumeCheck,
} from '../../external/resume-safety.js';
import type { ClaudeFound, ClaudeProblem } from '../../sdk/claude-path.js';
import { ServiceError, type Router } from '../router.js';
import { isCodexSession } from '../../sdk/providers.js';

export type ExternalHandlerDeps = {
  /** Absent when `claude` cannot be run; resume checks then answer `unverified`. */
  poller?: ExternalPoller;
  /**
   * Whether `claude agents` can be run right now (e.g. `claude` has been
   * located). While false, resume checks answer `unverified` without trying.
   * Default: always.
   */
  externalUsable?: () => boolean;
  /** `SDKSessionInfo.lastModified` from the history index; never a transcript stat. */
  lastModifiedOf: (sessionId: string) => number | undefined;
  /**
   * A Codex chat was paused here by idle reclaim and its freshly read history
   * is unchanged (`SessionHost.canResumeAutomatically`).
   */
  canResumeAutomatically?: (sessionId: string) => Promise<boolean>;
  /** Where a failed history read for that shortcut is reported (default: not at all). */
  onError?: (err: unknown, context: string) => void;
  /** Where `claude` was found, or why not; undefined while unknown. */
  claude: () => ClaudeFound | ClaudeProblem | undefined;
  /** Settles once a search for `claude` in progress has finished (answers wait for it). */
  located?: () => Promise<void>;
  indexing: () => { done: number; total: number };
  now?: () => number;
  /** Runs `claude <args>` (the poller's runner); needed by `external.stop`. */
  run?: (args: string[]) => Promise<string>;
  /** Ends another process holding a chat (`external.stop`). Default: `endProcessTree`. */
  endProcess?: (pid: number) => Promise<void>;
  /** How long `external.stop` waits for an ended process to leave `claude agents`. */
  stopWaitMs?: number;
  resumeCommand?: (sessionId: string) => Promise<string | undefined>;
  requireCodex?: () => Promise<void>;
  codexInfo?: () => { path: string; home: string; historyProblem?: string };
};

export const STOP_WAIT_MS = 5_000;
const STOP_POLL_MS = 250;

/** Background-session short ids as `claude agents` prints them; anything else is refused. */
const SHORT_ID = /^[A-Za-z0-9][A-Za-z0-9_]*$/;

/**
 * Resume safety (§4.4) for `sessionId`, with a fresh `claude agents` answer
 * (not the up to 10 s old poll); `unverified` when the command is unusable.
 * Shared by `chat.resumeCheck` and the server-side gate in `chat.send`.
 * `shortcut: false` skips the idle-reclaim shortcut for a caller that only
 * needs `blocked` (it costs Codex history reads).
 */
export const makeResumeChecker =
  (
    deps: Pick<
      ExternalHandlerDeps,
      | 'poller'
      | 'externalUsable'
      | 'lastModifiedOf'
      | 'now'
      | 'located'
      | 'canResumeAutomatically'
      | 'onError'
    >,
  ) =>
  async (sessionId: string, o: { shortcut?: boolean } = {}): Promise<ResumeCheck> => {
    if (isCodexSession(sessionId)) {
      // Read the history alongside the runtime poll rather than after it; the answer
      // (and a failed read) matters only if the poll allows the shortcut (below).
      const read: Promise<{ unchanged: boolean; failed?: unknown }> =
        o.shortcut === false || !deps.poller || !deps.canResumeAutomatically
          ? Promise.resolve({ unchanged: false })
          : deps.canResumeAutomatically(sessionId).then(
              (unchanged) => ({ unchanged }),
              (failed: unknown) => ({ unchanged: false, failed: failed ?? 'failed' }),
            );
      const external = (await deps.poller?.current('codex')) ?? null;
      const check = checkResume({
        sessionId,
        external,
        lastModified: deps.lastModifiedOf(sessionId) ?? 0,
        now: (deps.now ?? Date.now)(),
      });
      // The handoff shortcut after an idle reclaim needs all three: the shared runtime
      // answered (unreachable: we know nothing, so ask), it doesn't hold the chat, and
      // the history (including its newest turn) is unchanged since the reclaim. Blind
      // spots, neither in the shared runtime nor in the history: an independent `codex
      // resume` in a terminal that is open but has not run a turn yet, or whose last
      // turn came before this chat's own last turn and that is still open.
      if (external !== null && check.status !== 'blocked') {
        const { unchanged, failed } = await read;
        if (failed !== undefined)
          deps.onError?.(failed, `check paused history (session ${sessionId})`);
        if (unchanged)
          return {
            status: 'ok',
            reason: 'This chat was automatically paused here and its history is unchanged.',
            recentlyModified: false,
          };
      }
      return check;
    }
    await deps.located?.();
    return checkResume({
      sessionId,
      external:
        deps.poller && (deps.externalUsable?.() ?? true)
          ? await deps.poller.current('claude')
          : null,
      lastModified: deps.lastModifiedOf(sessionId) ?? 0,
      now: (deps.now ?? Date.now)(),
    });
  };

export const registerExternalHandlers = (router: Router, deps: ExternalHandlerDeps): void => {
  const { poller } = deps;
  const resumeCheck = makeResumeChecker(deps);

  /** Exit zero only acknowledges a stop request; confirm its effect in the session list. */
  const confirmStopped = async (
    list: ExternalPoller,
    stillRunning: (entry: ExternalSession) => boolean,
    pending: string,
  ): Promise<void> => {
    const until = Date.now() + (deps.stopWaitMs ?? STOP_WAIT_MS);
    for (;;) {
      const current = await list.current('claude');
      if (current && !current.some(stillRunning)) return;
      if (Date.now() >= until) throw new ServiceError('STOP_PENDING', pending);
      await new Promise((r) => setTimeout(r, STOP_POLL_MS));
    }
  };

  /** Ends the process holding `sessionId`, then waits until `claude agents` no longer lists it. */
  const endHolder = async (list: ExternalPoller, sessionId: string, pid: number): Promise<void> => {
    try {
      await (deps.endProcess ?? endProcessTree)(pid);
    } catch (err) {
      throw new ServiceError(
        'STOP_FAILED',
        `Ending process ${pid} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await confirmStopped(
      list,
      (e) => e.sessionId === sessionId && e.pid === pid,
      `A stop signal was sent to process ${pid}, but its exit has not been confirmed yet. It may need more time; refresh before trying to continue here.`,
    );
  };

  router.register('ui.visibility', async (p) => {
    poller?.setVisible(p.visible);
    return {};
  });

  router.register('chat.resumeCheck', async (p) => resumeCheck(p.sessionId));

  router.register('chat.resumeCommand', async (p) => ({
    command:
      (await deps.resumeCommand?.(p.sessionId)) ??
      resumeCommand(
        p.sessionId,
        poller?.providerAvailable('claude')
          ? poller.snapshot().filter((e) => e.kind !== 'codex')
          : null,
      ),
  }));

  /**
   * Stops a chat running outside Threadgarden. A background session goes through
   * Claude Code's documented `claude stop <id>`; one held by another process (a
   * terminal, an editor's agent) is ended by the pid `claude agents` lists for
   * it, which Claude Code checks against the process's start time.
   */
  router.register('external.stop', async (p) => {
    // A Codex thread is never stopped from here, and finding it needs no Claude
    // Code: it is refused as not stoppable rather than reported as not running.
    if (isCodexSession(p.sessionId)) {
      const codex = poller ? await poller.current('codex') : null;
      if (!codex)
        throw new ServiceError('EXTERNAL_UNAVAILABLE', 'Codex’s shared runtime is not available.');
      if (!codex.some((e) => e.sessionId === p.sessionId))
        throw new ServiceError('NOT_EXTERNAL', 'This chat is not running outside Threadgarden.');
      throw new ServiceError(
        'NOT_STOPPABLE',
        'Threadgarden cannot stop a Codex thread. Stop it in the application running it.',
      );
    }
    await deps.located?.();
    const usable = deps.externalUsable?.() ?? true;
    const list = poller && deps.run && usable ? await poller.current('claude') : null;
    if (!list || !deps.run || !poller) {
      throw new ServiceError(
        'EXTERNAL_UNAVAILABLE',
        'Claude Code’s session list is not available.',
      );
    }
    // A session open in a terminal and as a background session at once: stop the
    // background one with `claude stop`, never end the user's terminal for it,
    // whatever order `claude agents` lists them in.
    const listed = list.filter((e) => e.sessionId === p.sessionId);
    const entry =
      listed.find((e) => e.kind === 'background' && !isEnded(e)) ??
      listed.find((e) => !isEnded(e)) ??
      listed[0];
    if (!entry)
      throw new ServiceError('NOT_EXTERNAL', 'This chat is not running outside Threadgarden.');
    if (entry.kind !== 'background' && entry.pid !== undefined) {
      await endHolder(poller, p.sessionId, entry.pid);
      return {};
    }
    if (entry.kind !== 'background' || !entry.shortId || !SHORT_ID.test(entry.shortId)) {
      throw new ServiceError(
        'NOT_STOPPABLE',
        'This chat has no usable process id or background session id. Stop it in the application running it.',
      );
    }
    try {
      await deps.run(['stop', entry.shortId]);
    } catch (err) {
      throw new ServiceError(
        'STOP_FAILED',
        `claude stop ${entry.shortId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Only the entry stopped: the same session may also be open in a terminal.
    const { shortId } = entry;
    await confirmStopped(
      poller,
      (e) =>
        e.sessionId === p.sessionId &&
        e.kind === 'background' &&
        e.shortId === shortId &&
        !isEnded(e),
      'Claude Code still reports this background session as running, or its session list is unavailable. Its stop has not been confirmed. Refresh before trying to continue here.',
    );
    return {};
  });

  router.register('system.status', async () => {
    // Not "missing" while still looking: the setup screen must not flash at start.
    await deps.located?.();
    const c = deps.claude();
    const claude =
      c === undefined
        ? { found: false, problem: 'Claude Code has not been located yet.' }
        : 'path' in c
          ? { found: true, path: c.path, version: c.version }
          : { found: false, problem: c.detail };
    let codex:
      | {
          found: boolean;
          problem?: string;
          path?: string;
          home?: string;
          historyProblem?: string;
          externalAvailable?: boolean;
        }
      | undefined;
    if (deps.requireCodex) {
      try {
        await deps.requireCodex();
        codex = {
          found: true,
          ...deps.codexInfo?.(),
          externalAvailable: poller?.providerAvailable('codex') ?? false,
        };
      } catch (error) {
        codex = { found: false, problem: error instanceof Error ? error.message : String(error) };
      }
    }
    return {
      ...(codex ? { codex } : {}),
      claude,
      // Claude's own list: Settings says terminal and background sessions are shown.
      externalAvailable: poller?.providerAvailable('claude') ?? false,
      indexing: deps.indexing(),
    };
  });
};
