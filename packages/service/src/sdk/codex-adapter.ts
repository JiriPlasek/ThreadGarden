/** Codex's thread/turn protocol translated at the existing chat event boundary. */
import { CodexSkills, leadingSkill } from './codex-skills.js';
import { codexOneShot } from './codex-one-shot.js';
import { CODEX_COMMANDS, codexCommand, isBareCompact, reviewTarget } from './codex-commands.js';
import { OUTPUT_TAIL, PARTIAL_MS, SummaryText, TailText } from './codex-partials.js';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountInfo,
  AgentSession,
  Effort,
  HistoryRevision,
  ModelInfo,
  OneShotOptions,
  PermissionMode,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
  StartOptions,
} from './adapter.js';
import {
  CodexRpcError,
  connectCodex,
  initializeCodex,
  type CodexConnection,
  type ConnectCodex,
  type RpcMessage,
} from './codex-client.js';
import { CodexStore, type CodexRecord } from './codex-store.js';
import { codexModel } from './providers.js';
import { CodexHistory } from './codex-history.js';
import { requestCodexGoal } from './codex-goal.js';
import { readCodexCatalog } from './codex-catalog.js';
import type {
  CodexGoalAction,
  CodexGoalResult,
  CodexCatalogKind,
  CodexCatalogResult,
} from '@threadgarden/protocol';
import { TurnUsage, codexUsage } from './codex-usage.js';
import { itemMessages, rec, str, type Rec } from './codex-events.js';
import { CodexTasks } from './codex-tasks.js';
import { endCodexLeftovers } from './codex-leftovers.js';
import { CODEX_INSTRUCTIONS } from '../chat/tg-tools.js';
import {
  callProcessTool,
  codexProcessTool,
  CODEX_PROCESS_TOOLS,
  PROCESS_INSTRUCTIONS,
} from '../chat/process-tools.js';
import {
  callThreadTool,
  CODEX_THREAD_TOOLS,
  codexThreadTool,
  ORIGINAL_THREAD_INSTRUCTIONS,
  THREAD_INSTRUCTIONS,
} from '../chat/thread-tools.js';

/** Explicit equivalents of the supported UI modes. Do not silently reinterpret Claude-only modes. */
export const codexPermissions = (
  mode: string = 'default',
): {
  approvalPolicy: string;
  sandbox: string;
  sandboxPolicy: Rec;
  approvalsReviewer?: string;
} => {
  switch (mode) {
    case 'bypassPermissions':
      return {
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
      };
    case 'default':
    case 'plan':
      return {
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      };
    case 'acceptEdits':
    case 'auto':
      return {
        approvalPolicy: 'on-request',
        ...(mode === 'auto' ? { approvalsReviewer: 'auto_review' } : {}),
        sandbox: 'workspace-write',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      };
    default:
      throw new Error(`Codex does not support permission mode "${mode}".`);
  }
};

class MessageQueue implements AsyncIterable<SDKMessage> {
  private items: SDKMessage[] = [];
  private wake?: () => void;
  private ended = false;
  private error?: Error;
  push(message: SDKMessage): void {
    if (!this.ended) {
      this.items.push(message);
      this.wake?.();
    }
  }
  end(error?: Error): void {
    this.ended = true;
    this.error ??= error;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    while (true) {
      const item = this.items.shift();
      if (item) {
        yield item;
        continue;
      }
      if (this.ended) {
        if (this.error) throw this.error;
        return;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
  }
}

/** The running turn's id while a compaction Codex accepted has not reported its own. */
const COMPACTING = 'compact';

/** How long Threadgarden waits on Codex (tests shorten them). */
export type CodexTiming = {
  /** For a compaction's `turn/started`, before it stops waiting and the chat goes on. */
  compactStartMs: number;
  /** For that id when Stop is pressed, before Stop lets the compaction go. */
  stopCompactMs: number;
  /**
   * For Codex to take up, in a turn of its own, a steered message its turn
   * accepted but ended without reading, before Threadgarden sends it again.
   */
  unreadSteerMs: number;
  /** For Codex to end what a thread left running, before its process is closed. */
  cleanMs: number;
  /** For a chat's old process to go, before the chat is resumed. */
  leaveMs: number;
};
export const CODEX_TIMING: CodexTiming = {
  compactStartMs: 15_000,
  stopCompactMs: 2_000,
  unreadSteerMs: 1_500,
  cleanMs: 1_000,
  leaveMs: 5_000,
};

/** The text of a message's content: a string, or its text blocks. */
const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((block) => (rec(block).type === 'text' ? str(rec(block).text) : '')).join('')
      : '';

/** Where a child agent's message nests: its spawn call, its thread, its turn. */
type ChildContext = { parent_tool_use_id: string; parent_agent_id: string; codex_turn_id?: string };

/** Settles as `p` does, or resolves after `ms`. */
const atMost = async (p: Promise<unknown>, ms: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
};

export class CodexSession implements AgentSession {
  readonly hasThreadTools: boolean;
  readonly messages = new MessageQueue();
  private client: CodexConnection;
  private readonly skills: CodexSkills;
  private ready: Promise<void>;
  private closed = false;
  private activatingGoal = false;
  private goalStarted?: () => void;
  private activeTurn?: string;
  /** A custom imported sandbox may be read-only even with automatic approvals. */
  private importedWritable = false;
  private compacting = false;
  private compactTimer?: ReturnType<typeof setTimeout>;
  /**
   * A compaction Threadgarden stopped waiting for may still start: the next turn
   * that starts without a turn/start of ours is it, and runs `quietTurn`:
   * not steerable, and its end is not another turn end in the chat.
   */
  private lateCompaction = false;
  private quietTurn?: string;
  /** The newest turn this runtime started: the idle checkpoint's turn id (`HistoryRevision`). */
  private lastTurn?: string;
  private starting = false;
  private stopping = false;
  private steeringBlockedTurn?: string;
  /** Inline reviews have their own input and may report a nested turn id while running. */
  private review?: { output?: string };
  /**
   * The model, effort and mode last applied to the thread. `turn/steer`
   * carries none of them, so a message sent after one changed waits for a turn
   * of its own instead of joining this one.
   */
  private turnSettings?: string;
  private completedWhileStarting = false;
  private inputs: { message: SDKUserMessage; queued: boolean }[] = [];
  /** Preparation may still be cancelled. No turn request has left this adapter yet. */
  private preparing = false;
  /**
   * Messages sent to a running turn (`turn/steer`), from the request until
   * Codex echoes them or their turn ends. The first of the echo and Codex's
   * acceptance shows each; one accepted but never echoed is settled at its
   * turn's end (`unread`).
   */
  private steers = new Map<
    SDKUserMessage,
    { turnId: string; accepted: boolean; shown: boolean; carried?: boolean }
  >();
  /** `turn/steer` requests awaiting an answer; Stop does not wait for them. */
  private steersInFlight = 0;
  /** How recent turns ended, by id: a steer can be answered after its turn's end. */
  private endedTurns = new Map<string, string>();
  /** The turn Stop interrupted: input still bound for it is not sent again. */
  private stoppedTurn?: string;
  /** Accepted steers their turn ended without reading, while Codex may still take them up. */
  private unreadSteers: SDKUserMessage[] = [];
  private unreadTimer?: ReturnType<typeof setTimeout>;
  /** Steers sent again in a turn of their own: already in the transcript. */
  private resent = new Set<SDKUserMessage>();
  private streamed = new Map<string, string>();
  private tools = new Set<string>();
  /** Open command item IDs and the thread whose turn can settle them. */
  private commands = new Map<string, string>();
  /** Command items settled with an unknown outcome: a late item/completed still gives the real one. */
  private guessed = new Set<string>();
  /**
   * Running items' growing text (tool output, reasoning), by item id, with the
   * thread it belongs to: sent throttled, dropped when the item or its turn ends.
   */
  private partials = new Map<
    string,
    {
      thread: string;
      text: TailText | SummaryText;
      context: ChildContext | undefined;
      sentAt: number;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private children = new Map<
    string,
    {
      parent: string;
      toolId?: string;
      model?: string;
      terminal: boolean;
      activityId?: string;
      runId?: string;
      buffered: RpcMessage[];
      usage: TurnUsage;
    }
  >();
  private childCapacityNotified = false;
  private taskRun = 0;
  private context?: ChildContext;
  private streamContexts = new Map<string, ChildContext | undefined>();
  private approvals = new Map<number | string, AbortController>();
  private approvalThreads = new Map<number | string, string>();
  private readonly usageOfTurn = new TurnUsage();
  private nativeCollaboration?: Rec;
  /**
   * The effort Codex reported for this thread (its config's, else the model's
   * default) while none is chosen. Every turn's collaboration mode names it, as
   * `null` there would mean the model's catalog default instead; a model
   * switch drops it. Never stored: it is not the user's choice.
   */
  private reportedEffort?: string;
  private lastAssistant?: { id: string; content: Rec[] };
  private taskSource?: CodexTasks;

  constructor(
    private readonly options: StartOptions,
    private readonly record: CodexRecord,
    private readonly store: CodexStore,
    connect: ConnectCodex,
    private readonly timing: CodexTiming = CODEX_TIMING,
    /** The chat's processes before this one are gone. */
    private readonly before: Promise<void> = Promise.resolve(),
    switchedModel = false,
  ) {
    if (!record.preservePermissions) codexPermissions(record.permissionMode);
    // Dynamic tools are fixed at thread/start. A resume cannot add tools the chat never had.
    this.hasThreadTools =
      !!options.threadgarden?.threads && (!record.threadId || record.threadTools === true);
    this.client = connect(
      options.env,
      (message) => this.onMessage(message),
      (error) => this.fail(error),
    );
    this.ready = this.initialize(switchedModel);
    this.skills = new CodexSkills(this.client, this.record.cwd, this.ready);
    void this.ready.catch((error: unknown) => this.fail(error));
  }

  private async initialize(switchedModel: boolean): Promise<void> {
    await initializeCodex(this.client);
    const policy = codexPermissions(this.record.permissionMode);
    const processTools = this.options.threadgarden?.processes?.agent;
    const developer = this.options.threadgarden
      ? await codexDeveloperInstructions(this.client, this.record.cwd)
      : undefined;
    // Codex persists dynamic tools at thread/start and restores them on resume, so they are
    // registered even before opt-in: each call checks whether it may run.
    const starting = !this.record.threadId;
    const threads = this.options.threadgarden?.threads;
    const dynamicTools = [
      ...(processTools ? CODEX_PROCESS_TOOLS : []),
      ...(threads ? CODEX_THREAD_TOOLS : []),
    ];
    const threadInstructions =
      starting || this.record.threadToolsVersion === 2
        ? THREAD_INSTRUCTIONS
        : ORIGINAL_THREAD_INSTRUCTIONS;
    const instructions = [
      developer,
      ...(processTools ? [PROCESS_INSTRUCTIONS] : []),
      ...(this.hasThreadTools && threads && threads.refusal() === undefined
        ? [threadInstructions]
        : []),
    ].join('\n\n');
    // Codex refuses a thread its old process still writes ("already has an active writer").
    if (!starting) await atMost(this.before, this.timing.leaveMs);
    const result = await this.client.request(
      this.record.threadId ? 'thread/resume' : 'thread/start',
      {
        ...(this.record.threadId ? { threadId: this.record.threadId } : {}),
        // Make the same question form available outside Plan mode, including on resume.
        config: { 'features.default_mode_request_user_input': true },
        ...(starting && dynamicTools.length ? { dynamicTools } : {}),
        ...(developer === undefined ? {} : { developerInstructions: instructions }),
        ...(this.record.modelProvider ? { modelProvider: this.record.modelProvider } : {}),
        cwd: this.record.cwd,
        ...(codexModel(this.record.model) ? { model: codexModel(this.record.model) } : {}),
        ...(!this.record.preservePermissions
          ? {
              approvalPolicy: policy.approvalPolicy,
              sandbox: policy.sandbox,
              ...(policy.approvalsReviewer ? { approvalsReviewer: policy.approvalsReviewer } : {}),
            }
          : {}),
        ...(this.record.threadId ? { excludeTurns: true } : {}),
      },
    );
    this.record.threadId = str(rec(result.thread).id);
    if (!this.record.threadId) throw new Error('Codex returned no thread id');
    if (starting && threads) {
      this.record.threadTools = true;
      this.record.threadToolsVersion = 2;
    }
    if (/^[0-9a-f-]{36}$/.test(this.record.threadId)) this.record.native = true;
    this.record.nativePath = str(rec(result.thread).path) || this.record.nativePath;
    this.record.historyMode = str(rec(result.thread).historyMode) || this.record.historyMode;
    this.record.runtimeVersion = str(rec(result.thread).cliVersion) || this.record.runtimeVersion;
    this.record.modelProvider = str(result.modelProvider) || this.record.modelProvider;
    // As with a live setModel, a paused switch uses the new model's default
    // unless the owner chose an effort. Resume can still report the old one.
    if (!switchedModel) this.reportedEffort = str(result.reasoningEffort) || undefined;
    if (this.record.preservePermissions) {
      if (result.collaborationMode) this.nativeCollaboration = rec(result.collaborationMode);
      const sandbox = rec(result.sandbox);
      this.importedWritable =
        sandbox.type === 'workspaceWrite' || sandbox.type === 'dangerFullAccess';
      const approval = result.approvalPolicy;
      this.record.effort = str(result.reasoningEffort) || this.record.effort;
      this.record.permissionMode =
        rec(result.collaborationMode).mode === 'plan'
          ? 'plan'
          : ['auto_review', 'guardian_subagent', 'guardian'].includes(str(result.approvalsReviewer))
            ? 'auto'
            : sandbox.type === 'dangerFullAccess' && approval === 'never'
              ? 'bypassPermissions'
              : sandbox.type === 'workspaceWrite' && approval === 'on-request'
                ? 'acceptEdits'
                : sandbox.type === 'readOnly' && approval === 'on-request'
                  ? 'default'
                  : undefined;
    }
    if (!this.record.model || this.record.model === 'codex:default') {
      this.record.model = result.model ? `codex:${str(result.model)}` : 'codex:default';
    }
    // Imported threads retain Codex's own settings. For our threads the first
    // turn applies the full sandbox policy, effort and collaboration mode.
    if (this.record.preservePermissions) this.turnSettings = this.settings();
    this.store.save(this.record);
    if (this.record.effort && !this.record.preservePermissions) {
      const models = await readCodexModels(this.client);
      const selected = models.find((model) => model.value === this.record.model);
      if (!selected?.supportedEffortLevels?.includes(this.record.effort))
        throw new Error(`Codex model does not support effort "${this.record.effort}"`);
    }
    this.emit({
      type: 'system',
      subtype: 'init',
      model: this.record.model,
      permissionMode:
        this.record.permissionMode ?? (this.record.preservePermissions ? 'custom' : 'default'),
      ...(switchedModel && !this.record.effort
        ? { effort: null, effort_is_default: true }
        : { effort: this.record.effort ?? this.reportedEffort }),
      runtime: 'codex',
      runtimeVersion: this.record.runtimeVersion,
      contextUsage: this.record.contextUsage,
    });
    // Ended meanwhile: nobody would close it.
    if (this.closed) return;
    this.taskSource = new CodexTasks(
      this.client,
      () => this.record.threadId!,
      (message) => this.emit(message),
      (id, outcome) => this.finishCommand(id, outcome),
    );
    this.taskSource.start();
  }

  send(message: SDKUserMessage, queued = false): void {
    if (this.closed) throw new Error('Codex session is closed');
    this.inputs.push({ message, queued });
    void this.drain().catch((error: unknown) => this.fail(error));
  }

  private waitsForTurn(message: SDKUserMessage): boolean {
    return (
      !!this.activeTurn &&
      (!!this.review ||
        this.compacting ||
        this.steeringBlockedTurn === this.activeTurn ||
        !!codexCommand(message) ||
        this.turnSettings !== this.settings())
    );
  }

  private async drain(): Promise<void> {
    if (
      this.starting ||
      this.activatingGoal ||
      this.stopping ||
      this.compacting ||
      this.closed ||
      this.unreadTimer ||
      !this.inputs.length
    )
      return;
    const next = this.inputs[0]!;
    if (this.waitsForTurn(next.message)) return;
    this.starting = true;
    this.preparing = true;
    const messages = [next.message];
    const shown = new Set<SDKUserMessage>();
    let steering = false;
    try {
      await this.ready;
      if (this.closed || this.inputs[0] !== next || this.waitsForTurn(next.message)) return;
      try {
        const target =
          codexCommand(next.message) === 'review' ? reviewTarget(next.message) : undefined;
        if (target) await this.applyPendingSettings();
        else if (leadingSkill(next.message)) await this.skills.discover();
        // Stop, withdraw, or a native turn can intervene while preparing. Only
        // claim the same message when we are ready to hand it over to Codex.
        if (this.closed || this.inputs[0] !== next || this.waitsForTurn(next.message)) return;
        this.inputs.shift();
        this.preparing = false;
        if (this.activeTurn) {
          steering = true;
          const expectedTurnId = this.activeTurn;
          for (const message of messages)
            this.steers.set(message, { turnId: expectedTurnId, accepted: false, shown: false });
          this.steersInFlight++;
          for (const message of messages)
            if (message.uuid) this.lifecycle(message.uuid, 'delivering');
          try {
            await this.client.request('turn/steer', {
              threadId: this.record.threadId,
              expectedTurnId,
              input: this.input(messages),
              ...(messages[0]?.uuid ? { clientUserMessageId: messages[0].uuid } : {}),
            });
            // Codex holds the input now: never given back, so never sent twice
            // while its turn may still read it (an echo or the turn's end settles it).
            for (const message of messages) this.steerAccepted(message);
          } catch (error) {
            const unshown = messages.filter((message) => {
              const steer = this.steers.get(message);
              this.steers.delete(message);
              return !steer?.shown;
            });
            // A rejected precondition means none of this input was consumed.
            if (
              error instanceof CodexRpcError &&
              error.code === -32600 &&
              (/^no active turn to steer$/.test(error.message) ||
                /^expected active turn id `[^`]+` but found `[^`]+`$/.test(error.message))
            ) {
              // Completion may arrive after this rejection. Wait for that native
              // event instead of racing another turn/start against the old turn.
              this.steeringBlockedTurn = expectedTurnId;
              if (this.stopping || this.stoppedTurn === expectedTurnId) {
                for (const message of unshown)
                  if (message.uuid) this.lifecycle(message.uuid, 'cancelled');
              } else {
                for (const message of unshown)
                  if (message.uuid) this.lifecycle(message.uuid, 'queued');
                this.inputs.unshift(...unshown.map((message) => ({ message, queued: true })));
              }
              return;
            }
            // A definite refusal is given back. A timeout or a lost answer may have
            // reached the model: shown, with the doubt said, rather than sent again.
            for (const message of unshown) {
              if (error instanceof CodexRpcError) {
                if (message.uuid) this.lifecycle(message.uuid, 'cancelled');
              } else {
                this.show(message);
                this.completeIfIdle(message);
              }
            }
            if (error instanceof CodexRpcError) throw error;
            throw new Error(
              `Codex did not confirm it received the message sent while it worked (${error instanceof Error ? error.message : String(error)}).`,
              { cause: error },
            );
          } finally {
            this.steersInFlight--;
          }
        } else await this.startTurn(messages, shown, target);
      } catch (error) {
        // One turn failing (rejected, timed out, unsupported input) leaves the thread usable;
        // a dead app-server fails the whole session through onExit instead.
        if (this.closed) return;
        if (this.preparing) {
          if (this.inputs[0] !== next) return;
          this.inputs.shift();
        }
        if (!steering) for (const message of messages) if (!shown.has(message)) this.show(message);
        const text = error instanceof Error ? error.message : String(error);
        const id = randomUUID();
        this.turnError(id, text);
        if (steering) return;
        this.emit(
          {
            type: 'result',
            uuid: `${id}-result`,
            subtype: 'error_during_execution',
            is_error: true,
            errors: [text],
          },
          true,
        );
      }
    } finally {
      this.preparing = false;
      this.starting = false;
      if (this.inputs.length && !this.closed && !this.stopping)
        void this.drain().catch((error: unknown) => this.fail(error));
    }
  }

  /**
   * Stops waiting for a compaction that never reported its turn: the chat ends
   * the turn (an error after a timeout, a plain stop for Stop) and goes on.
   */
  private dropCompaction(timedOut?: string): void {
    clearTimeout(this.compactTimer);
    this.compactTimer = undefined;
    if (this.activeTurn !== COMPACTING || this.closed) return;
    this.compacting = false;
    this.activeTurn = undefined;
    this.lateCompaction = true;
    const id = randomUUID();
    if (timedOut) this.turnError(id, timedOut);
    this.emit(
      {
        type: 'result',
        uuid: `${id}-result`,
        subtype: timedOut ? 'error_during_execution' : 'success',
        is_error: timedOut !== undefined,
        ...(timedOut ? { errors: [timedOut] } : { result: '' }),
      },
      true,
    );
    void this.drain().catch((error: unknown) => this.fail(error));
  }

  private settings(): string {
    const r = this.record;
    return JSON.stringify([r.model, r.effort, r.permissionMode, r.preservePermissions === true]);
  }

  /** Shows a steered message once, whichever of its echo and its acceptance comes first. */
  private showSteer(message: SDKUserMessage): void {
    const steer = this.steers.get(message);
    if (!steer || steer.shown) return;
    steer.shown = true;
    this.show(message);
  }

  private steerAccepted(message: SDKUserMessage): void {
    const steer = this.steers.get(message);
    if (!steer) return; // Echoed and settled already.
    steer.accepted = true;
    this.showSteer(message);
    // Codex answered after the turn ended: that end could not settle it.
    const ended = this.endedTurns.get(steer.turnId);
    if (ended !== undefined) this.steerUnread(message, ended);
  }

  /**
   * Codex accepted a steered message but its turn ended without echoing it:
   * the model never read it. A stopped turn says so (the text stays in the
   * transcript); otherwise Codex gets a moment to take it up in a turn of its
   * own, then it is sent again in one, so it is not left unanswered.
   */
  private steerUnread(message: SDKUserMessage, status: string): void {
    const steer = this.steers.get(message);
    this.steers.delete(message);
    if (status === 'interrupted' || steer?.turnId === this.stoppedTurn) {
      this.emit(
        {
          type: 'system',
          subtype: 'informational',
          level: 'warning',
          content:
            'Codex stopped before reading a message sent while it worked; it was not answered.',
        },
        true,
      );
      this.completeIfIdle(message);
      return;
    }
    if (steer?.carried) {
      // Codex already had its chance: a turn of its own did not read it either.
      this.resend([message]);
      return;
    }
    this.unreadSteers.push(message);
    this.unreadTimer ??= setTimeout(() => this.unreadExpired(), this.timing.unreadSteerMs);
  }

  private unreadExpired(): void {
    this.unreadTimer = undefined;
    const unread = this.unreadSteers.splice(0);
    if (this.closed || unread.length === 0) return;
    if (this.activeTurn && this.activeTurn !== COMPACTING) {
      // Codex started a turn by itself: it may carry them. Its echo or its end decides.
      for (const message of unread)
        this.steers.set(message, {
          turnId: this.activeTurn,
          accepted: true,
          shown: true,
          carried: true,
        });
      void this.drain().catch((error: unknown) => this.fail(error));
      return;
    }
    this.resend(unread);
  }

  private resend(messages: SDKUserMessage[]): void {
    for (const message of messages) this.resent.add(message);
    this.running();
    this.inputs.unshift(...messages.map((message) => ({ message, queued: false })));
    void this.drain().catch((error: unknown) => this.fail(error));
  }

  /** The chat works on, though the last turn ended: a message waits for a turn of its own. */
  private running(): void {
    this.emit({ type: 'system', subtype: 'session_state_changed', state: 'running' });
  }

  /**
   * A steered message, shown, reached Codex after its turn ended, and no result
   * of its own follows: it is complete, or the chat would wait for it.
   */
  private completeIfIdle(message: SDKUserMessage): void {
    if (!this.activeTurn && message.uuid) this.lifecycle(message.uuid, 'completed');
  }

  /**
   * Codex's echo of a steered message: the model has it. Matched by the id it
   * was sent under; only an echo without one (an older Codex) falls back to
   * the oldest pending message with the same text.
   */
  private steerEcho(item: Rec): void {
    if (this.steers.size === 0 && this.unreadSteers.length === 0) return;
    const clientId = str(item.clientId);
    const pending = [...this.steers.keys(), ...this.unreadSteers];
    const message = clientId
      ? pending.find((m) => m.uuid === clientId)
      : pending.find((m) => textOf(m.message.content) === textOf(item.content));
    if (!message) return;
    // An unread one Codex took up in a turn of its own: nothing to send again.
    const unread = this.unreadSteers.indexOf(message);
    if (unread >= 0) this.unreadSteers.splice(unread, 1);
    this.showSteer(message);
    if (this.steers.get(message)?.accepted) this.steers.delete(message);
  }

  private show(message: SDKUserMessage): void {
    if (message.uuid) this.lifecycle(message.uuid, 'started');
    this.emit({ ...message, timestamp: new Date().toISOString() }, true);
  }

  private turnError(id: string, text: string): void {
    this.emit(
      {
        type: 'assistant',
        uuid: `${id}-error`,
        message: {
          id: `${id}-error`,
          role: 'assistant',
          model: '<synthetic>',
          content: [{ type: 'text', text: `Codex: ${text || 'Turn failed'}` }],
        },
      },
      true,
    );
  }

  private input(messages: SDKUserMessage[]): Rec[] {
    const input: Rec[] = [];
    for (const message of messages) {
      const content: unknown = message.message.content;
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      if (!Array.isArray(blocks)) throw new Error('Unsupported Codex input');
      for (const block of blocks) {
        const b = rec(block);
        if (b.type === 'text') {
          input.push({ type: 'text', text: str(b.text), text_elements: [] });
          this.record.firstPrompt ??= str(b.text);
        } else if (b.type === 'image') {
          const source = rec(b.source);
          input.push({
            type: 'image',
            url: `data:${str(source.media_type)};base64,${str(source.data)}`,
          });
        } else throw new Error(`Unsupported Codex input: ${str(b.type)}`);
      }
      const skill = this.skills.input(message);
      if (skill) input.push(skill);
    }
    return input;
  }

  private async startTurn(
    messages: SDKUserMessage[],
    shown: Set<SDKUserMessage>,
    target?: ReturnType<typeof reviewTarget>,
  ): Promise<void> {
    const command = codexCommand(messages[0]!);
    if (command === 'compact') {
      if (messages.length !== 1 || !isBareCompact(messages[0]!))
        throw new Error('Send /compact alone, without arguments or attachments.');
      this.completedWhileStarting = false;
      this.usageOfTurn.nextTurn();
      this.lastAssistant = undefined;
      this.show(messages[0]!);
      shown.add(messages[0]!);
      // The native compaction emits turn/started and turn/completed asynchronously.
      // Keep subsequent input queued even before its started notification arrives.
      this.compacting = true;
      this.activeTurn = COMPACTING;
      try {
        await this.client.request('thread/compact/start', { threadId: this.record.threadId });
      } catch (error) {
        this.compacting = false;
        this.activeTurn = undefined;
        throw error;
      }
      // A compaction whose turn never shows would hold every later message, and Stop.
      if (this.activeTurn === COMPACTING)
        this.compactTimer = setTimeout(
          () => this.dropCompaction('Codex accepted /compact but never started it.'),
          this.timing.compactStartMs,
        );
      return;
    }
    if (target) this.record.firstPrompt ??= textOf(messages[0]!.message.content);
    const input = target ? undefined : this.input(messages);
    for (const message of messages) {
      if (!this.resent.delete(message)) this.show(message);
      shown.add(message);
    }
    this.completedWhileStarting = false;
    this.usageOfTurn.nextTurn();
    this.lastAssistant = undefined;
    let result: Rec;
    if (target) {
      this.review = {};
      try {
        result = await this.client.request('review/start', {
          threadId: this.record.threadId,
          delivery: 'inline',
          target,
        });
        if (result.reviewThreadId && result.reviewThreadId !== this.record.threadId)
          throw new Error(
            'Codex started the review in another thread. Open it in Codex to see the result.',
          );
        if (!str(rec(result.turn).id)) throw new Error('Codex returned no review turn id.');
      } catch (error) {
        if (!this.activeTurn) this.review = undefined;
        throw error;
      }
    } else {
      const settings = this.settings();
      // If the request times out, we cannot assume the old policy is still in effect.
      this.turnSettings = undefined;
      result = await this.client.request('turn/start', {
        threadId: this.record.threadId,
        input,
        ...(messages[0]?.uuid ? { clientUserMessageId: messages[0].uuid } : {}),
        ...this.turnOptions(),
      });
      this.turnSettings = settings;
    }
    // A review can already be running under its nested turn/started id. Stop
    // needs that id even though the review response names the root turn.
    if (!this.completedWhileStarting && !this.activeTurn)
      this.activeTurn = str(rec(result.turn).id) || undefined;
    this.lateCompaction = false;
    this.lastTurn = this.activeTurn || str(rec(result.turn).id) || this.lastTurn;
  }

  private turnOptions(): Rec {
    const policy = codexPermissions(this.record.permissionMode);
    const model = codexModel(this.record.model);
    const collaborationMode = this.record.preservePermissions
      ? this.nativeCollaboration && {
          ...this.nativeCollaboration,
          settings: {
            ...rec(this.nativeCollaboration.settings),
            ...(model ? { model } : {}),
            ...(this.record.effort ? { reasoning_effort: this.record.effort } : {}),
          },
        }
      : model && {
          mode: this.record.permissionMode === 'plan' ? 'plan' : 'default',
          settings: {
            model,
            reasoning_effort: this.record.effort ?? this.reportedEffort ?? null,
            developer_instructions: null,
          },
        };
    return {
      ...(model ? { model } : {}),
      ...(this.record.effort ? { effort: this.record.effort } : {}),
      ...(!this.record.preservePermissions
        ? {
            approvalPolicy: policy.approvalPolicy,
            sandboxPolicy: policy.sandboxPolicy,
            approvalsReviewer: policy.approvalsReviewer ?? 'user',
          }
        : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
    };
  }

  /** Native reviews and goals take no policy overrides. Apply changes first,
   * or fail the command instead of running with stale sandbox permissions. */
  private async applyPendingSettings(): Promise<void> {
    const settings = this.settings();
    if (this.turnSettings === settings) return;
    this.turnSettings = undefined;
    try {
      await this.client.request('thread/settings/update', {
        threadId: this.record.threadId,
        ...this.turnOptions(),
      });
    } catch (error) {
      if (error instanceof CodexRpcError && error.code === -32601)
        throw new Error(
          'Codex cannot apply these settings to the command. Update Codex or send a regular message first.',
          { cause: error },
        );
      throw error;
    }
    this.turnSettings = settings;
  }

  /**
   * As Claude Code's Esc: messages still waiting for a turn are cancelled with the turn.
   * Codex lets the turn's commands run on. In a thread that would go on changing files
   * after its coordinator and the owner were told that it stopped, so there they end too.
   */
  async interrupt(): Promise<void> {
    // Before the turn's end settles them.
    const { threadId } = this.record;
    const running = this.options.threadgarden?.isThread
      ? [...this.commands].flatMap(([id, owner]) => (owner === threadId ? [id] : []))
      : [];
    await this.interruptTurn();
    if (!threadId || running.length === 0 || this.closed || !this.taskSource) return;
    await this.taskSource.refresh(true);
    const refused = new Map<string, unknown>();
    for (const id of running) {
      if (!this.taskSource.backgrounded(id)) continue;
      await this.taskSource
        .stop(`codex-shell-${id}`)
        .catch((error: unknown) => refused.set(id, error));
    }
    await endCodexLeftovers({ threadId, itemIds: running });
    if (refused.size === 0) return;
    // It may have ended by itself just before.
    await this.taskSource.refresh(true);
    if (this.closed) return;
    for (const [id, error] of refused) if (this.taskSource.backgrounded(id)) throw error;
  }

  private async interruptTurn(): Promise<void> {
    this.stopping = true;
    try {
      const pending = this.inputs.splice(0);
      for (const { message } of pending) {
        this.resent.delete(message);
        if (message.uuid) this.lifecycle(message.uuid, 'cancelled');
      }
      // A direct send already put the chat into working state. If cancelled
      // before dispatch, Codex will never send the result that ends that state.
      if (!this.activeTurn && pending.some(({ queued }) => !queued))
        this.emit({ type: 'result', subtype: 'success', is_error: false, result: '' });
      await this.ready;
      // A click while turn/start is pending still interrupts the turn it creates. An
      // in-flight turn/steer is not waited for: its answer is settled against this stop.
      while (
        (this.activatingGoal || (this.starting && !this.preparing && !this.steersInFlight)) &&
        !this.closed
      )
        await new Promise((resolve) => setTimeout(resolve, 10));
      clearTimeout(this.unreadTimer);
      this.unreadTimer = undefined;
      for (const message of this.unreadSteers.splice(0)) this.steerUnread(message, 'interrupted');
      // A compaction is interrupted by its turn id; without one soon, Stop still ends.
      const until = Date.now() + this.timing.stopCompactMs;
      while (this.activeTurn === COMPACTING && !this.closed && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 10));
      if (this.activeTurn === COMPACTING) this.dropCompaction();
      if (this.activeTurn) this.stoppedTurn = this.activeTurn;
      if (this.activeTurn)
        await this.client.request('turn/interrupt', {
          threadId: this.record.threadId,
          turnId: this.activeTurn,
        });
    } finally {
      this.stopping = false;
      if (this.inputs.length) void this.drain().catch((error: unknown) => this.fail(error));
    }
  }

  async cancelQueued(uuid: string): Promise<boolean> {
    const i = this.inputs.findIndex(({ message }) => message.uuid === uuid);
    if (i < 0) return false;
    this.inputs.splice(i, 1);
    this.lifecycle(uuid, 'cancelled');
    return true;
  }

  async setModel(model?: string): Promise<void> {
    if (!model?.startsWith('codex:'))
      throw new Error('Start a new chat to switch between Claude and Codex.');
    await this.ready;
    const selected = (await this.supportedModels()).find((m) => m.value === model);
    if (
      this.record.effort &&
      !selected?.supportedEffortLevels?.includes(this.record.effort as Effort)
    ) {
      throw new Error(
        'Choose a reasoning effort supported by the new Codex model before switching models.',
      );
    }
    const changed = this.record.model !== model;
    this.record.model = model;
    this.store.save(this.record);
    // A reported effort belongs to the old model; an explicit effort carries across models.
    // Turns then send `null`, which Codex runs at the new model's catalog default.
    if (changed) this.reportedEffort = undefined;
    if (changed && this.record.effort === undefined) {
      const fallback = selected?.defaultEffort;
      this.emit(
        fallback
          ? { type: 'system', subtype: 'status', effort: fallback }
          : { type: 'system', subtype: 'status', effort: null, effort_is_default: true },
      );
    }
  }

  async setEffort(effort: Effort): Promise<void> {
    await this.ready;
    const models = await this.supportedModels();
    const model = models.find((m) => m.value === this.record.model);
    if (!model?.supportedEffortLevels?.includes(effort))
      throw new Error(`Codex model does not support effort "${effort}"`);
    this.record.effort = effort;
    this.store.save(this.record);
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    codexPermissions(mode);
    await this.ready;
    if (this.activeTurn || this.starting || this.activatingGoal)
      throw new Error('Wait for the current turn to finish before changing Codex permissions.');
    this.record.permissionMode = mode;
    this.record.preservePermissions = false;
    this.store.save(this.record);
  }

  async stopTask(taskId: string): Promise<void> {
    await this.ready;
    if (!this.taskSource) throw new Error('Codex task controls are not ready');
    await this.taskSource.stop(taskId);
  }
  async supportedCommands(): Promise<SlashCommand[]> {
    return [...CODEX_COMMANDS, ...(await this.skills.commands())];
  }

  async codexCatalog(kind: CodexCatalogKind): Promise<CodexCatalogResult> {
    await this.ready;
    if (this.closed) throw new Error('Codex session is closed');
    return readCodexCatalog(this.client, this.record.threadId!, this.record.cwd, kind);
  }

  async codexGoal(action: CodexGoalAction): Promise<CodexGoalResult> {
    await this.ready;
    if (this.closed) throw new Error('Codex session is closed');
    const request = () => requestCodexGoal(this.client, this.record.threadId!, action);
    if (action.action !== 'set' && action.action !== 'resume') return request();
    // Both actions can start native turns under the thread's current settings.
    // Keep an ordinary send or permission change from racing the setup.
    if (this.activeTurn || this.starting || this.stopping || this.activatingGoal)
      throw new Error('Wait for Codex to finish before starting a goal.');
    this.activatingGoal = true;
    try {
      await this.applyPendingSettings();
      if (this.closed || this.activeTurn || this.stopping)
        throw new Error('The Codex chat changed. Try again.');
      this.lateCompaction = false;
      const previousTurn = this.lastTurn;
      const result = await request();
      // The reply commonly precedes turn/started. Give Stop and queued input
      // a turn id to target, but never hold the chat if Codex starts no work.
      if (result.goal?.status === 'active' && this.lastTurn === previousTurn && !this.closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          this.goalStarted = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.goalStarted = undefined;
      }
      return result;
    } finally {
      this.activatingGoal = false;
      void this.drain().catch((error: unknown) => this.fail(error));
    }
  }

  async supportedModels(): Promise<ModelInfo[]> {
    await this.ready;
    return readCodexModels(this.client);
  }
  async accountInfo(): Promise<AccountInfo> {
    await this.ready;
    const result = await this.client.request('account/read', {});
    const account = rec(result.account);
    return account.type === 'chatgpt'
      ? {
          subscriptionType: str(account.planType) || 'ChatGPT',
          ...(str(account.email) ? { email: str(account.email) } : {}),
        }
      : { ...(account.type === 'apiKey' ? { apiKeySource: 'Codex CLI' } : {}) };
  }

  readonly usage = async (): Promise<unknown> => {
    await this.ready;
    const account = await this.client.request('account/read', {});
    const limits =
      rec(account.account).type === 'chatgpt'
        ? await this.client.request('account/rateLimits/read', {})
        : {};
    return codexUsage(limits, account);
  };

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.goalStarted?.();
    clearTimeout(this.compactTimer);
    clearTimeout(this.unreadTimer);
    this.taskSource?.close();
    for (const controller of this.approvals.values()) controller.abort();
    this.approvals.clear();
    this.approvalThreads.clear();
    for (const id of [...this.partials.keys()]) this.dropPartial(id);
    void this.leave();
    this.messages.end();
  }

  /** Closes the process; a thread's leaves no command behind in a folder that may be removed. */
  private async leave(): Promise<void> {
    const { threadId } = this.record;
    if (this.options.threadgarden?.isThread && threadId) {
      const cleaned = this.client.request('thread/backgroundTerminals/clean', { threadId });
      // The process may be gone, or an older Codex not know this.
      await atMost(cleaned, this.timing.cleanMs).catch(() => {});
      await endCodexLeftovers({ threadId });
    }
    this.client.close();
  }

  async exited(): Promise<void> {
    await this.client.exited;
  }

  historyInfo(): HistoryRevision | undefined {
    return this.store.revision(this.record.id, this.lastTurn);
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.messages.end(error instanceof Error ? error : new Error(String(error)));
    this.close();
  }

  /**
   * Claude Code's frame for a message sent while it works, which LiveSession
   * follows to show the message as queued: a turn took it up, or it was dropped.
   * `delivering` and `queued` are this adapter's own: a `turn/steer` is under
   * way (no taking it back), or the turn refused it and it waits again.
   */
  private lifecycle(
    uuid: string,
    state: 'delivering' | 'queued' | 'started' | 'completed' | 'cancelled',
  ): void {
    this.emit({ type: 'command_lifecycle', command_uuid: uuid, state });
  }

  /** These compatibility envelopes are private to the adapter/normalizer boundary. */
  private emit(message: Rec, persist = false): void {
    const envelope = {
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      session_id: this.record.id,
      parent_tool_use_id: null,
      parent_agent_id: null,
      ...message,
      ...(this.activeTurn ? { codex_turn_id: this.activeTurn } : {}),
      ...this.context,
    } as unknown as SDKMessage;
    if (persist) this.store.append(this.record, envelope);
    this.messages.push(envelope);
  }

  private assistant(id: string, content: Rec[], persist = true, usage?: Rec): void {
    this.emit(
      {
        type: 'assistant',
        uuid: id,
        message: {
          id,
          role: 'assistant',
          model: this.context
            ? this.children.get(this.context.parent_agent_id)?.model
            : codexModel(this.record.model),
          content,
          ...(usage ? { usage } : {}),
        },
      },
      persist,
    );
  }

  /**
   * Records what an agent's turn used, in an entry without content: a thread's
   * usage leaves its agents' out, and Codex's history has none at all. The
   * statistics count it by the agent's turn (`codex_turn_id` of the context).
   */
  private childUsage(
    threadId: string,
    child: { model?: string | undefined; usage: TurnUsage },
  ): void {
    const usage = child.usage.tokens;
    child.usage.nextTurn();
    if (!usage) return;
    const uuid = `${threadId}:${this.context?.codex_turn_id ?? randomUUID()}-usage`;
    this.emit(
      {
        type: 'assistant',
        uuid,
        message: {
          id: uuid,
          role: 'assistant',
          model: child.model ?? codexModel(this.record.model),
          content: [],
          usage,
        },
      },
      true,
    );
  }

  private onMessage(message: RpcMessage): void {
    if (this.closed) return;
    const previousContext = this.context;
    try {
      let p = message.params ?? {};
      // Requests come before the thread filter: this app-server only runs this chat's thread
      // and its sub-agents, and a sub-agent's unanswered approval would hang the parent's turn.
      if (message.id !== undefined && message.method) {
        void this.approve(message).catch((error: unknown) => this.fail(error));
        return;
      }
      if (message.method === 'skills/changed') {
        this.skills.invalidate();
        return;
      }
      if (message.method === 'serverRequest/resolved') {
        const id = p.requestId as number | string;
        this.approvals.get(id)?.abort();
        this.approvals.delete(id);
        this.approvalThreads.delete(id);
        return;
      }
      if (message.method === 'turn/completed')
        this.finishApprovals(str(p.threadId) || this.record.threadId!);
      if (message.method === 'thread/started') {
        const thread = rec(p.thread);
        const parent =
          str(thread.parentThreadId) ||
          str(rec(rec(rec(thread.source).subAgent).thread_spawn).parent_thread_id);
        if (parent === this.record.threadId || this.children.has(parent))
          this.child(str(thread.id), parent, str(thread.model));
        return;
      }
      if (p.threadId && this.record.threadId && p.threadId !== this.record.threadId) {
        const child = this.children.get(str(p.threadId));
        if (!child) return;
        if (!child.toolId) {
          // A child may speak before spawn completion supplies receiver IDs.
          // Final native items retain complete content if old partials are evicted.
          if (child.buffered.length === 256) child.buffered.shift();
          child.buffered.push(message);
          return;
        }
        this.context = {
          parent_tool_use_id: child.toolId,
          parent_agent_id: str(p.threadId),
          codex_turn_id: str(p.turnId) || str(rec(p.turn).id) || undefined,
        };
        const threadId = str(p.threadId);
        p = {
          ...p,
          ...(p.itemId ? { itemId: this.itemId(threadId, str(p.itemId)) } : {}),
          ...(p.item
            ? { item: { ...rec(p.item), id: this.itemId(threadId, str(rec(p.item).id)) } }
            : {}),
        };
        if (message.method === 'turn/started') {
          if (child.terminal)
            this.agentStarted(str(p.threadId), child, 'Codex agent', str(rec(p.turn).id));
          child.terminal = false;
          return;
        }
        if (message.method === 'thread/tokenUsage/updated') {
          child.usage.add(rec(p.tokenUsage));
          return;
        }
        if (message.method === 'turn/completed') {
          this.childUsage(threadId, child);
          this.finishStreams(str(p.threadId));
          const status = str(rec(p.turn).status);
          this.endPartials(threadId, status);
          // The parent also reports this run ending via subAgentActivity.
          if (child.terminal) return;
          child.terminal = true;
          this.emit({
            type: 'system',
            subtype: 'task_notification',
            task_id: `codex-agent-${str(p.threadId)}`,
            status:
              status === 'interrupted'
                ? 'stopped'
                : status === 'completed' || status === 'failed'
                  ? status
                  : 'unknown',
            summary: 'Codex agent turn ended',
            output_file: '',
          });
          return;
        }
        if (!message.method?.startsWith('item/')) return;
      } else this.context = undefined;
      switch (message.method) {
        case 'turn/started':
          clearTimeout(this.compactTimer);
          this.goalStarted?.();
          // Codex can start and continue a goal without a turn/start from us.
          // Its own notification is the signal to show work and reset turn usage.
          if (!this.activeTurn && (!this.starting || this.preparing) && !this.lateCompaction) {
            this.usageOfTurn.nextTurn();
            this.lastAssistant = undefined;
            this.running();
          }
          this.activeTurn = str(rec(p.turn).id);
          if (this.lateCompaction && (!this.starting || this.preparing)) {
            this.lateCompaction = false;
            this.quietTurn = this.activeTurn;
            this.compacting = true;
          }
          // A compaction's turn counts too. Should Codex leave it out of
          // thread/turns/list, the idle checkpoint no longer matches the newest
          // turn and resuming asks first: the safe side.
          this.lastTurn = this.activeTurn || this.lastTurn;
          break;
        case 'thread/tokenUsage/updated': {
          const usage = rec(p.tokenUsage);
          const last = rec(usage.last);
          this.usageOfTurn.add(usage);
          const used = typeof last.totalTokens === 'number' ? last.totalTokens : undefined;
          const max =
            typeof usage.modelContextWindow === 'number' ? usage.modelContextWindow : undefined;
          if (used !== undefined && max !== undefined && max > 0) {
            this.record.contextUsage = { used, max };
            this.store.save(this.record);
            this.emit({ type: 'system', subtype: 'status', contextUsage: { used, max } });
          }
          break;
        }
        case 'item/reasoning/summaryTextDelta': {
          const text = this.partial(str(p.itemId), str(p.threadId), () => new SummaryText());
          if (text instanceof SummaryText)
            text.append(typeof p.summaryIndex === 'number' ? p.summaryIndex : 0, str(p.delta));
          this.schedulePartial(str(p.itemId));
          break;
        }
        case 'item/commandExecution/outputDelta':
        case 'item/fileChange/outputDelta':
        case 'item/mcpToolCall/progress': {
          const text = this.partial(
            str(p.itemId),
            str(p.threadId),
            () => new TailText(OUTPUT_TAIL),
          );
          if (text instanceof TailText)
            text.append(
              message.method === 'item/mcpToolCall/progress' ? `${str(p.message)}\n` : str(p.delta),
            );
          this.schedulePartial(str(p.itemId));
          break;
        }
        case 'item/agentMessage/delta': {
          const id = str(p.itemId);
          if (!this.streamed.has(id)) {
            this.emit({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
            this.emit({
              type: 'stream_event',
              uuid: id,
              event: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            });
          }
          this.streamContexts.set(id, this.context);
          this.streamed.set(id, (this.streamed.get(id) ?? '') + str(p.delta));
          this.emit({
            type: 'stream_event',
            event: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: str(p.delta) },
            },
          });
          break;
        }
        case 'item/started':
          this.item(rec(p.item), false);
          break;
        case 'item/completed':
          this.item(rec(p.item), true);
          break;
        case 'turn/plan/updated': {
          // Codex's update_plan reaches the app server as this notification, in
          // no item of the turn, and its own history keeps no plan: it is kept
          // as a call of that tool (journaled), which the normaliser shows as
          // the chat's to-do list.
          if (!Array.isArray(p.plan)) break;
          const id = `codex-plan-${randomUUID()}`;
          const explanation = str(p.explanation);
          this.assistant(id, [
            {
              type: 'tool_use',
              id,
              name: 'update_plan',
              input: { plan: p.plan, ...(explanation ? { explanation } : {}) },
            },
          ]);
          break;
        }
        case 'turn/completed': {
          clearTimeout(this.compactTimer);
          const late =
            str(rec(p.turn).id) === this.quietTurn ||
            (this.lateCompaction && !this.activeTurn && (!this.starting || this.preparing));
          if (late) {
            // The chat already ended this compaction's turn when it stopped waiting.
            this.quietTurn = undefined;
            this.lateCompaction = false;
            this.compacting = false;
            this.activeTurn = undefined;
            this.finishStreams();
            this.endPartials(this.record.threadId!, str(rec(p.turn).status));
            void this.drain().catch((error: unknown) => this.fail(error));
            break;
          }
          this.compacting = false;
          this.review = undefined;
          this.completedWhileStarting = this.starting;
          this.finishStreams();
          const turn = rec(p.turn);
          const poll = this.taskSource?.refresh(true);
          this.endPartials(this.record.threadId!, str(turn.status), poll);
          this.endedTurns.set(str(turn.id), str(turn.status));
          for (const old of this.endedTurns.keys()) {
            if (this.endedTurns.size <= 8) break;
            this.endedTurns.delete(old);
          }
          for (const [message, steer] of [...this.steers])
            if (steer.turnId === str(turn.id) && steer.accepted)
              this.steerUnread(message, str(turn.status));
          const failed = turn.status === 'failed';
          const usage = this.usageOfTurn.tokens;
          if (this.lastAssistant && usage)
            this.assistant(this.lastAssistant.id, this.lastAssistant.content, true, usage);
          // Codex can start the next turn itself to read a steer, bypassing startTurn.
          this.usageOfTurn.nextTurn();
          this.lastAssistant = undefined;
          const error = rec(turn.error);
          if (
            failed &&
            (/usage.?limit|rate.?limit|quota/i.test(str(error.codexErrorInfo)) ||
              /usage limit|rate limit|quota exceeded/i.test(str(error.message)))
          )
            this.emit({
              type: 'rate_limit_event',
              rate_limit_info: { status: 'rejected', rateLimitType: 'current' },
            });
          if (failed) this.turnError(str(turn.id), str(error.message));
          this.emit(
            {
              type: 'result',
              uuid: `${str(turn.id)}-result`,
              ...(typeof turn.durationMs === 'number' ? { duration_ms: turn.durationMs } : {}),
              ...(usage ? { usage } : {}),
              subtype: failed ? 'error_during_execution' : 'success',
              is_error: failed,
              ...(failed ? { errors: [str(rec(turn.error).message)] } : { result: '' }),
            },
            true,
          );
          this.activeTurn = undefined;
          if (this.unreadSteers.length) this.running();
          void this.drain().catch((error: unknown) => this.fail(error));
          break;
        }
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.context = previousContext;
    }
  }

  private item(item: Rec, completed: boolean): void {
    if (item.type === 'userMessage' && !this.context) {
      // Main input is shown under the client's own UUID, never from the echo.
      this.steerEcho(item);
      return;
    }
    if (item.type === 'subAgentActivity' && item.kind === 'interacted') {
      const child = this.child(
        str(item.agentThreadId),
        this.context?.parent_agent_id || this.record.threadId!,
        str(item.model),
      );
      if (!child) return;
      child.terminal = false;
      if (child.toolId) {
        this.agentStarted(str(item.agentThreadId), child, str(item.agentPath), str(item.id));
        for (const event of child.buffered.splice(0)) this.onMessage(event);
        return;
      }
      // Resume excludes old turns. The first owned interaction is sufficient
      // evidence to show and route this child without loading unrelated history.
      item = { ...item, kind: 'started' };
    }
    const id = str(item.id);
    if (!id) return;
    if (!this.context && item.type === 'enteredReviewMode') this.review ??= {};
    if ((item.type === 'agentMessage' || item.type === 'exitedReviewMode') && completed) {
      this.streamed.delete(id);
      this.streamContexts.delete(id);
      if (!this.context) {
        const text = str(item.type === 'exitedReviewMode' ? item.review : item.text);
        // The review item is authoritative. Some versions repeat it in an agentMessage.
        if (item.type === 'exitedReviewMode') {
          if (this.activeTurn && this.stoppedTurn === this.activeTurn) return;
          this.review = { output: text };
        } else if (text && this.review?.output === text) return;
        if (text) this.lastAssistant = { id, content: [{ type: 'text', text }] };
      }
    }
    if (completed) {
      const partial = this.partials.get(id);
      if (
        partial?.text instanceof TailText &&
        !str(item.aggregatedOutput) &&
        item.type === 'commandExecution'
      )
        item = { ...item, aggregatedOutput: partial.text.text() };
      this.dropPartial(id);
    }
    if (item.type === 'subAgentActivity' && item.kind !== 'started') {
      const child = this.children.get(str(item.agentThreadId));
      if (completed && child?.toolId && item.kind !== 'interacted') {
        this.emit(
          {
            type: 'user',
            uuid: `${child.toolId}-result`,
            // The Timeline reads the agent's conversation by its thread (`subagentMessages`).
            tool_use_result: { agentId: str(item.agentThreadId) },
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: child.toolId,
                  content: `Codex agent ${str(item.kind)}`,
                  is_error: item.kind === 'failed',
                },
              ],
            },
          },
          true,
        );
        if (child.terminal) return;
        child.terminal = true;
        // The parent can be the only thread to report the child's end.
        const previous = this.context;
        const threadId = str(item.agentThreadId);
        this.context = { parent_tool_use_id: child.toolId, parent_agent_id: threadId };
        try {
          this.endPartials(threadId, str(item.kind));
        } finally {
          this.context = previous;
        }
        this.emit({
          type: 'system',
          subtype: 'task_notification',
          task_id: `codex-agent-${str(item.agentThreadId)}`,
          status:
            item.kind === 'interrupted'
              ? 'stopped'
              : item.kind === 'failed'
                ? 'failed'
                : 'completed',
          summary: `Codex agent ${str(item.kind)}`,
          output_file: '',
        });
      }
      return;
    }
    const messages = itemMessages(
      this.record.id,
      item,
      this.context
        ? this.children.get(this.context.parent_agent_id)?.model
        : codexModel(this.record.model),
      completed,
      Date.now(),
    );
    const isTool = messages.some(
      (message) =>
        message.type === 'assistant' &&
        Array.isArray(rec(message.message).content) &&
        (rec(message.message).content as unknown[]).some((block) => rec(block).type === 'tool_use'),
    );
    for (const message of messages) {
      if (isTool && message.type === 'assistant' && this.tools.has(id)) continue;
      this.emit(
        {
          ...(message as unknown as Rec),
          ...(item.type === 'subAgentActivity' ? { codex_activity_only: true } : {}),
        },
        true,
      );
    }
    if (isTool) {
      if (completed) this.tools.delete(id);
      else this.tools.add(id);
    }
    if (item.type === 'commandExecution') {
      if (!completed) {
        const parent = this.context?.parent_agent_id;
        this.commands.set(id, parent ?? this.record.threadId!);
        this.emit({
          type: 'system',
          subtype: 'task_started',
          task_type: 'local_bash',
          task_id: `codex-shell-${id}`,
          tool_use_id: id,
          description: str(item.command) || 'Codex command',
          is_backgrounded: this.taskSource?.backgrounded(id) ?? false,
          ...(parent ? { parent_task_id: `codex-agent-${parent}` } : {}),
        });
      } else if (this.commands.delete(id) || this.guessed.delete(id)) {
        this.commandEnded(
          id,
          item.status === 'declined' || item.error != null ? 'failed' : str(item.status),
        );
      }
    }
    if (item.type === 'subAgentActivity' && item.kind === 'started') {
      const child = this.child(
        str(item.agentThreadId),
        this.context?.parent_agent_id || this.record.threadId!,
        str(item.model),
      );
      if (child) {
        child.toolId ??= id;
        this.agentStarted(str(item.agentThreadId), child, str(item.agentPath));
        for (const event of child.buffered.splice(0)) this.onMessage(event);
      }
    }
    if (item.type === 'collabAgentToolCall') {
      if (item.tool === 'spawnAgent') {
        const parent =
          str(item.senderThreadId) || this.context?.parent_agent_id || this.record.threadId!;
        for (const childId of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) {
          const child = this.child(str(childId), parent, str(item.model));
          if (!child) continue;
          child.toolId ??= id;
          this.agentStarted(str(childId), child, str(item.prompt));
          for (const event of child.buffered.splice(0)) this.onMessage(event);
        }
      }
      if (completed) void this.taskSource?.refresh();
    }
  }

  /**
   * An item's id in this chat. A child agent's items share the chat's transcript
   * and journal, where an id Codex reused in another thread would replace one
   * of the chat's own (history merges the journal by id), so they carry their thread.
   */
  private itemId(threadId: string, id: string): string {
    return !id || !threadId || threadId === this.record.threadId ? id : `${threadId}:${id}`;
  }

  private child(id: string, parent: string, model?: string) {
    if (!id || id === this.record.threadId) return undefined;
    const existing = this.children.get(id);
    if (existing) {
      if (model) existing.model = model;
      return existing;
    }
    if (this.children.size >= 128) {
      const terminal = [...this.children].find(([, child]) => child.terminal);
      if (terminal) this.children.delete(terminal[0]);
      else {
        if (!this.childCapacityNotified) {
          this.childCapacityNotified = true;
          this.emit(
            {
              type: 'system',
              subtype: 'informational',
              level: 'warning',
              content:
                'Live output is limited to 128 active Codex agents. Additional agent output is omitted until a slot is available.',
            },
            true,
          );
        }
        return undefined;
      }
    }
    const child = {
      parent,
      terminal: false,
      model: model || undefined,
      buffered: [] as RpcMessage[],
      toolId: undefined as string | undefined,
      usage: new TurnUsage(),
    };
    this.children.set(id, child);
    return child;
  }

  private agentStarted(
    id: string,
    child: { parent: string; toolId?: string; model?: string; activityId?: string; runId?: string },
    description: string,
    activityId = child.toolId,
  ): void {
    // Task tracking orders run IDs; native call IDs are random rather than ordered.
    if (child.activityId !== activityId || !child.runId) {
      child.activityId = activityId;
      child.runId = String(++this.taskRun).padStart(16, '0');
    }
    this.emit({
      type: 'system',
      subtype: 'task_started',
      run_id: child.runId,
      is_backgrounded: true,
      task_id: `codex-agent-${id}`,
      task_type: 'local_agent',
      tool_use_id: child.toolId,
      description: description || 'Codex agent',
      ...(child.parent !== this.record.threadId
        ? { parent_task_id: `codex-agent-${child.parent}` }
        : {}),
    });
  }

  private finishStreams(childId?: string): void {
    for (const [id, text] of this.streamed) {
      if (this.streamContexts.get(id)?.parent_agent_id !== childId) continue;
      const content = [{ type: 'text', text }];
      if (!childId) this.lastAssistant = { id, content };
      this.assistant(id, content);
      this.streamed.delete(id);
      this.streamContexts.delete(id);
    }
  }

  private partial(
    id: string,
    threadId: string,
    create: () => TailText | SummaryText,
  ): TailText | SummaryText {
    let partial = this.partials.get(id);
    if (!partial) {
      partial = {
        thread: threadId || this.record.threadId!,
        text: create(),
        context: this.context,
        sentAt: 0,
      };
      this.partials.set(id, partial);
    }
    return partial.text;
  }

  /**
   * Each send carries the item's whole text (the normalizer replaces it), so a
   * fast stream is sent at most every PARTIAL_MS: the first delta at once, the
   * rest together once that much time has passed.
   */
  private schedulePartial(id: string): void {
    const partial = this.partials.get(id);
    if (!partial || partial.timer) return;
    const wait = partial.sentAt + PARTIAL_MS - Date.now();
    if (wait <= 0) this.sendPartial(id);
    else partial.timer = setTimeout(() => this.sendPartial(id), wait);
  }

  private sendPartial(id: string): void {
    const partial = this.partials.get(id);
    if (!partial || this.closed) return;
    clearTimeout(partial.timer);
    partial.timer = undefined;
    partial.sentAt = Date.now();
    const previous = this.context;
    // A timer fires outside onMessage: the item's own thread decides where it nests.
    this.context = partial.context;
    try {
      if (partial.text instanceof SummaryText)
        this.assistant(id, [{ type: 'thinking', thinking: partial.text.text() }], false);
      else
        this.emit({
          type: 'user',
          uuid: `${id}-result`,
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: id,
                content: partial.text.text(),
                is_partial: true,
              },
            ],
          },
        });
    } finally {
      this.context = previous;
    }
  }

  private dropPartial(id: string): void {
    clearTimeout(this.partials.get(id)?.timer);
    this.partials.delete(id);
  }

  private commandEnded(id: string, status: string): void {
    this.emit({
      type: 'system',
      subtype: 'task_notification',
      task_id: `codex-shell-${id}`,
      status,
      skip_transcript: true,
    });
  }

  /** A missing item/completed must not leave the last partial spinning forever. */
  private finishCommand(
    id: string,
    outcome: 'background' | 'stopped' | 'unknown' = 'unknown',
  ): void {
    if (!this.commands.delete(id)) return;
    if (outcome === 'unknown') this.guessed.add(id);
    const text = this.partials.get(id)?.text.text();
    this.dropPartial(id);
    this.tools.delete(id);
    this.emit(
      {
        type: 'user',
        uuid: `${id}-result`,
        codex_fallback: true,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: id,
              content:
                text ||
                (outcome === 'background'
                  ? 'Running in the background.'
                  : outcome === 'stopped'
                    ? 'Stopped'
                    : 'Codex did not report a command result.'),
              is_error: outcome !== 'background',
            },
          ],
        },
      },
      true,
    );
    if (outcome !== 'background') this.commandEnded(id, outcome);
  }

  /**
   * A turn ended (finished, interrupted, failed): its items that never
   * completed show their last text and are forgotten.
   */
  private endPartials(threadId: string, status: string, poll?: Promise<void>): void {
    for (const [id, thread] of this.commands) {
      if (thread !== threadId) continue;
      const finish = () => {
        if (this.closed) return;
        this.finishCommand(
          id,
          this.taskSource?.backgrounded(id)
            ? 'background'
            : status === 'interrupted'
              ? 'stopped'
              : 'unknown',
        );
      };
      if (poll && status === 'completed') {
        // A short turn can yield before the first poll. Share the turn-end
        // refresh, without blocking the next turn or losing the last output.
        void poll.then(finish).catch((error: unknown) => this.fail(error));
      } else finish();
    }
    for (const [id, partial] of [...this.partials]) {
      if (partial.thread !== threadId) continue;
      if (partial.timer) this.sendPartial(id);
      if (!this.commands.has(id)) this.dropPartial(id);
    }
  }

  private finishApprovals(threadId: string): void {
    for (const [id, owner] of this.approvalThreads) {
      if (owner !== threadId) continue;
      this.approvals.get(id)?.abort();
      this.approvals.delete(id);
      this.approvalThreads.delete(id);
    }
  }

  private async approve(message: RpcMessage): Promise<void> {
    const id = message.id!;
    const p = message.params ?? {};
    const command = message.method === 'item/commandExecution/requestApproval';
    const file = message.method === 'item/fileChange/requestApproval';
    const question = message.method === 'item/tool/requestUserInput';
    const permissions = message.method === 'item/permissions/requestApproval';
    const dynamic = message.method === 'item/tool/call';
    if (!command && !file && !question && !permissions && !dynamic) {
      // Unknown requests must never hang a turn or implicitly grant access.
      this.client.reject(id, `Threadgarden does not support ${message.method}`);
      return;
    }
    const controller = new AbortController();
    this.approvals.set(id, controller);
    this.approvalThreads.set(id, str(p.threadId) || this.record.threadId!);
    const questions = Array.isArray(p.questions) ? p.questions.map(rec) : [];
    const input = question
      ? { questions: questions.map((q) => ({ ...q, multiSelect: false })) }
      : p;
    try {
      if (dynamic) {
        const name = str(p.tool);
        const ctx = this.options.threadgarden;
        // Only a call of this chat's own running turn gets the chat's tools.
        const own =
          p.namespace == null &&
          !this.stopping &&
          this.activeTurn &&
          p.turnId === this.activeTurn &&
          p.threadId === this.record.threadId &&
          str(p.callId)
            ? ctx
            : undefined;
        const threadTool = codexThreadTool(name);
        const processTool = codexProcessTool(name);
        const read = processTool === 'list_processes' || processTool === 'process_output';
        const writable = !this.record.preservePermissions || this.importedWritable;
        const no = (text: string) => ({ isError: true, content: [{ text }] });
        // Thread tools run in read-only chats too: they change no file in this chat's folder.
        const result =
          own && threadTool && this.hasThreadTools
            ? await callThreadTool(
                own,
                threadTool,
                p.arguments,
                controller.signal,
                this.record.threadToolsVersion ?? 1,
              )
            : own && processTool
              ? read || writable
                ? await callProcessTool(own, processTool, p.arguments, controller.signal)
                : no('Process changes are unavailable in read-only mode.')
              : no('Unsupported tool or inactive Codex turn.');
        if (!controller.signal.aborted && !this.closed)
          this.client.reply(id, {
            success: !result.isError,
            contentItems: result.content.map(({ text }) => ({ type: 'inputText', text })),
          });
        return;
      }
      const answer = await this.options.canUseTool(
        question ? 'AskUserQuestion' : command ? 'Bash' : file ? 'CodexPatch' : 'CodexPermissions',
        input,
        {
          requestId: `codex-${id}`,
          toolUseID: str(p.itemId) ? this.itemId(str(p.threadId), str(p.itemId)) : `codex-${id}`,
          signal: controller.signal,
          ...(str(p.reason) ? { decisionReason: str(p.reason) } : {}),
        },
      );
      if (controller.signal.aborted || this.closed) return;
      const allowed = answer?.behavior === 'allow';
      if (question) {
        const given = rec(rec(answer?.behavior === 'allow' ? answer.updatedInput : {}).answers);
        this.client.reply(id, {
          answers: Object.fromEntries(
            questions.map((q) => [
              str(q.id),
              {
                answers: allowed
                  ? [str(given[str(q.question)]) || str(given[str(q.id)])].filter(Boolean)
                  : [],
              },
            ]),
          ),
        });
      } else if (permissions) {
        const requested = rec(p.permissions);
        this.client.reply(id, {
          permissions: allowed
            ? Object.fromEntries(Object.entries(requested).filter(([, value]) => value != null))
            : {},
          scope: 'turn',
        });
      } else this.client.reply(id, { decision: allowed ? 'accept' : 'decline' });
    } finally {
      this.approvals.delete(id);
      this.approvalThreads.delete(id);
    }
  }
}

/**
 * A Threadgarden chat's developer instructions: the user's own from Codex's
 * config (`developer_instructions`, which the thread's would replace) first,
 * then Threadgarden's. Undefined when Codex can't tell what the user's are (an
 * older CLI without `config/read`): theirs stay, and Threadgarden adds nothing.
 */
const codexDeveloperInstructions = async (
  client: CodexConnection,
  cwd: string,
): Promise<string | undefined> => {
  let own: string;
  try {
    const result = await client.request('config/read', { includeLayers: false, cwd });
    own = str(rec(result.config).developer_instructions).trim();
  } catch {
    return undefined;
  }
  return own ? `${own}\n\n${CODEX_INSTRUCTIONS}` : CODEX_INSTRUCTIONS;
};

/**
 * The model Codex's config names for a new thread (`model` in config.toml), if any.
 * Older CLIs without `config/read` name none.
 */
const configuredCodexModel = async (client: CodexConnection): Promise<string | undefined> => {
  try {
    const result = await client.request('config/read', {});
    return str(rec(result.config).model) || undefined;
  } catch {
    return undefined;
  }
};

/**
 * Codex's selectable models. One is `isDefault`: the config's model when it is in
 * the catalog, else the catalog's own default.
 */
export const readCodexModels = async (client: CodexConnection): Promise<ModelInfo[]> => {
  const models: ModelInfo[] = [];
  let catalogDefault: string | undefined;
  let cursor: string | undefined;
  do {
    const result = await client.request('model/list', {
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const value of Array.isArray(result.data) ? result.data : []) {
      const model = rec(value);
      if (model.hidden === true || !str(model.model)) continue;
      const efforts = (
        Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []
      )
        .map((e) => str(rec(e).reasoningEffort))
        .filter(Boolean);
      if (model.isDefault === true) catalogDefault ??= str(model.model);
      const defaultEffort = str(model.defaultReasoningEffort);
      models.push({
        value: `codex:${str(model.model)}`,
        displayName: str(model.displayName) || str(model.model),
        description: str(model.description),
        supportedEffortLevels: efforts,
        ...(defaultEffort ? { defaultEffort } : {}),
      });
    }
    cursor = str(result.nextCursor) || undefined;
  } while (cursor);
  const configured = await configuredCodexModel(client);
  const chosen =
    configured && models.some((m) => m.value === `codex:${configured}`)
      ? configured
      : catalogDefault;
  return models.map((m) => (m.value === `codex:${chosen}` ? { ...m, isDefault: true } : m));
};

export class CodexAdapter {
  readonly store: CodexStore;
  readonly history: CodexHistory;
  constructor(
    dir: string,
    private readonly connect: ConnectCodex = connectCodex,
    env: () => NodeJS.ProcessEnv = () => process.env,
    shared?: ConnectCodex,
  ) {
    this.store = new CodexStore(dir);
    this.history = new CodexHistory(this.store, env, connect, shared);
  }
  /** The newest process of each chat, until it is gone. */
  private readonly processes = new Map<string, Promise<void>>();
  /** Waits on Codex for the sessions started from now on. */
  timing: CodexTiming = CODEX_TIMING;
  start(options: StartOptions): CodexSession {
    const id = options.resume ?? options.sessionId;
    if (!id) throw new Error('Codex needs a session id');
    let record = options.resume ? this.store.read(id) : undefined;
    if (options.resume && !record) throw new Error('No saved Codex conversation to resume');
    record ??= {
      id,
      createdHere: true,
      cwd: options.cwd,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const switchedModel =
      options.resume !== undefined &&
      options.model !== undefined &&
      options.model !== 'codex:default' &&
      options.model !== record.model;
    if (switchedModel) delete record.effort;
    if (options.model !== undefined) record.model = options.model;
    if (options.effort !== undefined) record.effort = options.effort;
    if (options.permissionMode !== undefined) {
      record.permissionMode = options.permissionMode;
      record.preservePermissions = false;
    }
    record.home ??= options.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    this.store.save(record);
    const session = new CodexSession(
      { ...options, env: { ...options.env, CODEX_HOME: record.home } },
      record,
      this.store,
      this.connect,
      this.timing,
      this.processes.get(id),
      switchedModel,
    );
    const gone = Promise.all([this.processes.get(id), session.exited()]).then(() => {
      if (this.processes.get(id) === gone) this.processes.delete(id);
    });
    this.processes.set(id, gone);
    return session;
  }
  oneShot(options: OneShotOptions, modelProvider?: string): Promise<string> {
    return codexOneShot(options, this.connect, modelProvider, readCodexModels);
  }
  async models(env: NodeJS.ProcessEnv): Promise<ModelInfo[]> {
    const client = this.connect(
      env,
      () => {},
      () => {},
    );
    try {
      await initializeCodex(client);
      return await readCodexModels(client);
    } finally {
      client.close();
    }
  }
}
