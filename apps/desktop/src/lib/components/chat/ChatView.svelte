<script lang="ts">
  import {
    AGENT_TEAM_CAPABILITY,
    SMART_TEAM_CAPABILITY,
    TEAM_GOAL_CAPABILITY,
    TEAM_CHOICES_CAPABILITY,
    TODO_TOOLS_CAPABILITY,
    CLAUDE_LOGIN_ERRORS,
    messagePreview,
    SHELL_DEFAULT_SIZE,
    type AwayItem,
    type CodexCatalogKind,
    type ImageRef,
    type ProcessList,
    type ReturnedMessage,
    type ScheduledSend,
  } from '@threadgarden/protocol';
  import ArrowRightLeftIcon from '@lucide/svelte/icons/arrow-right-left';
  import CheckIcon from '@lucide/svelte/icons/check';
  import HandIcon from '@lucide/svelte/icons/hand';
  import ServerIcon from '@lucide/svelte/icons/server';
  import SquareIcon from '@lucide/svelte/icons/square';
  import XIcon from '@lucide/svelte/icons/x';
  import { flushSync, tick, untrack } from 'svelte';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { type Control } from '#lib/components/composer/commands.js';
  import type { SentMessage } from '#lib/components/composer/tags.js';
  import { agentNameOf, isCodexChat, runtimeOfChat } from '#lib/runtime.js';
  import Composer from '#lib/components/composer/Composer.svelte';
  import SetupScreen from '#lib/components/SetupScreen.svelte';
  import { imageCountText } from '#lib/format/images.js';
  import { agoText, sendTimeText } from '#lib/format/usage.js';
  import { ariaKeyShortcuts, formatCombos, shortcut } from '#lib/shortcuts.js';
  import { retryOldCopy } from '#lib/move/move-chat.svelte.js';
  import { isThreadgardenNote } from '#lib/move/note.js';
  import {
    supportsClaudeLogin,
    supportsChatThreads,
    supportsCodexLogin,
    supportsMcp,
    supportsMcpConfig,
    supportsCodexFork,
    supportsFiles,
    supportsFilesManage,
    supportsFilesDefinition,
    supportsFilesResolve,
    supportsGit,
    supportsProcesses,
    supportsShell,
  } from '#lib/projects.js';
  import GitPanel from '#lib/components/vcs/GitPanel.svelte';
  import type { GitDiffTarget } from '#lib/files/diff-source.js';
  import { gitUnsupportedText } from '#lib/git/git-client.js';
  import { copyText, isPhone, openProjectFile, revealProjectItem } from '#lib/native.js';
  import { RequestError } from '#lib/service/client.js';
  import type { ResumeCheck } from '#lib/state/chats.svelte.js';
  import { quietly } from '#lib/state/api.js';
  import { useApp, useScope } from '#lib/state/context.js';
  import { ChatMcp } from '#lib/state/mcp.svelte.js';
  import { holdsBack } from '#lib/state/away.svelte.js';
  import { awayRefusal } from '#lib/state/copy-api.js';
  import {
    machineAway as isAway,
    machineNameOf,
    opensLocally,
  } from '#lib/state/machines.svelte.js';
  import { listedTask } from './activity';
  import { chatKey, parseChatKey, type ChatRef } from '#lib/state/refs.js';
  import type { SendWhen } from '#lib/state/scheduled.svelte.js';
  import ActivityPanel from './ActivityPanel.svelte';
  import ChatTabRow from '#lib/components/files/ChatTabRow.svelte';
  import DiffTab from '#lib/components/files/DiffTab.svelte';
  import FilesPanel from '#lib/components/files/FilesPanel.svelte';
  import FileTab from '#lib/components/files/FileTab.svelte';
  import type { ScriptRunner } from '#lib/files/script-runner.js';
  import ProcessTab from '#lib/components/processes/ProcessTab.svelte';
  import ProcessesPanel from '#lib/components/processes/ProcessesPanel.svelte';
  import { processesUnsupportedText } from '#lib/state/processes.svelte.js';
  import GroupView from '#lib/components/layout/GroupView.svelte';
  import LayoutView from '#lib/components/layout/LayoutView.svelte';
  import { TabDrag } from '#lib/layout/tab-drag.svelte.js';
  import { minSize, type Group } from '#lib/state/layout.svelte.js';
  import {
    CHAT_TAB,
    gitDiffTab,
    type LineRange,
    type NewTab,
    type WorkspaceTab,
  } from '#lib/state/workspaces.svelte.js';
  import Resizable from '#lib/components/layout/Resizable.svelte';
  import {
    SIDE_PANEL_MIN_PX,
    chatFloor,
    sidePanelOverlay,
    sidePanelDefault,
    sidePanelMax,
    sidePanelWidth,
  } from '#lib/side-panel.js';
  import { cn } from '#lib/utils.js';
  import { cacheExpiresAt, cacheWarning } from './cache-warning';
  import { codexStatus, goalAction, goalNotice } from './codex-controls';
  import CodexCatalog from './CodexCatalog.svelte';
  import ThreadsPanel from './ThreadsPanel.svelte';
  import ThreadOverview from './ThreadOverview.svelte';
  import ThreadReview from './ThreadReview.svelte';
  import GitBranchIcon from '@lucide/svelte/icons/git-branch';
  import ChatHeader from './ChatHeader.svelte';
  import CodexAccountPanel from '#lib/components/CodexAccountPanel.svelte';
  import * as AccountDialog from '#lib/components/ui/dialog/index.js';
  import ClaudeSignInDialog from '#lib/components/ClaudeSignInDialog.svelte';
  import LimitNotice from './LimitNotice.svelte';
  import McpServersDialog from './McpServersDialog.svelte';
  import { setChatActions, type RequestActions } from './context';
  import { locate, setChatFiles, type OpenTarget } from './files-context';
  import FilePicker, { type FilePickItem } from '#lib/components/files/FilePicker.svelte';
  import { editorFocus } from '#lib/files/editor-focus.svelte.js';
  import { askDefinition, type DefinitionAsk } from '#lib/files/definition-ask.js';
  import type { Place } from '#lib/files/jump-history.js';
  import type { ChatSnippet } from '#lib/components/composer/tags.js';
  import { END_OTHER_DESCRIPTION, END_OTHER_TITLE } from './end-other';
  import { codexForkTarget, forkableMessages } from './forkable';
  import RequestCard from './items/RequestCard.svelte';
  import MessageList from './MessageList.svelte';
  import { teamFor } from '#lib/state/agent-team.svelte.js';
  import TeamControls from './TeamControls.svelte';
  import TimelineView from './TimelineView.svelte';
  import ScheduledSends from './ScheduledSends.svelte';
  import TasksPanel, { type TodoToolOffer } from './TasksPanel.svelte';

  /**
   * One open chat: header with controls, the virtualised messages, and the
   * composer. Sending to a chat Threadgarden is not running resumes it, behind the
   * resume-safety check (spec §4.4): blocked → the reason and the terminal
   * command, cannot verify / recently modified → a confirmation, ok → send.
   *
   * Focus: when a new permission request, question or plan arrives in this
   * chat, focus moves to its card — unless the user is typing (the composer
   * has text, or another text field is focused) or focus is elsewhere in the
   * window (e.g. the chat list). The "waiting for you" bar always offers a jump.
   *
   * The Activity panel (spec v1.1 §2) sits on the right, or the Files panel
   * in its place. Each chat keeps its own choice (editor follow-ups §1), so
   * chats side by side can show different panels. A chat with none yet shows
   * the one chosen last; a choice in another chat gives it a copy of the old
   * one if it is on screen then (`WorkspacesState.setPanel`). The header's
   * buttons, Ctrl/Cmd+. and Ctrl/Cmd+Shift+E flip this chat's (the keys: the
   * focused chat's). In a chat pane too narrow to keep its floor beside it
   * (`sidePanelOverlay`) it would squeeze the messages, so there it is an
   * overlay drawer instead, opened on request in this view only (ruling
   * R30): one that covered the chat on every chat switch would be in the way.
   *
   * A chat moved away (move-chat §6) is this machine's read-only old copy:
   * instead of the composer it says where it went, with a link to it there.
   *
   * A machine that is away (away machine spec): its chat is read from this
   * device's copy, marked as one, with its last few messages. A message
   * written now waits on this device (`away.queue`, through the scope's copy
   * API) and shows below the chat with what happens next, Cancel and, after a
   * failure, Retry. A request Claude was waiting on is answered by typing: the
   * answer goes out as the next message. A machine too old to take a message
   * exactly once can't be written to until it is updated; nor can one never
   * seen, or one whose link can't open (`awayRefusal`). The note says "is off"
   * only when the machine shows as Off, else "isn't connected".
   *
   * A new chat started while its machine is away is known only from the queue
   * until the machine makes it: "Starting ‹machine›…" with its first message
   * waiting. Once that message has gone out and the machine is connected, the
   * same tab reads the machine's own chat (its id was chosen on this device).
   *
   * A Claude chat runs `!` commands (the composer's command mode): on its
   * machine, in its folder, behind the same resume-safety check as a message.
   * The command shows as a live terminal block in the messages; the window
   * that started it focuses it.
   */
  let { ref }: { ref: ChatRef } = $props();

  const app = useApp();
  const { tabs, settings, machines, interaction: appInteraction, away, workspaces } = app;
  /** The chat's machine (`ChatPane` shows it inside that machine's scope). */
  const scope = useScope();
  const { chats, interaction, scheduled } = scope;
  const sessionId = $derived(ref.sessionId);
  const agentName = $derived(agentNameOf(runtimeOfChat(sessionId)));
  /**
   * A chat just created from the new-chat dialog starts with its composer
   * focused: once, not again if the composer is made again later.
   */
  let focusComposer = $state(untrack(() => interaction.takeComposerFocus(sessionId)));
  const chat = $derived(chats.get(sessionId));
  /** Where a moved-away chat went, named as this app names it (never the stored name). */
  const movedTo = $derived(
    chat?.movedTo
      ? { machineId: chat.movedTo.machineId, name: machineNameOf(machines, chat.movedTo.machineId) }
      : null,
  );

  /** Threadgarden's first note after a move here didn't send (move-chat §6): Send again. */
  const pendingNote = $derived(appInteraction.pendingNotes[chatKey(ref)]);
  const machineName = $derived(machineNameOf(machines, scope.machineId));
  let noteSending = $state(false);
  const sendNoteAgain = async (): Promise<void> => {
    const note = pendingNote;
    if (!note || noteSending) return;
    noteSending = true;
    try {
      await chats.send(sessionId, note.text);
      appInteraction.noteSent(ref);
    } catch (err) {
      const problem = err instanceof Error ? err.message : String(err);
      appInteraction.notePending(ref, { text: note.text, problem });
    } finally {
      noteSending = false;
    }
  };

  // ── a machine that is away ──────────────────────────────────────────────

  const entry = $derived(machines.get(scope.machineId));
  /** Not connected to the chat's machine: messages wait on this device. */
  const machineAway = $derived(isAway(machines, scope.machineId));
  /** When the copy this chat shows was made (null: the chat is the machine's own). */
  const copiedAt = $derived(chat?.copiedAt ?? null);
  /**
   * Nothing runs it here and now: a copy, or a chat read live whose machine
   * then went away. Its requests can't be answered (a typed answer waits as
   * the next message), and it has no Stop, no fork and no live pickers.
   */
  const child = $derived(chat?.summary?.chatThread);
  const parent = $derived(chat?.summary?.threadOf);
  const children = $derived(chat?.summary?.threads);
  const inGroup = $derived(!!parent || children !== undefined);
  const removed = $derived(child?.worktree === 'removed');
  let reviewing = $state(false);
  const readOnly = $derived(copiedAt !== null || machineAway || removed);
  $effect(() => {
    if (readOnly || !child) reviewing = false;
  });
  const pair = $derived(chat?.summary?.agentPair);
  const teammate = $derived(chat?.peer ?? undefined);
  const claude = $derived(isCodexChat(sessionId) ? teammate : chat);
  const codex = $derived(isCodexChat(sessionId) ? chat : teammate);
  const team = $derived(claude && codex && teamFor(claude, scope.machineId, codex.sessionId));
  const teamAvailable = $derived(
    !inGroup &&
      !readOnly &&
      !movedTo &&
      !chat?.fromQueue &&
      entry?.info?.capabilities.includes(AGENT_TEAM_CAPABILITY) === true,
  );
  const teamSelected = $derived(settings.agentTeam && team !== undefined && team.mode !== 'solo');
  const teamRunning = $derived(team?.status.running === true);
  let teamSettingsOpen = $state(false);
  const teamGoals = $derived(entry?.info?.capabilities.includes(TEAM_GOAL_CAPABILITY) === true);
  const queuedMessages = $derived(team?.status.queued ?? chat?.queuedMessages ?? []);

  $effect(() => {
    const current = team;
    const id = sessionId;
    if (!current || !teamAvailable) return;
    void chat?.status;
    void teammate?.status;
    untrack(() => void current.refresh(scope.api, id));
  });

  $effect(() => {
    const current = team;
    const id = sessionId;
    if (!current || !teamAvailable || !teamRunning) return;
    const timer = setInterval(() => current.poll(scope.api, id), 2000);
    return () => clearInterval(timer);
  });
  /**
   * Why a message can't wait here for the machine (too old to take one
   * exactly once, never seen, or a link that can't open), or null.
   */
  const queueRefusal = $derived(
    awayRefusal(machineName, {
      hello: entry?.info,
      copied: scope.copy?.info,
      status: entry?.status,
    }),
  );
  /** The state the machine shows (Off, Unreachable, …), as in the places column. */
  const shown = $derived(entry ? machines.shown(entry) : 'on');
  /** Its plug reads off, or this device is turning it on. */
  const turningOn = $derived(
    shown === 'off' || shown === 'starting' || away.starting(scope.machineId),
  );
  /** What the note above a chat read from here says: Off only when it shows as Off. */
  const awayAs = $derived(
    shown === 'off' ? `${machineName} is off` : `${machineName} isn't connected`,
  );
  const waiting = $derived(away.items(ref));
  /** A message of this chat still to go: later ones wait behind it, and none is scheduled. */
  const heldBack = $derived(holdsBack(waiting));
  /** The first message of a new chat its machine hasn't made yet. */
  const firstWaiting = $derived(waiting.find((w) => w.kind === 'create'));
  /** A new chat known only from the queue: "Starting ‹machine›…" until it's made. */
  const fromQueue = $derived(chat?.fromQueue === true);

  // A tab restored for a chat only in the queue: neither the machine nor the
  // copy has it, so it is shown from its waiting first message.
  $effect(() => {
    const first = firstWaiting;
    if (!first || chat?.loaded) return;
    untrack(() => chats.waitingNew(sessionId, { cwd: first.cwd ?? '', text: first.text }));
  });

  // Its first message went out and the machine is connected: the same tab
  // becomes the machine's own chat.
  $effect(() => {
    if (fromQueue && !machineAway && !firstWaiting) untrack(() => chats.made(sessionId));
  });

  let copyNow = $state(Date.now());
  $effect(() => {
    if (copiedAt === null) return;
    copyNow = Date.now();
    const timer = setInterval(() => (copyNow = Date.now()), 30_000);
    return () => clearInterval(timer);
  });

  const waitingLine = (w: AwayItem): string => {
    if (w.state === 'failed') {
      return w.reason === 'start'
        ? `${machineName} didn't come up`
        : (w.error ?? 'Something went wrong.');
    }
    if (w.state === 'sending') return 'Sending…';
    return turningOn
      ? `⏳ Waiting for ${machineName} — turning it on, sends when it's up. Keep this device awake.`
      : `⏳ Waiting for ${machineName} — sends when it's reachable.`;
  };

  /**
   * Takes back a waiting message. Without its first message a new chat will
   * never be made: the messages written after it go too, and so does its tab.
   * They go only once it is taken back: one that went out meanwhile made the
   * chat, and they still belong to it.
   */
  const cancelWaiting = async (w: AwayItem): Promise<void> => {
    sendError = null;
    const whole = w.kind === 'create' && fromQueue;
    const later = whole ? waiting.filter((x) => x.id !== w.id).map((x) => x.id) : [];
    try {
      await away.cancel(w.id);
      if (!whole) return;
      await Promise.all(later.map((id) => away.cancel(id)));
      tabs.close(ref);
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
    }
  };

  const retryWaiting = (): void => {
    sendError = null;
    away.retry(scope.machineId).catch((err: unknown) => {
      sendError = err instanceof Error ? err.message : String(err);
    });
  };

  /** The source still lists its old copy of this moved chat (`move.markMoved` failed, R2): Retry. */
  const pendingMark = $derived(appInteraction.pendingMarks[chatKey(ref)]);
  const moveNoticeText = $derived(appInteraction.moveNotices[chatKey(ref)]);
  let marking = $state(false);
  const retryMark = async (): Promise<void> => {
    if (marking) return;
    marking = true;
    try {
      await retryOldCopy(app, ref);
    } finally {
      marking = false;
    }
  };

  let headerView = $state<ReturnType<typeof ChatHeader> | null>(null);
  let root = $state<HTMLDivElement | null>(null);
  let composerBox = $state<HTMLDivElement | HTMLTextAreaElement | null>(null);
  let list = $state<ReturnType<typeof MessageList> | null>(null);
  let composer = $state<ReturnType<typeof Composer> | null>(null);

  // The composer took the focus it was asked for (on its mount, after a tick): once only.
  $effect(() => {
    if (composerBox && focusComposer) void tick().then(() => (focusComposer = false));
  });

  let forkError = $state<string | null>(null);
  let sendError = $state<string | null>(null);
  let blocked = $state<{
    reason: string;
    canStop?: boolean;
    command: string | null;
    copied: boolean;
  } | null>(null);

  const fork = (itemId?: string): string | null => {
    forkError = null;
    const target = isCodexChat(sessionId) ? codexForkTarget(chat?.items ?? [], itemId) : itemId;
    if (!target) {
      const notice = 'Wait for a completed turn before forking this chat.';
      if (itemId) forkError = notice;
      return notice;
    }
    chats
      .fork(sessionId, target)
      .then((id) => tabs.openTab({ machineId: scope.machineId, sessionId: id }))
      .catch((err: unknown) => {
        forkError = err instanceof Error ? err.message : String(err);
      });
    return null;
  };

  /**
   * Codex forks through a finished turn: only the messages of turns that ended
   * without an error offer it (one still running would fail), and only where
   * the chat's service can fork Codex chats at all.
   */
  const forkOn = $derived(!readOnly && (!isCodexChat(sessionId) || supportsCodexFork(entry)));
  const forkableOf = $derived.by(() => (isCodexChat(sessionId) ? forkableMessages() : undefined));
  const codexForkable = $derived(chat && forkableOf?.(chat.items));
  const canFork = $derived(
    chat?.peer || codexForkable
      ? (id: string) => !id.startsWith('peer:') && (!codexForkable || codexForkable.has(id))
      : undefined,
  );

  const requests: RequestActions = {
    get canApproveThreads() {
      return (
        !readOnly &&
        !movedTo &&
        !chat?.resyncing &&
        entry?.status === 'on' &&
        supportsChatThreads(entry)
      );
    },
    respond: (p, answers) => chats.respond(requestOwner, p, answers),
    decision: (requestId) => chat?.decisions.get(requestId) ?? teammate?.decisions.get(requestId),
    draft: (requestId, init) => chats.requestDraft(requestOwner, requestId, init),
  };
  // For the request card docked in the composer's place (the list sets its own).
  setChatActions({
    get agentName() {
      return agentNameOf(runtimeOfChat(requestOwner));
    },
    get requests() {
      return readOnly ? undefined : requests;
    },
  });
  // Claude in Threadgarden: suggestion cards and path links open the chat's files.
  setChatFiles({
    get available() {
      return filesSupported && !machineAway;
    },
    get cwd() {
      return cwd;
    },
    open: (target) => openFromChat(target),
  });

  // ── sending and resume safety ───────────────────────────────────────────

  let sendingMessage = $state(false);
  let checkingResume = $state(false);
  const deliver = async (text: string, images: ImageRef[]): Promise<boolean> => {
    sendingMessage = true;
    try {
      await chats.send(sessionId, text, images);
      blocked = null;
      return true;
    } catch (err) {
      if (err instanceof RequestError && err.code === 'RESUME_BLOCKED') {
        blocked = { reason: err.message, command: null, copied: false };
      } else {
        sendError = err instanceof Error ? err.message : String(err);
      }
      return false;
    } finally {
      sendingMessage = false;
    }
  };
  let implementingPlan = $state(false);
  const implementPlan = async (): Promise<void> => {
    if (implementingPlan) return;
    implementingPlan = true;
    sendError = null;
    try {
      await chats.setPermissionMode(sessionId, 'acceptEdits');
      await deliver('Implement the plan.', []);
    } catch (error) {
      sendError = error instanceof Error ? error.message : String(error);
    } finally {
      implementingPlan = false;
    }
  };

  let confirmOpen = $state(false);
  let confirmText = $state('');
  let pendingRun: (() => Promise<boolean>) | null = null;
  let settle: ((sent: boolean) => void) | null = null;

  const describe = (check: ResumeCheck): string => {
    const parts: string[] = [];
    if (check.status === 'unverified') {
      parts.push(
        `Threadgarden can't check whether this chat is open elsewhere${check.reason ? ` (${check.reason})` : ''}.`,
      );
    }
    if (check.recentlyModified) {
      parts.push(
        'Its transcript changed within the last 2 minutes, so it may still be in use in a terminal.',
      );
    }
    parts.push(
      'Continuing a chat in two places at once mixes both into one transcript. Continue here only if it is not open anywhere else.',
    );
    return parts.join(' ');
  };

  /** Resolves once the user confirmed (and `run` went through) or cancelled. */
  const askToResume = (
    check: ResumeCheck,
    run: () => Promise<boolean>,
    prefix = '',
  ): Promise<boolean> =>
    new Promise((resolve) => {
      settle?.(false);
      settle = resolve;
      pendingRun = run;
      confirmText = prefix + describe(check);
      confirmOpen = true;
    });

  const confirmResume = async (): Promise<void> => {
    const run = pendingRun;
    pendingRun = null;
    let done = false;
    try {
      done = run ? await run() : false;
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
    }
    settle?.(done);
    settle = null;
  };

  $effect(() => {
    if (!confirmOpen && settle) {
      settle(false);
      settle = null;
      pendingRun = null;
    }
  });

  /**
   * Runs `run` (a send, or Wake the chat) in this chat: at once while
   * Threadgarden's own process runs it, else behind the resume-safety check.
   */
  const withResumeCheck = async (run: () => Promise<boolean>): Promise<boolean> => {
    sendError = null;
    const c = chats.get(sessionId);
    if (!c) return false;
    if (c.ownedLive) return run();
    let check: ResumeCheck;
    checkingResume = true;
    try {
      check = await chats.resumeCheck(sessionId);
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      checkingResume = false;
    }
    if (check.status === 'blocked') {
      blocked = { reason: check.reason, canStop: check.canStop, command: null, copied: false };
      return false;
    }
    blocked = null;
    if (check.status === 'unverified' || check.recentlyModified) {
      return askToResume(check, run);
    }
    return run();
  };

  const submit = async (text: string, images: ImageRef[]): Promise<boolean> => {
    if (!teamSelected || !team) return withResumeCheck(() => deliver(text, images));
    const selected = team;
    const id = sessionId;
    const peer = teammate;
    const active = chat;
    sendError = null;
    if (!teamAvailable || !peer?.loaded || !active?.loaded || heldBack)
      throw new Error('Wait for both agents to connect before sending a team message.');
    const message = selected.message(id, text, images);
    if (message.mode === 'goal' && !teamGoals)
      throw new Error('Update the host to use shared goals.');
    const send = async (): Promise<boolean> => {
      if (
        !teamAvailable ||
        !teamSelected ||
        team !== selected ||
        sessionId !== id ||
        teammate !== peer
      )
        return false;
      sendingMessage = true;
      try {
        chats.stickToBottom(id);
        await selected.send(scope.api, message);
        return true;
      } finally {
        sendingMessage = false;
      }
    };
    checkingResume = true;
    try {
      const warnings: string[] = [];
      let warning: ResumeCheck | undefined;
      for (const member of [active, peer]) {
        if (member.ownedLive) continue;
        const check = await chats.resumeCheck(member.sessionId);
        const name = agentNameOf(runtimeOfChat(member.sessionId));
        if (check.status === 'blocked') throw new Error(`${name} cannot resume. ${check.reason}`);
        if (check.status === 'unverified' || check.recentlyModified) {
          warnings.push(name);
          warning = check;
        }
      }
      blocked = null;
      return warning
        ? askToResume(warning, send, `Check ${warnings.join(' and ')} before starting the team. `)
        : send();
    } finally {
      checkingResume = false;
    }
  };

  // ── ! commands ──────────────────────────────────────────────────────────

  /** `!` runs commands in Claude chats this machine holds (not a moved-away copy, nor a first message). */
  const commandsOn = $derived(!isCodexChat(sessionId) && !movedTo && !fromQueue);
  const commandLabel = $derived(`Runs in a terminal on ${machineName}, in this chat's folder`);
  /** A command is starting from here: its block takes focus when it appears. */
  let starting = $state(false);
  /** The run this window started; its block takes focus once (cleared when it has). */
  let focusRun = $state<string | null>(null);

  const runCommand = async (command: string): Promise<boolean> => {
    if (machineAway) throw new Error(`${awayAs}, so the command can't run there.`);
    if (!supportsShell(entry)) throw new Error(`Update ${machineName} to run ! commands here.`);
    return withResumeCheck(async () => {
      starting = true;
      try {
        const run = await chats.startCommand(sessionId, command, SHELL_DEFAULT_SIZE);
        focusRun = run.runId;
        blocked = null;
        return true;
      } catch (err) {
        if (err instanceof RequestError && err.code === 'RESUME_BLOCKED') {
          blocked = { reason: err.message, command: null, copied: false };
          return false;
        }
        throw err;
      } finally {
        starting = false;
      }
    });
  };

  /** The chat's command as a terminal block (none while its machine is away). */
  const shellBlock = $derived.by(() => {
    const run = chat?.shell;
    if (!chat || !run || machineAway) return undefined;
    const runId = run.runId;
    return {
      run,
      output: chat.shellOutput,
      machineName,
      home: entry?.info?.home ?? '',
      local: opensLocally(machines, scope.machineId),
      hardWraps: entry?.info?.platform === 'win32',
      autofocus: run.state !== 'ended' && (starting || focusRun === runId),
      onInput: (data: string) => quietly(chats.commandInput(runId, data)),
      onResize: (size: { cols: number; rows: number }) => quietly(chats.commandResize(runId, size)),
      onStop: () => {
        chats.commandStop(runId).catch((err: unknown) => {
          sendError = err instanceof Error ? err.message : String(err);
        });
      },
    };
  });

  /** The started block took focus: a block drawn again later (scrolled back to) doesn't take it. */
  const onfocusin = (e: FocusEvent): void => {
    if (focusRun && e.target instanceof Element && e.target.closest('[data-shell-block]')) {
      focusRun = null;
    }
  };

  const copyResume = async (): Promise<void> => {
    if (!blocked) return;
    try {
      const command = await chats.resumeCommand(sessionId);
      if (blocked) blocked = { ...blocked, command };
      await copyText(command);
      if (blocked) blocked = { ...blocked, copied: true };
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
    }
  };

  /** The banner's End the process: ends the other Claude Code process holding this chat. */
  let confirmEndHolder = $state(false);
  const endHolderNow = async (): Promise<void> => {
    await chats.stopExternal(sessionId);
    blocked = null;
  };
  const endHolder = (): void => {
    confirmEndHolder = true;
  };

  // ── v1.3 B: usage limit and scheduled sends ─────────────────────────────

  /**
   * A usage limit refused this chat's last turn (until a turn goes through or
   * it resets). The chat's own machine knows, with its own account's limits.
   */
  const refusal = $derived(scope.usage.refusal(sessionId));
  /** The reset the "When the limit resets" preset uses. */
  const resetAt = $derived(scope.usage.limitResetAtFor(sessionId) ?? refusal?.resetsAt);

  const schedule = async (text: string, images: ImageRef[], when: SendWhen): Promise<boolean> => {
    sendError = null;
    await scheduled.create(sessionId, text, images, when);
    return true;
  };

  /** The scheduled message open in the composer, and what the composer held before. */
  let editingSend = $state.raw<ScheduledSend | null>(null);
  let beforeEdit: { text: string; images: ImageRef[] } | null = null;

  const startEdit = async (s: ScheduledSend): Promise<void> => {
    sendError = null;
    try {
      const full = await scheduled.get(s.id);
      // The message is edited in the composer, which only Chat shows.
      await toConversation();
      if (!composer) return;
      beforeEdit ??= composer.current();
      await composer.load(full.text, full.images ?? []);
      editingSend = s;
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
    }
  };

  const stopEdit = (): void => {
    const restore = beforeEdit;
    editingSend = null;
    beforeEdit = null;
    void composer?.load(restore?.text ?? '', restore?.images ?? []);
  };

  const editing = $derived(
    editingSend
      ? {
          label: `Editing the message scheduled for ${sendTimeText(editingSend.sendAt, scope.usage.now)}`,
          onSave: async (text: string, images: ImageRef[]): Promise<boolean> => {
            const id = editingSend?.id;
            if (!id) return false;
            await scheduled.update(id, { text, images });
            const restore = beforeEdit;
            editingSend = null;
            beforeEdit = null;
            // What the box held before the edit comes back.
            if (restore && (restore.text || restore.images.length > 0)) {
              // After the composer has cleared the saved message.
              setTimeout(() => void composer?.load(restore.text, restore.images), 0);
            }
            return true;
          },
          onStop: stopEdit,
        }
      : undefined,
  );

  // A message being edited that went out (or was cancelled elsewhere): the edit ends, its text stays.
  $effect(() => {
    const e = editingSend;
    if (e && !scheduled.forChat(sessionId).some((x) => x.id === e.id)) {
      editingSend = null;
      beforeEdit = null;
    }
  });

  // ── interrupt ───────────────────────────────────────────────────────────

  const working = $derived(!readOnly && chat?.ownedLive === true && chat.status === 'working');
  const teamBusy = $derived(teamRunning || working || teammate?.status === 'working');

  // ── cache notice ────────────────────────────────────────────────────────

  /** The time the notice was last judged at: now, and again when the last reply's cache runs out. */
  let cacheClock = $state(Date.now());
  $effect(() => {
    const expires = chat ? cacheExpiresAt(chat.header) : undefined;
    if (expires === undefined) return;
    const wait = expires - Date.now();
    cacheClock = Date.now();
    if (wait <= 0) return;
    // setTimeout holds at most ~24.8 days; a cache lives an hour at most.
    const timer = setTimeout(() => (cacheClock = Date.now()), Math.min(wait + 1_000, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  });
  /** "Cache expired · re-reads 180k tokens" beside Send (not while Claude works: it re-warms the cache). */
  const cacheNotice = $derived(
    chat && !working && !readOnly ? cacheWarning(chat.header, cacheClock) : null,
  );

  const canClearGoal = $derived(
    !isCodexChat(sessionId) && !teamSelected && !teamRunning && !readOnly && !movedTo,
  );

  /**
   * A /goal Stop hook can start another model call indefinitely, without a
   * tool step or turn boundary where Claude would read a queued /goal clear.
   * Stop first. Its acknowledgement can arrive before the interrupted result,
   * so wait for idle on the same live chat before sending the command.
   */
  const clearGoal = async (): Promise<void> => {
    const id = sessionId;
    const running = chat;
    const current = () =>
      canClearGoal && running?.ownedLive && running === chat && id === sessionId;
    if (!running || !current()) throw new Error('The Claude chat changed. Try again.');
    sendError = null;
    sendingMessage = true;
    try {
      await chats.interrupt(id);
      const deadline = Date.now() + 10_000;
      while (current() && running.status === 'working' && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 40));
      if (!current() || running.status !== 'idle')
        throw new Error('Wait for Claude to stop, then try /goal clear again.');
      await chats.send(id, '/goal clear');
    } finally {
      sendingMessage = false;
    }
  };

  const interrupt = (): void => {
    if (teamRunning && team) {
      void team.stop(scope.api, sessionId);
      return;
    }
    chats.interrupt(requestOwner).catch((err: unknown) => {
      sendError = err instanceof Error ? err.message : String(err);
    });
  };

  // ── queued messages: taken back before Claude reads them ────────────────

  const withdrawQueued = async (messageId: string) => {
    const current = team;
    const id = sessionId;
    try {
      return await chats.withdraw(id, messageId);
    } finally {
      if (current?.status.queued) void current.refresh(scope.api, id);
    }
  };

  /** Up in an empty composer: the last queued message comes back to be edited. */
  const recallQueued = async (): Promise<ReturnedMessage | null> => {
    const last = queuedMessages.at(-1);
    return last ? withdrawQueued(last.id) : null;
  };

  /**
   * Older pages loaded looking for a recalled message no longer in the list
   * (the chat was reloaded): it is most likely just past them, and one key
   * press must never walk the whole history.
   */
  const MISSING_RECALL_PAGES = 2;

  /** Walks the chat's canonical user messages; older pages load only when needed. */
  const recallPrevious = async (beforeId?: string): Promise<SentMessage | null> => {
    const id = sessionId;
    const currentChat = chats.get(id);
    if (!currentChat) return null;
    let missingPages = 0;
    while (chats.get(id) === currentChat) {
      const end = beforeId
        ? currentChat.conversationItems.findIndex((item) => item.id === beforeId)
        : currentChat.conversationItems.length;
      if (end < 0 && missingPages++ >= MISSING_RECALL_PAGES) return null;
      for (let i = end - 1; i >= 0; i--) {
        const item = currentChat.conversationItems[i]!;
        if (item.kind === 'user' && !item.parentToolUseId && !isThreadgardenNote(item.text)) {
          // An away or moved copy's message keeps only how many images it had.
          const imageCount = (item as { imageCount?: number }).imageCount;
          return {
            id: item.id,
            text: item.text,
            images: item.images,
            ...(imageCount ? { imageCount } : {}),
          };
        }
      }
      if (!currentChat.moreTurns) return null;
      const first = currentChat.conversationItems[0]?.id;
      const error = currentChat.error;
      await chats.loadOlder(id);
      if (currentChat.conversationItems[0]?.id === first) {
        if (!currentChat.moreTurns || chats.get(id) !== currentChat) return null;
        // The page failed: the composer says so, the chat's banner would say it twice.
        currentChat.error = error;
        throw new Error("Couldn't load older messages.");
      }
    }
    return null;
  };

  const removeQueued = (messageId: string): void => {
    sendError = null;
    withdrawQueued(messageId).catch((err: unknown) => {
      sendError = err instanceof Error ? err.message : String(err);
    });
  };

  /**
   * Esc here is not "stop": in a file or diff tab (its keys are the file's),
   * or in the chat's tab rows. (During a tab drag Esc cancels the drag and
   * goes no further: see `TabDrag`.)
   */
  const escIsNotStop = (target: EventTarget | null): boolean =>
    target instanceof Element &&
    target.closest('[data-file-tab], [data-diff-tab], [data-chat-tab-row]') !== null;

  const onkeydown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && !e.defaultPrevented && stoppable && !escIsNotStop(e.target)) {
      e.preventDefault();
      interrupt();
    }
  };

  // ── needs-you focus ─────────────────────────────────────────────────────

  const pending = $derived([
    ...(chat?.pendingRequests ?? []),
    ...(teammate?.pendingRequests ?? []),
  ]);
  let seen = new Set<string>();
  let primed = false;

  /** Whether moving focus now would interrupt the user. */
  const busyElsewhere = (): boolean => {
    const a = document.activeElement;
    if (!a || a === document.body) return false;
    if (!root?.contains(a)) return true;
    if (a === composerBox) {
      const typed = a instanceof HTMLTextAreaElement ? a.value : a.textContent;
      return (typed ?? '').trim() !== '';
    }
    return (
      a instanceof HTMLInputElement ||
      a instanceof HTMLTextAreaElement ||
      a instanceof HTMLSelectElement ||
      (a instanceof HTMLElement && a.isContentEditable)
    );
  };

  const focusRequest = async (requestId: string, force = false): Promise<void> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await tick();
      const el = root?.querySelector<HTMLElement>(
        `[data-request-id="${CSS.escape(requestId)}"] [data-autofocus]`,
      );
      if (el) {
        if (force || !busyElsewhere()) el.focus();
        return;
      }
      await new Promise((r) => setTimeout(r, 16));
    }
  };

  $effect(() => {
    const ids = pending.map((r) => (r.kind === 'permissionRequest' ? r.requestId : r.id));
    const loaded = chat?.loaded === true;
    untrack(() => {
      if (!loaded) return;
      const fresh = primed ? ids.filter((id) => !seen.has(id)) : [];
      seen = new Set(ids);
      primed = true;
      const last = fresh.at(-1);
      if (last && scope.tabs.active === sessionId && !busyElsewhere()) void focusRequest(last);
    });
  });

  /**
   * The oldest waiting request, answered in the composer's place (not on a
   * machine that went off: there the answer is typed as a message).
   */
  const docked = $derived.by(() => {
    const first = pending[0];
    return !readOnly && first?.kind === 'permissionRequest' ? first : undefined;
  });
  const requestOwner = $derived(
    teammate && docked && teammate.pendingRequests.includes(docked)
      ? teammate.sessionId
      : sessionId,
  );
  /**
   * Stop (and Esc) can end the turn: while Claude works, and while a request
   * waits in the composer's place. The chat then reads `needsYou`, not
   * `working`, but its turn is still running; stopping cancels the request.
   */
  const stoppable = $derived(
    working ||
      (!readOnly && teamRunning) ||
      (docked !== undefined && chats.get(requestOwner)?.ownedLive === true),
  );

  // The next waiting request takes focus once the previous one is answered; when
  // the last is answered the composer comes back with focus, as in the terminal.
  let dockedBefore: string | null = null;
  $effect(() => {
    const id = docked?.requestId ?? null;
    untrack(() => {
      const before = dockedBefore;
      dockedBefore = id;
      if (id === before || before === null) return;
      if (id !== null) {
        void focusRequest(id);
        return;
      }
      void tick().then(() => {
        const a = document.activeElement;
        if (!a || a === document.body) composerBox?.focus();
      });
    });
  });

  /**
   * A startup failure that needs a Claude Code update: the setup notice sits
   * above the composer (sending again retries once Claude Code is updated)
   * until dismissed.
   */
  const setupItem = $derived(
    chat?.status === 'failed'
      ? chat.items.findLast((i) => i.kind === 'system' && i.setup === true)
      : undefined,
  );
  let dismissedSetup = $state<string | null>(null);

  // ── Activity and Files panels ──────────────────────────────────────────

  const workspace = $derived(workspaces.of(chatKey(ref)));
  const coordinatorWorkspace = $derived.by(() => {
    const key = !isPhone && tabs.coordinatorOf(chatKey(ref));
    return key ? workspaces.of(key) : undefined;
  });
  const hasThreadTabs = $derived(!isPhone && tabs.childrenOf(chatKey(ref)).length > 0);
  // Notifications, search and layouts saved by an earlier build may only know
  // the child's id. Fold it under the coordinator when its summary arrives.
  $effect(() => {
    const id = parent?.coordinatorId;
    if (!isPhone && id && !coordinatorWorkspace && tabs.layout.active === chatKey(ref))
      untrack(() => tabs.openThread(ref, id));
  });
  const backToCoordinator = (coordinatorId: string): void => {
    const target = { machineId: ref.machineId, sessionId: coordinatorId };
    tabs.openTab(target);
    workspaces.of(chatKey(target)).activate(CHAT_TAB);
  };
  // A turn ended: Claude may have committed, so open files' blame is asked again.
  let lastTurnStatus: string | undefined;
  $effect(() => {
    const status = chat?.status;
    const was = lastTurnStatus;
    lastTurnStatus = status;
    if (!removed && was === 'working' && status !== 'working')
      untrack(() => workspace.refreshBlame());
  });
  /** The chat's own tabs in more than one group (never on the phone). */
  const grouped = $derived(!isPhone && workspace.layout.isSplit);
  /**
   * The chat's own tabs are laid out in groups (editor groups spec §1): on the
   * desktop once anything but the chat is open. The phone shows one tab at a time.
   */
  const laidOut = $derived(
    !removed && !isPhone && (grouped || workspace.tabs.length > 1 || hasThreadTabs),
  );
  /** Dragging this chat's own tabs between its groups (they never leave the chat). */
  const drag = new TabDrag({
    canSplit: (id, group, edge) => workspace.layout.canSplit(id, group, edge),
    drop: (id, target) => workspace.drop(id, target),
  });

  /** The chat body's width (0 until measured: then the side column applies). */
  let bodyWidth = $state(0);
  let windowWidth = $state(typeof window === 'undefined' ? 0 : window.innerWidth);
  /** What the chat (or its groups side by side) keeps beside the docked panel. */
  const chatMin = $derived(chatFloor(minSize(workspace.layout.root, 'width'), settings.scale));
  /**
   * The panel docks where the chat keeps its floor beside it at its narrowest
   * (it shrinks to fit, `sidePanelMax`); else it is the drawer.
   */
  const overlay = $derived(sidePanelOverlay({ phone: isPhone, bodyWidth, floor: chatMin }));
  /** The right side shows one panel at a time (files in a chat, spec "Layout"). */
  type Side = 'activity' | 'tasks' | 'threads' | 'files' | 'git' | 'processes' | null;
  type Panel = Exclude<Side, null>;
  let drawerPanel = $state<Side>(null);
  let drawer = $state<HTMLElement | null>(null);

  let timelinePanel = $state<Side>(null);
  /** This chat is shown as its Timeline (chosen per chat; a read-only copy has none). */
  const timelineShown = $derived(!readOnly && chats.viewOf(sessionId) === 'timeline');
  /** This chat is shown as Turns: each turn condensed, nothing to send from. */
  const conciseShown = $derived(chats.viewOf(sessionId) === 'concise');
  /**
   * Shows the chat as Chat, then lets it render. What goes through the composer
   * (Add to chat, editing a scheduled message) needs it: Turns and Timeline hide
   * the composer and disable it, and a disabled composer takes nothing.
   */
  const toConversation = async (): Promise<void> => {
    if (timelineShown || conciseShown) chats.setView(sessionId, 'conversation');
    await tick();
  };
  const teamMode = $derived(
    teamAvailable && !timelineShown && !conciseShown && (teamSelected || teamRunning),
  );
  // An explicit per-chat choice pins Activity, even when its task list is empty.
  // Without one, Activity shows once the chat has work, and then stays: each
  // Codex command is a short task, and the panel coming and going with them
  // would keep changing the transcript's width.
  const defaultPanel = (key: string): Side => {
    if (settings.lastPanel !== 'activity') return settings.lastPanel;
    if (workspaces.find(key)?.activityLatched) return 'activity';
    const target = parseChatKey(key);
    const state = target && app.scopes.get(target.machineId)?.chats.get(target.sessionId);
    return [state, state?.peer].some(
      (owner) =>
        owner && (owner.running || owner.tasks.some((t) => listedTask(owner.sessionId, t))),
    )
      ? 'activity'
      : null;
  };
  const fallbackPanel = $derived(defaultPanel(chatKey(ref)));
  $effect(() => {
    if (fallbackPanel === 'activity') workspaces.of(chatKey(ref)).activityLatched = true;
  });
  const remembered = $derived<Side>(workspaces.panelOf(chatKey(ref), fallbackPanel));
  const requestedPanel = $derived<Side>(
    chat?.loaded !== true
      ? null
      : overlay
        ? drawerPanel
        : timelineShown
          ? timelinePanel
          : remembered,
  );
  /** The panel's width (its left edge drags; `side-panel.ts`). */
  const panelRoom = $derived({ windowWidth, bodyWidth, chatMin, overlay });
  const panelWidth = $derived(sidePanelWidth(settings.sidePanelWidth, settings.scale, panelRoom));
  const panelAllowed = (which: Side): boolean => {
    if (which === 'threads') return children !== undefined && supportsChatThreads(entry);
    if (which === 'files' || which === 'git' || which === 'processes') return !removed;
    return true;
  };
  const sidePanel = $derived(panelAllowed(requestedPanel) ? requestedPanel : null);
  const threadsShown = $derived(sidePanel === 'threads');
  const activityShown = $derived(sidePanel === 'activity');
  const tasksShown = $derived(sidePanel === 'tasks');
  const filesShown = $derived(sidePanel === 'files');
  const gitShown = $derived(sidePanel === 'git');
  const processesShown = $derived(sidePanel === 'processes');

  const TOGGLES = {
    activity: 'Activity panel',
    tasks: 'Tasks panel',
    threads: 'Threads panel',
    files: 'Files panel',
    git: 'Git panel',
    processes: 'Processes panel',
  } as const;
  const CLOSERS = {
    activity: 'Hide activity',
    tasks: 'Hide tasks',
    threads: 'Hide threads',
    files: 'Hide files',
    git: 'Hide Git',
    processes: 'Hide processes',
  } as const;
  const panelToggle = (which: Panel): HTMLElement | null =>
    root?.querySelector<HTMLElement>(`button[aria-label="${TOGGLES[which]}"]`) ?? null;

  const openDrawer = async (which: Panel): Promise<void> => {
    drawerPanel = which;
    await tick();
    drawer?.querySelector<HTMLElement>(`button[aria-label="${CLOSERS[which]}"]`)?.focus();
  };

  const closeDrawer = async (): Promise<void> => {
    const which = drawerPanel;
    const a = document.activeElement;
    const inside = !!a && (a === document.body || !!drawer?.contains(a));
    drawerPanel = null;
    await tick();
    if (inside && which) panelToggle(which)?.focus();
  };

  const openThread = (id: string): void => {
    if (overlay && threadsShown) void closeDrawer();
    const target = { machineId: ref.machineId, sessionId: id };
    chats.setView(id, 'conversation');
    if (isPhone) tabs.openTab(target);
    else tabs.openThread(target, sessionId);
    workspaces.of(chatKey(target)).activate(CHAT_TAB);
  };

  /** Shows the panel (in the other's place), or hides it when it is the one shown. */
  const toggleSide = (which: Panel): void => {
    if (!chats.get(sessionId) || !panelAllowed(which)) return;
    if (overlay) void (drawerPanel === which ? closeDrawer() : openDrawer(which));
    else if (timelineShown) timelinePanel = timelinePanel === which ? null : which;
    else {
      const next = remembered === which ? null : which;
      // The other chats on screen keep what they show.
      workspaces.setPanel(chatKey(ref), next, { last: defaultPanel, shown: tabs.shown });
      if (which !== 'threads') settings.setLastPanel(next);
    }
  };
  // The bottom bar's Git asks the chat in front for its panel.
  $effect(() => {
    if (app.interaction.gitPanelFor !== chatKey(ref) || !chat?.loaded) return;
    untrack(() => {
      app.interaction.gitPanelFor = null;
      if (sidePanel !== 'git') toggleSide('git');
    });
  });
  const toggleActivity = (): void => toggleSide('activity');
  const toggleTasks = (): void => toggleSide('tasks');
  /**
   * This chat's Claude Code session reported no to-do tool: the Tasks panel
   * offers to turn them on for the chats this machine's Threadgarden starts.
   */
  const todoOffer = $derived<TodoToolOffer | undefined>(
    !readOnly &&
      !isCodexChat(sessionId) &&
      chat?.header.todoTool === 'none' &&
      entry?.info?.capabilities.includes(TODO_TOOLS_CAPABILITY) === true
      ? {
          text: `Claude Code's to-do tools are off for chats on ${machineName}.`,
          turnOn: async () => {
            // This PC's through its settings store, so Settings → Agents shows it on at once.
            if (scope === app.scopes.local()) await settings.update({ claudeTodoTools: true });
            else await scope.api.request('settings.set', { claudeTodoTools: true });
          },
        }
      : undefined,
  );
  /** What the agent's to-do list has not done yet: the Tasks button counts it. */
  const tasksLeft = $derived.by(() => {
    const list = chat?.checklist;
    if (!list) return 0;
    const entries = list.showing === 'tasks' ? list.tasks : list.todos;
    return entries.filter((e) => e.status !== 'completed').length;
  });
  const toggleFiles = (): void => toggleSide('files');
  /** The chat's machine serves `git.*`: else the icon is off, saying to update it. */
  const gitSupported = $derived(supportsGit(entry));
  const toggleGit = (): void => {
    // Closing always works (a panel remembered from a machine since rolled back).
    if (gitSupported || gitShown) toggleSide('git');
  };
  /** The chat's machine runs processes (`processes.*`): else the button is off, saying to update it. */
  const processesSupported = $derived(!removed && supportsProcesses(entry));
  /**
   * Known not to run processes: connected (or known from a hello) without the
   * capability. An away machine's capabilities may be unknown (no hello yet):
   * its panel says it is off instead.
   */
  const processesOff = $derived(!machineAway && !!entry?.info && !processesSupported);
  const toggleProcesses = (): void => {
    if (!processesOff || processesShown) toggleSide('processes');
  };

  /**
   * What the header's Processes button needs: whether the chat's folder has
   * anything runnable, saved or running (listed again as the machine's list
   * changes), and the keys of its runs (for the running dot).
   */
  let processInfo = $state.raw<{
    sessionId: string;
    any: boolean;
    keys: ReadonlySet<string>;
    runs: ProcessList['runs'];
  } | null>(null);
  const processesAny = $derived(processInfo?.sessionId === sessionId && processInfo.any);
  $effect(() => {
    if (!processesSupported || machineAway || chat?.loaded !== true) return;
    const p = scope.processes;
    void p.listVersion;
    const id = sessionId;
    let gone = false;
    untrack(() =>
      p
        .list(id)
        .then((l) => {
          if (gone) return;
          processInfo = {
            sessionId: id,
            any: l.entries.length + l.runs.length > 0,
            keys: new Set(l.runs.map((r) => r.key)),
            runs: l.runs,
          };
        })
        // No folder, or the machine went away: the button keeps what it showed.
        .catch(() => {}),
    );
    return () => {
      gone = true;
    };
  });
  const processesRunning = $derived.by(() => {
    const info = processInfo;
    if (info?.sessionId !== sessionId) return false;
    return scope.processes.running.some((r) => info.keys.has(r.key));
  });

  /**
   * The ▶ of a config file's scripts (a file tab): detects them, and starts one
   * or shows its output. Absent on the phone, an older machine, or one away.
   */
  const runner = $derived<ScriptRunner | undefined>(
    isPhone || !processesSupported || machineAway
      ? undefined
      : {
          detect: (path) => scope.processes.detect(sessionId, path),
          runningTab: (folder, file, name) => {
            const info = processInfo;
            if (info?.sessionId !== sessionId) return undefined;
            const r = info.runs.find(
              (x) =>
                x.folder === folder &&
                x.entry.kind === 'script' &&
                x.entry.file === file &&
                x.entry.name === name &&
                scope.processes.runs.some((k) => k.runId === x.runId && k.state !== 'ended'),
            );
            return r && { kind: 'process', key: r.key, name: r.name, folder, entry: r.entry };
          },
          run: async (folder, file, name) => {
            const entry = { kind: 'script', file, name } as const;
            const here = runner?.runningTab(folder, file, name);
            if (here) {
              openTab(here);
              return null;
            }
            try {
              const run = await scope.processes.start(sessionId, folder, entry, SHELL_DEFAULT_SIZE);
              openTab({ kind: 'process', key: run.key, name: run.name, folder, entry: run.entry });
              return null;
            } catch (err) {
              return err instanceof Error ? err.message : String(err);
            }
          },
        },
  );

  const onWindowKey = (e: KeyboardEvent): void => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.repeat) return;
    if (e.defaultPrevented) return;
    // Side by side, the shortcut belongs to the focused pane.
    if (tabs.inUnfocusedPane(ref)) return;
    const which =
      !e.shiftKey && (e.key === '.' || e.code === 'Period')
        ? 'activity'
        : e.shiftKey && (e.code === 'KeyE' || e.key.toLowerCase() === 'e')
          ? 'files'
          : e.shiftKey && (e.code === 'KeyG' || e.key.toLowerCase() === 'g')
            ? 'git'
            : e.shiftKey && (e.code === 'KeyJ' || e.key.toLowerCase() === 'j')
              ? 'processes'
              : e.shiftKey && (e.code === 'KeyT' || e.key.toLowerCase() === 't')
                ? 'tasks'
                : null;
    if (!which || !panelAllowed(which)) return;
    if (which === 'git' && !gitSupported && !gitShown) return;
    if (which === 'processes' && processesOff && !processesShown) return;
    // A modal dialog owns the keyboard while it is open.
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
    e.preventDefault();
    toggleSide(which);
  };

  // ── the chat's own tabs (files in a chat) ───────────────────────────────

  const filesSupported = $derived(!removed && supportsFiles(entry));
  const filesManageable = $derived(supportsFilesManage(entry));
  const activeTab = $derived(
    workspace.tabs.find((t) => t.id === workspace.active) ?? workspace.tabs[0]!,
  );
  const chatTabShown = $derived(removed || activeTab.kind === 'chat');
  const cwd = $derived(chat?.summary?.cwd ?? '');
  /** Open in editor: files of chats on This PC, from the desktop app. */
  const openLocal = $derived(
    entry?.local === true && !isPhone && cwd !== ''
      ? (path: string): Promise<void> => openProjectFile(cwd, path).then(() => undefined)
      : undefined,
  );
  /** Reveal in Explorer (Finder, the file manager): items of chats on This PC, as Open in editor. */
  const revealLocal = $derived(
    entry?.local === true && !isPhone && cwd !== ''
      ? (path: string): void => void revealProjectItem(cwd, path).catch(() => {})
      : undefined,
  );
  const tabPanelId = $derived(`chat-tab-panel-${sessionId}`);
  /** The panel a group shows (the one group's: `tabPanelId`). */
  const panelOf = (g: Group<WorkspaceTab> | null): string =>
    g && grouped ? `${tabPanelId}-${g.id}` : tabPanelId;

  // The chat is made once (`chatHost`, in `chatHome`); in groups its element
  // moves into the group showing the Chat tab (`chatSlot`) and back, so
  // nothing in it is made again: scroll, draft, undo, a half-answered request.
  // Moving an element drops the keyboard focus, so a focus inside it is put back.
  let chatHome = $state<HTMLElement | null>(null);
  let chatHost = $state<HTMLElement | null>(null);
  let chatSlot = $state<HTMLElement | null>(null);
  /** Where the focus was in the chat when the groups changed (put back after the move). */
  let refocus: HTMLElement | null = null;
  const chatHidden = $derived(
    laidOut ? !workspace.layout.isActiveInGroup(CHAT_TAB) : !chatTabShown,
  );

  /** The chat's pane: the chat moves in while it is there. */
  const chatPane = (node: HTMLElement) => {
    chatSlot = node;
    return {
      destroy: () => {
        if (chatSlot === node) chatSlot = null;
      },
    };
  };

  $effect.pre(() => {
    void workspace.layout.root;
    void laidOut;
    untrack(() => {
      const a = document.activeElement;
      if (chatHost && a instanceof HTMLElement && chatHost.contains(a)) refocus = a;
    });
  });

  $effect(() => {
    void workspace.layout.root;
    void laidOut;
    const host = chatHost;
    const to = chatSlot?.isConnected ? chatSlot : chatHome;
    if (!host || !to) return;
    if (host.parentElement !== to) to.append(host);
    const f = refocus;
    if (!f || !host.isConnected) return;
    refocus = null;
    untrack(() => {
      if (!chatHidden && host.contains(f) && document.activeElement !== f) {
        f.focus({ preventScroll: true });
      }
    });
  });

  /** A file or diff opened from the chat or its Files panel: in the last editor group. */
  const openTab = (tab: NewTab, at?: LineRange): string => {
    const id = workspace.openFromChat(tab, at);
    // A drawer (or the phone's sheet) would cover the file.
    if (
      overlay &&
      (drawerPanel === 'files' || drawerPanel === 'git' || drawerPanel === 'processes')
    ) {
      void closeDrawer();
    }
    return id;
  };

  /**
   * A diff from the Git panel (`openGitDiff`): a diff tab whose source is
   * `git:unstaged`, `git:staged` or `git:commit:<sha>`, the path relative to
   * the repository's top. The diff tabs read those sources from `git.diff`.
   */
  const openGitDiff = (d: GitDiffTarget): void => {
    openTab(gitDiffTab(d));
  };

  /**
   * A suggestion card or a path link (Claude in Threadgarden): the file opens
   * at its lines, highlighted (on the phone, in place of the chat), or the diff
   * opens; a file that isn't there says so instead. Either lands in the last
   * editor group (`Workspace.openFromChat`).
   */
  const openFromChat = async (target: OpenTarget): Promise<string | null> => {
    if (!filesSupported || machineAway) return "This chat's files can't be opened here.";
    if (target.kind === 'diff') {
      openTab({ kind: 'diff', path: target.path, source: target.source });
      return null;
    }
    const click = ++chatClicks;
    const from = sessionId;
    const found = await locate(
      scope.api,
      sessionId,
      target.path,
      supportsFilesResolve(entry),
      target.fallback,
    );
    // A later click, or another chat by now: this answer is stale, so it opens nothing.
    if (click !== chatClicks || from !== sessionId) return null;
    if ('note' in found) return found.note;
    const at =
      target.line !== undefined ? { line: target.line, endLine: target.endLine } : undefined;
    if ('open' in found) {
      openTab({ kind: 'file', path: found.open }, at);
      return null;
    }
    // Several files end that way: the one picked opens at the same lines.
    picking = {
      items: found.pick.map((path) => ({ path })),
      ...(found.more ? { more: found.more } : {}),
      open: (item) => {
        const id = openTab({ kind: 'file', path: item.path }, at);
        if (!isPhone) editorFocus.doc = workspace.doc(id) ?? null;
      },
    };
    return null;
  };

  /** Files to choose one of (a link several files end with, a name defined in several places). */
  let picking = $state.raw<{
    items: FilePickItem[];
    title?: string;
    more?: number;
    open: (item: FilePickItem) => void;
  } | null>(null);
  /**
   * Clicks on links and cards, and asks for definitions: only the latest
   * one's answer opens a file or a picker.
   */
  let chatClicks = 0;
  // Another chat in this view: answers still on the way, and a picker, were the last one's.
  $effect(() => {
    void sessionId;
    return () => {
      chatClicks++;
      picking = null;
    };
  });

  // ── go to definition (desktop) ──────────────────────────────────────────

  /** Shows a place of the chat's files: its tab comes forward with the cursor there. */
  const showPlace = (to: Place): void => {
    openTab({ kind: 'file', path: to.path }, { line: to.line, column: to.column });
  };

  /** F12 or Ctrl/⌘-click in a file tab: one place opens, several are offered, or a note. */
  const goToDefinition = async (ask: DefinitionAsk): Promise<string | null> => {
    const click = ++chatClicks;
    const chatId = sessionId;
    const outcome = await askDefinition(scope.api, sessionId, ask, {
      supported: supportsFilesDefinition(entry),
      machineName,
    });
    // A later ask, or another chat by now: this answer is stale.
    if (click !== chatClicks || chatId !== sessionId) return null;
    if ('note' in outcome) return outcome.note;
    const from: Place = { path: ask.path, line: ask.line, column: ask.column };
    const jump = (to: Place): void => {
      workspace.jumps.jumped(from);
      showPlace(to);
    };
    if ('open' in outcome) jump(outcome.open);
    else {
      picking = {
        items: outcome.pick,
        title: `Definitions of ${ask.name ?? 'this'}`,
        open: (item) => jump({ path: item.path, line: item.line ?? 1, column: item.column ?? 1 }),
      };
    }
    return null;
  };

  const goBack = (here: Place): void => {
    const to = workspace.jumps.back(here);
    if (to) showPlace(to);
  };
  const goForward = (here: Place): void => {
    const to = workspace.jumps.forward(here);
    if (to) showPlace(to);
  };

  /** What a tab's panel is called. */
  const tabPanelLabel = (t: WorkspaceTab): string =>
    t.kind === 'chat'
      ? 'Chat'
      : t.kind === 'diff'
        ? `Changes to ${t.path}`
        : t.kind === 'process'
          ? `Output of ${t.name}`
          : t.path;

  /**
   * Add to chat (a file, diff or process tab): the lines become a badge in this chat's
   * composer, and the chat comes forward with the focus in its box.
   */
  const addToChat = async (snippet: ChatSnippet): Promise<void> => {
    if (chatHidden) workspace.activate(CHAT_TAB);
    await toConversation();
    await composer?.addSnippet(snippet);
  };

  /** A PR review is an editable draft. Never pass a third party's PR text as instructions. */
  const reviewPr = async (url: string): Promise<void> => {
    const target = composer;
    if (overlay) await closeDrawer();
    if (chatHidden) workspace.activate(CHAT_TAB);
    await toConversation();
    if (!target || target !== composer) return;
    await target.appendPrompt(
      `Review ${url} for bugs, regressions and missing tests. Report findings here with file and line references. Do not edit files or post on GitHub.`,
    );
  };

  /** Shows the tool call that started an agent, when it is among the loaded items. */
  const showAgent = async (toolUseId: string): Promise<void> => {
    const item = chat?.conversationItems.find(
      (i) => i.kind === 'toolCall' && i.toolUseId === toolUseId,
    );
    if (!item) return;
    // Turns shows a finished agent as its summary: that is revealed where it is.
    // A running one, or any other call, is only in Chat.
    if (conciseShown && list?.scrollToItem(item.id)) return;
    if (conciseShown) await toConversation();
    list?.scrollToItem(item.id);
  };

  // ── MCP servers ─────────────────────────────────────────────────────────

  const wakeSupported = $derived(supportsMcp(entry) && !readOnly);
  const mcpOn = $derived(!isCodexChat(sessionId) && wakeSupported);
  let mcp = $state.raw<ChatMcp | null>(null);
  let mcpOpen = $state(false);
  /** The waiting names the banner was dismissed for, by chat (a different set shows it again). */
  let mcpDismissed = $state<Record<string, string>>({});

  $effect(() => {
    if (!mcpOn) return;
    const made = new ChatMcp(scope.api, sessionId);
    mcp = made;
    return () => {
      made.stop();
      mcp = null;
    };
  });

  // The banner needs the servers once the chat runs, with the dialog closed.
  $effect(() => {
    if (mcp && chat?.ownedLive) quietly(mcp.load());
  });

  const mcpWaiting = $derived(mcpOn && chat?.ownedLive ? (mcp?.state?.waiting ?? []) : []);
  const mcpBanner = $derived(
    mcpWaiting.length > 0 && mcpDismissed[sessionId] !== mcpWaiting.join('\n'),
  );
  const mcpBannerText = $derived(
    mcpWaiting.length === 1
      ? `MCP server "${mcpWaiting[0]}" (from this project) isn't approved.`
      : `MCP server "${mcpWaiting[0]}" and ${mcpWaiting.length - 1} more (from this project) aren't approved.`,
  );

  const approveWaiting = async (): Promise<void> => {
    const name = mcpWaiting[0];
    if (!mcp || name === undefined) return;
    sendError = null;
    try {
      await mcp.approve(name);
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
    }
  };

  const wakeChat = async (): Promise<boolean> => {
    const id = sessionId;
    let failure: string | null = null;
    const ok = await withResumeCheck(async () => {
      if (id !== sessionId || readOnly || movedTo) return false;
      try {
        await chats.wake(id);
        return true;
      } catch (err) {
        if (err instanceof RequestError && err.code === 'RESUME_BLOCKED') {
          blocked = { reason: err.message, command: null, copied: false };
        } else {
          failure = err instanceof Error ? err.message : String(err);
        }
        return false;
      }
    });
    if (ok) return true;
    // A failure shows in the dialog (`wakeError`); a block shows as the banner behind it.
    const problem = failure ?? sendError;
    if (problem !== null) {
      sendError = null;
      throw new Error(problem);
    }
    if (blocked) mcpOpen = false;
    return false;
  };

  // ── Sign in to Claude (the sign-in line, /login) ────────────────────────

  let inventory = $state<{ sessionId: string; kind: CodexCatalogKind }>();
  let codexAction = $state<'login' | 'logout'>();
  /** A Claude chat on a machine that signs in from here, and is run from here. */
  const signInOn = $derived(!isCodexChat(sessionId) && supportsClaudeLogin(entry) && !readOnly);
  let signInOpen = $state(false);
  /** Which chat asked, while it runs here (the machine signs in on a helper process either way). */
  const signInSession = $derived(chat?.ownedLive ? sessionId : undefined);
  $effect(() => {
    if (!signInOn) signInOpen = false;
  });

  // ── Sign out of Claude (/logout) ────────────────────────────────────────

  /** The /logout confirmation is open. */
  let signOutOpen = $state(false);
  $effect(() => {
    if (!signInOn) signOutOpen = false;
  });
  const apiKeyNotice = (name: string): string =>
    `${name} uses an API key, so there's nothing to sign out of.`;
  /** `/login` in a chat whose header says the machine uses an API key. */
  const apiKeySignInNotice = (name: string): string =>
    `${name} uses an API key, so there's no Claude sign-in.`;

  /** Signs the chat's machine out; a failure stays in the confirmation, in Claude Code's words. */
  const signOutNow = async (): Promise<void> => {
    const name = machineName;
    try {
      await app.claudeAccounts.signOut(scope.machineId);
    } catch (err) {
      // The machine refuses because of its API key: nothing to sign out of, not a failure.
      if (
        err instanceof RequestError &&
        err.code === CLAUDE_LOGIN_ERRORS.unsupported &&
        /\bAPI key\b/.test(err.message)
      ) {
        composer?.say(apiKeyNotice(name));
        return;
      }
      throw err;
    }
    composer?.say(`Signed out of Claude on ${name}. Type /login to sign in again.`);
  };

  // ── /model, /effort, /permissions (ruling R25) ──────────────────────────

  const CONTROL_LABELS = {
    model: 'Model',
    effort: 'Effort',
    permissionMode: 'Permission mode',
  } as const;

  const onControl = async (control: Control, args: string): Promise<string | null> => {
    if (
      control === 'apps' ||
      control === 'plugins' ||
      control === 'hooks' ||
      (control === 'mcp' && isCodexChat(sessionId))
    ) {
      if (readOnly || !chat?.ownedLive) return 'Resume this Codex chat to see its tools.';
      inventory = { sessionId, kind: control };
      return null;
    }
    switch (control) {
      case 'archive':
        if (readOnly || !chat?.summary) throw new Error('Connect this chat to archive it.');
        await scope.buckets.archive([chat.summary]);
        return null;
      case 'plan':
      case 'goal': {
        if (teamSelected || teamRunning || !isCodexChat(sessionId))
          throw new Error('Switch to solo Codex to use this command.');
        if (readOnly || !chat?.ownedLive || heldBack)
          throw new Error('Resume this Codex chat before using this command.');
        if (control === 'plan') {
          // Imported threads can report plan collaboration with a different
          // sandbox policy. Always apply the read-only policy before the prompt.
          await chats.setPermissionMode(sessionId, 'plan');
          return args ? null : 'Plan mode enabled.';
        }
        // A pause or clear must reach the native thread even during a long turn.
        const id = sessionId;
        const draft = composer?.current().text;
        const result = await scope.api.request('codex.goal', {
          sessionId: id,
          ...goalAction(args),
        });
        if (
          args === 'edit' &&
          result.goal &&
          id === sessionId &&
          draft === composer?.current().text
        )
          await composer?.load(`/goal ${result.goal.objective}`, []);
        return goalNotice(result);
      }
      case 'diff':
        if (!gitSupported) return gitUnsupportedText(machineName);
        if (!gitShown) toggleGit();
        return null;
      case 'activity':
        if (!activityShown) toggleActivity();
        return null;
      case 'status':
        return codexStatus(sessionId, cwd, chat?.header ?? {});
      case 'usage':
        app.usageAccounts.open();
        return null;
      case 'pwd':
        return cwd || 'No working directory reported.';
      case 'new':
        appInteraction.openNewChat(cwd, scope.machineId, 'codex');
        return null;
      case 'resume':
        appInteraction.switcherOpen = true;
        return null;
      case 'rename':
        if (readOnly || !chat?.summary) return 'Connect this chat to rename it.';
        headerView?.openRename();
        return null;
      case 'fork': {
        if (!forkOn) return 'Connect to a machine that supports Codex forks.';
        return fork();
      }
      case 'copy': {
        const reply = chat?.items.findLast(
          (i) =>
            i.kind === 'assistantText' &&
            !i.streaming &&
            !i.parentToolUseId &&
            !i.id.startsWith('peer:'),
        );
        if (reply?.kind !== 'assistantText') return 'No completed Codex reply to copy.';
        await copyText(reply.markdown);
        return 'Copied the last reply.';
      }
    }

    if (control === 'mcp') {
      if (!supportsMcp(entry)) return `Update ${machineName} to manage MCP servers from here.`;
      if (readOnly) return `MCP servers can't be managed while ${machineName} is away.`;
      mcpOpen = true;
      return null;
    }
    if ((control === 'login' || control === 'logout') && isCodexChat(sessionId)) {
      if (readOnly) return `Connect ${machineName} to manage the Codex account.`;
      if (!supportsCodexLogin(entry)) return `Update ${machineName} to manage the Codex account.`;
      codexAction = control;
      return null;
    }
    if (control === 'login') {
      // Also on a machine that offers no sign-in at all (the API-key-only build).
      if (chat?.header.auth?.kind === 'apiKey') return apiKeySignInNotice(machineName);
      if (!supportsClaudeLogin(entry)) return `Update ${machineName} to sign in from here.`;
      if (readOnly) return `Signing in to Claude needs ${machineName} connected.`;
      signInOpen = true;
      return null;
    }
    if (control === 'logout') {
      if (chat?.header.auth?.kind === 'apiKey') return apiKeyNotice(machineName);
      if (!supportsClaudeLogin(entry)) return `Update ${machineName} to sign out from here.`;
      if (readOnly) return `Signing out of Claude needs ${machineName} connected.`;
      signOutOpen = true;
      return null;
    }
    const teamPicker = teamMode && (control === 'model' || control === 'effort');
    if (teamPicker)
      flushSync(() => {
        teamSettingsOpen = true;
      });
    const label = teamPicker ? `${agentName} ${control}` : CONTROL_LABELS[control];
    const select = root?.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
    if ((!select || select.disabled) && (control === 'model' || control === 'effort')) {
      const wake = root?.querySelector<HTMLButtonElement>('[data-wake-models]');
      if (wake) {
        wake.focus();
        return null;
      }
      if (chat?.status === 'paused' && wakeSupported && !teamPicker && select?.disabled)
        return 'The picker is not available yet.';
    }
    if (!select) {
      return control === 'effort'
        ? 'This model has no effort levels to choose from.'
        : `The ${label.toLowerCase()} picker is not available yet.`;
    }
    if (select.disabled) {
      return `${label} applies to running chats; send a message to resume this one first.`;
    }
    select.focus();
    try {
      (select as HTMLSelectElement & { showPicker?: () => void }).showPicker?.();
    } catch {
      // Opening needs a user gesture in some webviews; focus is enough.
    }
    return null;
  };
</script>

<svelte:window onkeydown={onWindowKey} bind:innerWidth={windowWidth} />

<!-- Esc anywhere in the chat stops a working turn; the controls inside handle their own keys. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="flex min-h-0 flex-1 flex-col" bind:this={root} {onkeydown} {onfocusin}>
  {#if chat}
    <ChatHeader
      bind:this={headerView}
      {chat}
      {readOnly}
      onWake={wakeSupported && !heldBack && !fromQueue && !movedTo ? wakeChat : undefined}
      activityOpen={activityShown}
      {teamMode}
      onToggleActivity={toggleActivity}
      tasksOpen={tasksShown}
      {tasksLeft}
      onToggleTasks={chat.loaded ? toggleTasks : undefined}
      filesOpen={filesShown}
      onToggleFiles={chat.loaded && !removed ? toggleFiles : undefined}
      gitOpen={gitShown}
      onToggleGit={chat.loaded && !removed ? toggleGit : undefined}
      gitNote={gitSupported ? undefined : gitUnsupportedText(machineName)}
      processesOpen={processesShown}
      onToggleProcesses={chat.loaded && !removed ? toggleProcesses : undefined}
      processesNote={processesOff ? processesUnsupportedText(machineName) : undefined}
      processesButton={processesAny}
      {processesRunning}
      viewMode={chats.viewOf(sessionId)}
      onViewModeChange={(mode) => chats.setView(sessionId, mode)}
      onOpenMcp={mcpOn ? () => (mcpOpen = true) : undefined}
    />
  {/if}
  {#if inGroup && supportsChatThreads(entry)}
    {#if parent}
      <div class="bg-muted/30 flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs">
        <GitBranchIcon aria-hidden="true" class="size-3.5 shrink-0" />
        <button
          type="button"
          class="hover:underline min-w-0 truncate font-medium"
          onclick={() => parent && backToCoordinator(parent.coordinatorId)}
        >
          In {parent.title}
        </button>
        {#if child?.branch}<span
            class="text-muted-foreground min-w-0 truncate font-mono"
            title={child.branch}>{child.branch}</span
          >{/if}
        {#if child && !readOnly}
          <button
            type="button"
            class="ml-auto shrink-0 rounded border px-2 py-1 hover:bg-muted"
            onclick={() => (reviewing = true)}>Review</button
          >
          {#if reviewing}<ThreadReview
              item={child}
              api={scope.api}
              onClose={() => (reviewing = false)}
            />{/if}
        {/if}
        <span class="text-muted-foreground ml-auto hidden sm:block"
          >Moving, switching agents and teams are unavailable with threads.</span
        >
      </div>
    {:else if children}
      <ThreadOverview
        coordinatorKey={chatKey(ref)}
        items={children}
        online={!readOnly && entry?.status === 'on'}
        panelOpen={threadsShown}
        onToggle={() => toggleSide('threads')}
        onOpen={openThread}
      />
    {/if}
  {/if}
  {#if forkError}
    <div class="bg-destructive/10 text-destructive shrink-0 px-4 py-1 text-xs" role="alert">
      {forkError}
    </div>
  {/if}
  {#if coordinatorWorkspace}
    <!-- The coordinator's row stays available while this conversation uses
         the child's own header, composer, files and working directory. -->
    <ChatTabRow workspace={coordinatorWorkspace ?? workspace} panelId={tabPanelId} />
  {:else if isPhone && !removed && workspace.tabs.length > 1}
    <!-- The phone: one row of every tab, one tab at a time (no groups). -->
    <ChatTabRow {workspace} panelId={tabPanelId} />
  {/if}
  <!-- A file or diff tab's view (one pane side by side). -->
  {#snippet tabContent(t: WorkspaceTab)}
    {#if t.kind === 'file'}
      {@const doc = workspace.doc(t.id)}
      {#if doc}
        {@const path = t.path}
        {@const id = t.id}
        <FileTab
          {doc}
          {machineName}
          openLocal={openLocal ? () => openLocal(path) : undefined}
          onClose={() => void workspace.close(id)}
          focused={() => !tabs.inUnfocusedPane(ref) && workspace.active === id}
          onAddToChat={readOnly ? undefined : (s) => void addToChat(s)}
          onDefinition={isPhone ? undefined : goToDefinition}
          {runner}
          onBack={goBack}
          onForward={goForward}
        />
      {/if}
    {:else if t.kind === 'diff'}
      {@const diff = workspace.diff(t.id)}
      {#if diff}
        <DiffTab
          doc={diff}
          {machineName}
          onOpenFile={(path) => openTab({ kind: 'file', path })}
          onAddToChat={readOnly ? undefined : (s) => void addToChat(s)}
        />
      {/if}
    {:else if t.kind === 'process'}
      <ProcessTab
        {scope}
        {sessionId}
        tab={t}
        {machineName}
        local={opensLocally(machines, scope.machineId)}
        onAddToChat={(s) => {
          if (!readOnly) void addToChat(s);
        }}
      />
    {/if}
  {/snippet}
  <!-- The chat itself: its messages and composer (the chat tab's view). -->
  {#snippet chatContent()}
    {#if chat?.error && !chat.loaded}
      <div class="flex min-h-0 flex-1 items-center justify-center p-6">
        <p class="text-destructive text-sm" role="alert">
          Could not open this chat: {chat.error}
        </p>
      </div>
    {:else if !chat?.loaded}
      <div class="flex min-h-0 flex-1 items-center justify-center p-6">
        <p class="text-muted-foreground text-sm" role="status">Loading…</p>
      </div>
    {:else}
      {#if chat.error}
        <div class="bg-destructive/10 text-destructive shrink-0 px-4 py-1 text-xs" role="alert">
          {chat.error}
        </div>
      {/if}
      {#if fromQueue}
        <!-- A first message that failed says why in its row below, with Retry. -->
        {#if firstWaiting?.state !== 'failed'}
          <div class="mx-auto w-full max-w-4xl shrink-0 px-4 pt-2 text-xs">
            <p class="bg-muted/60 rounded-md border px-3 py-1.5" role="status">
              Starting {machineName}…
            </p>
          </div>
        {/if}
      {:else if copiedAt !== null}
        <div class="mx-auto w-full max-w-4xl shrink-0 space-y-1 px-4 pt-2 text-xs">
          <p class="bg-muted/60 rounded-md border px-3 py-1.5" role="status">
            {awayAs}: showing its last few messages, from {agoText(copiedAt, copyNow)}.
          </p>
          <p class="text-muted-foreground px-1">… earlier messages are on {machineName}</p>
        </div>
      {:else if machineAway}
        <div class="mx-auto w-full max-w-4xl shrink-0 px-4 pt-2 text-xs">
          <p class="bg-muted/60 rounded-md border px-3 py-1.5" role="status">
            {awayAs}: showing the chat as it was
          </p>
        </div>
      {/if}
      {#if fromQueue}
        <!-- Its first message waits below, with what happens next. -->
        <div class="min-h-0 flex-1"></div>
      {:else if timelineShown}
        <TimelineView
          {sessionId}
          threads={children}
          threadApi={scope.api}
          onOpenThread={openThread}
          revision={chat.seq + (chat.peer?.seq ?? 0)}
          load={() => chats.timeline(sessionId)}
          detail={(blockId, offset) => chats.timelineDetail(sessionId, blockId, offset)}
          onLeave={(id) => chats.timelineClose(id)}
        />
      {:else if chat.conversationItems.length === 0 && !shellBlock && !working}
        <div class="text-muted-foreground flex min-h-0 flex-1 items-center justify-center text-sm">
          No messages yet.
        </div>
      {:else}
        <!-- Chat and Turns are separate lists, each with its own remembered geometry. -->
        {#key conciseShown}
          <MessageList
            concise={conciseShown}
            bind:this={list}
            items={chat.conversationItems}
            coordinatorTask={!!parent}
            providers={chat.providers}
            {agentName}
            teamQueue={!!team?.status.queued?.length}
            queued={queuedMessages}
            onWithdraw={readOnly ? undefined : removeQueued}
            hasMore={chat.moreTurns}
            loadingOlder={chat.loadingOlder || !!chat.peer?.loadingOlder}
            onLoadOlder={() => void chats.loadOlder(sessionId)}
            historyBytes={chat.historyBytes}
            whole={chat.whole ?? chat.peer?.whole ?? null}
            onLoadWhole={() => void chats.loadWhole(sessionId)}
            onStopWhole={() => chats.stopWhole(sessionId)}
            onFork={forkOn ? fork : undefined}
            {canFork}
            onSignIn={signInOn ? () => (signInOpen = true) : undefined}
            requests={readOnly ? undefined : requests}
            requestsDocked={!readOnly}
            dockedId={docked?.requestId}
            tasks={machineAway ? [] : chat.conversationTasks}
            checklist={chat.checklist}
            {working}
            memory={conciseShown ? chat.conciseView : chat.view}
            stickRequests={chat.stickRequests}
            shell={shellBlock}
          />
        {/key}
      {/if}

      {#if removed}
        <p role="status" class="text-muted-foreground p-4 text-sm">
          This thread’s worktree was removed. You can still read the chat.{child?.branchKept
            ? ' The branch was kept at archive.'
            : ''}
        </p>
      {:else if movedTo}
        <div class="mx-auto w-full max-w-4xl shrink-0 px-4 pt-1 pb-3">
          <div
            class="bg-muted/60 flex items-center gap-2 rounded-md border px-3 py-2 text-xs"
            role="status"
            aria-label="Moved to {movedTo.name}"
          >
            <ArrowRightLeftIcon class="size-4 shrink-0" aria-hidden="true" />
            <span class="flex-1"
              ><span class="font-medium">Moved to {movedTo.name}</span> — this copy is read-only.</span
            >
            <button
              type="button"
              class="font-medium underline-offset-2 hover:underline"
              onclick={() => tabs.openTab({ machineId: movedTo.machineId, sessionId })}
              >Open it on {movedTo.name}</button
            >
          </div>
        </div>
      {:else}
        <!-- On a short screen the team controls and notices can push a waiting
             request offscreen. Put it first and let the whole footer scroll. -->
        <div
          class={cn(
            'mx-auto w-full max-w-4xl shrink-0 px-4 pt-1 pb-3',
            isPhone && docked
              ? 'grid max-h-[min(100%,60vh)] grid-cols-[minmax(0,1fr)] gap-1.5 overflow-y-auto'
              : 'space-y-1.5',
          )}
        >
          {#if pendingNote}
            <div
              class="border-destructive/40 bg-destructive/5 flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs"
              role="alert"
              aria-label="{agentName}'s first note didn't send"
            >
              <p class="text-destructive min-w-0 flex-1">
                {agentName}'s first note on {machineName} didn't send: {pendingNote.problem}
              </p>
              <button
                type="button"
                class="bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center rounded border px-2 disabled:opacity-50"
                disabled={noteSending}
                onclick={() => void sendNoteAgain()}>Send again</button
              >
            </div>
          {/if}
          {#if pendingMark}
            <div
              class="flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs"
              role="alert"
              aria-label="The old copy is still shown"
            >
              <p class="min-w-0 flex-1" title={pendingMark.problem ?? undefined}>
                The old copy on {machineNameOf(machines, pendingMark.source)} is still shown
              </p>
              <button
                type="button"
                class="bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center rounded border px-2 disabled:opacity-50"
                disabled={marking}
                onclick={() => void retryMark()}>Retry</button
              >
            </div>
          {/if}
          {#if moveNoticeText}
            <div
              class="flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs"
              role="status"
              aria-label="About the move"
            >
              <p class="min-w-0 flex-1">{moveNoticeText}</p>
              <button
                type="button"
                class="hover:bg-muted inline-flex size-6 shrink-0 items-center justify-center rounded"
                aria-label="Dismiss"
                onclick={() => appInteraction.dismissMoveNotice(ref)}
                ><XIcon class="size-3.5" aria-hidden="true" /></button
              >
            </div>
          {/if}
          {#if setupItem && setupItem.kind === 'system' && setupItem.id !== dismissedSetup}
            <SetupScreen
              kind="update"
              problem={setupItem.text}
              compact
              onDismiss={() => (dismissedSetup = setupItem.id)}
            />
          {/if}
          {#if agentName === 'Codex' && chat.ownedLive && chat.status === 'idle' && chat.header.permissionMode === 'plan'}
            <div
              class="bg-muted flex items-center justify-between gap-2 rounded-md px-3 py-2 text-xs"
              role="note"
            >
              <span>Plan mode. Review the plan before allowing edits.</span>
              <button
                type="button"
                class="font-medium underline"
                disabled={implementingPlan}
                onclick={() => void implementPlan()}>Implement plan</button
              >
            </div>
          {/if}
          {#if pending.length > 0 && readOnly}
            <!-- Its process ended with the machine: the answer goes out as a message. -->
            <div
              class="flex items-center gap-2 rounded-md bg-amber-500/10 px-3 py-1 text-xs text-amber-900 dark:text-amber-200"
              role="status"
            >
              <HandIcon class="size-4 shrink-0" aria-hidden="true" />
              <span class="flex-1"
                >{agentName} asked this before {machineName} went off. Type your answer below; it's sent
                as your next message.</span
              >
            </div>
          {/if}
          {#if blocked}
            <div
              class="border-destructive/40 bg-destructive/5 rounded-md border px-3 py-2 text-xs"
              role="alert"
            >
              <div class="flex items-start gap-2">
                <p class="text-destructive min-w-0 flex-1">
                  <span class="font-medium">This chat can't be continued here.</span>
                  {blocked.reason}
                </p>
                <button
                  type="button"
                  class="text-muted-foreground hover:text-foreground shrink-0"
                  aria-label="Dismiss"
                  onclick={() => (blocked = null)}
                  ><XIcon class="size-4" aria-hidden="true" /></button
                >
              </div>
              <div class="mt-1.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  class="bg-background hover:bg-muted inline-flex h-6 items-center gap-1 rounded border px-2"
                  onclick={() => void copyResume()}
                >
                  {#if blocked.copied}<CheckIcon class="size-3.5" aria-hidden="true" />{/if}
                  Copy resume command
                </button>
                {#if blocked.canStop}
                  <button
                    type="button"
                    class="bg-background hover:bg-muted inline-flex h-6 items-center gap-1 rounded border px-2"
                    onclick={endHolder}
                  >
                    End the process
                  </button>
                {/if}
                {#if blocked.command}
                  <code class="bg-muted rounded px-1.5 py-0.5 font-mono">{blocked.command}</code>
                {/if}
              </div>
            </div>
          {/if}
          {#if mcpBanner}
            <div
              class="flex items-center gap-2 rounded-md bg-amber-500/10 px-3 py-1 text-xs text-amber-900 dark:text-amber-200"
              role="status"
              aria-label="MCP server not approved"
            >
              <ServerIcon class="size-4 shrink-0" aria-hidden="true" />
              <span class="min-w-0 flex-1">{mcpBannerText}</span>
              <button
                type="button"
                class="font-medium underline-offset-2 hover:underline"
                onclick={() => void approveWaiting()}>Approve</button
              >
              <button
                type="button"
                class="font-medium underline-offset-2 hover:underline"
                onclick={() => (mcpOpen = true)}>MCP servers…</button
              >
              <button
                type="button"
                class="hover:bg-muted inline-flex size-5 shrink-0 items-center justify-center rounded"
                aria-label="Dismiss"
                onclick={() => (mcpDismissed[sessionId] = mcpWaiting.join('\n'))}
                ><XIcon class="size-3.5" aria-hidden="true" /></button
              >
            </div>
          {/if}
          <LimitNotice {sessionId} />
          <ScheduledSends
            {sessionId}
            editingId={editingSend?.id}
            onEdit={(s) => void startEdit(s)}
          />
          {#each waiting as w (w.id)}
            <div
              class="space-y-1 rounded-md border px-3 py-1.5 text-xs"
              role="group"
              aria-label="Waiting for {machineName}"
              data-away-item
            >
              {#if w.text}
                <p class="text-sm break-words whitespace-pre-wrap">{messagePreview(w.text)}</p>
              {/if}
              {#if w.imageCount > 0}
                <p class="text-muted-foreground">{imageCountText(w.imageCount)}</p>
              {/if}
              <div class="flex items-center gap-2">
                <p
                  class={w.state === 'failed'
                    ? 'text-destructive min-w-0 flex-1'
                    : 'text-muted-foreground min-w-0 flex-1'}
                >
                  {waitingLine(w)}
                </p>
                {#if w.state === 'failed'}
                  <button
                    type="button"
                    class="bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center rounded border px-2"
                    onclick={retryWaiting}>Retry</button
                  >
                {/if}
                {#if w.state !== 'sending'}
                  <button
                    type="button"
                    class="bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center rounded border px-2"
                    onclick={() => void cancelWaiting(w)}>Cancel</button
                  >
                {/if}
              </div>
            </div>
          {/each}
          {#if teamAvailable && !timelineShown && !conciseShown}
            {#if team && claude && codex && (settings.agentTeam || teamRunning)}
              <TeamControls
                bind:expanded={teamSettingsOpen}
                {readOnly}
                choices={entry?.info?.capabilities.includes(TEAM_CHOICES_CAPABILITY) === true}
                smart={entry?.info?.capabilities.includes(SMART_TEAM_CAPABILITY) === true}
                goals={teamGoals}
                {team}
                {claude}
                {codex}
                active={runtimeOfChat(sessionId)}
                enabled={settings.agentTeam}
                locked={checkingResume || sendingMessage || confirmOpen || editing !== undefined}
                stop={(agent) => void team?.stop(scope.api, sessionId, agent)}
              />
            {:else if settings.agentTeam && !pair && !chat.summary?.external && chat.summary?.cwd}
              <button
                type="button"
                class="text-muted-foreground hover:text-foreground text-xs underline underline-offset-2"
                onclick={() => headerView?.switchAgent()}
              >
                Pair Claude and Codex by switching agents
              </button>
            {/if}
          {/if}
          {#if sendError}
            <p class="text-destructive text-xs" role="alert">{sendError}</p>
          {/if}
          {#if checkingResume || sendingMessage}
            <p class="text-muted-foreground text-xs" role="status">
              {checkingResume ? 'Connecting to' : 'Sending to'}
              {teamSelected ? 'the team' : agentName}…
            </p>
          {/if}
          {#if machineAway && queueRefusal}
            <p class="text-xs text-amber-900 dark:text-amber-200" role="status">
              {queueRefusal}
            </p>
          {/if}
          {#if docked}
            <!-- The waiting request takes the composer's place, as in the terminal. -->
            <div
              class={isPhone ? 'order-first' : 'max-h-[60vh] overflow-y-auto'}
              data-docked-request
            >
              {#if pending.length > 1}
                <p class="text-muted-foreground mb-1 px-1 text-xs">
                  1 of {pending.length} requests
                </p>
              {/if}
              <!-- A fresh card per request: nothing of the previous one's state carries over. -->
              {#if pair}
                <p class="text-muted-foreground mb-1 text-xs">
                  {agentNameOf(runtimeOfChat(requestOwner))} needs your answer
                </p>
              {/if}
              {#key requestOwner + '/' + docked.requestId}
                <RequestCard item={docked} docked />
              {/key}
              {#if stoppable && !teamRunning}
                <!-- The turn runs on while a request waits: Stop stays in reach (Esc too). -->
                <div class="mt-1.5 flex justify-end">
                  <button
                    type="button"
                    class="hover:bg-muted flex h-7 items-center gap-1 rounded-md border px-2 text-xs"
                    title="Stop {agentName} · {formatCombos(shortcut('composer-stop').combos).join(
                      ' or ',
                    )}"
                    aria-keyshortcuts={ariaKeyShortcuts(shortcut('composer-stop').combos)}
                    onclick={interrupt}
                  >
                    <SquareIcon class="size-3.5 fill-current" aria-hidden="true" /> Stop
                  </button>
                </div>
              {/if}
            </div>
          {/if}
          <!-- Hidden, not removed, while a request waits: the draft stays as typed. -->
          <div class="contents" hidden={docked !== undefined || timelineShown || conciseShown}>
            <Composer
              bind:this={composer}
              bind:editorElement={composerBox}
              draftKey={chat?.summary?.agentPair?.firstId ?? sessionId}
              cwd={chat.summary?.cwd ?? ''}
              commandScope={{ sessionId }}
              yapModel={chat.header.model}
              {agentName}
              teamMentions={teamSelected}
              teamGoals={teamSelected && teamGoals}
              placeholder={teamSelected ? 'Message the team…' : `Message ${agentName}...`}
              working={teamSelected ? teamBusy : working && !teamRunning}
              queued={queuedMessages.length}
              suggestion={!teamSelected && chat.status === 'idle' ? chat.promptSuggestion : null}
              onDismissSuggestion={chat.dismissSuggestion}
              onSubmit={submit}
              onInterrupt={teamRunning || !working ? undefined : interrupt}
              onClearGoal={working && canClearGoal ? clearGoal : undefined}
              onRecall={recallQueued}
              onRecallPrevious={recallPrevious}
              {onControl}
              onCommand={commandsOn ? runCommand : undefined}
              {commandLabel}
              onSchedule={machineAway || heldBack || teamSelected || teamRunning
                ? undefined
                : schedule}
              {resetAt}
              limited={refusal !== undefined}
              {editing}
              autofocus={focusComposer}
              disabled={timelineShown ||
                conciseShown ||
                (teamRunning && (!teamSelected || team?.stopping === true)) ||
                (teamSelected && !teamAvailable) ||
                (machineAway && queueRefusal !== null)}
              {cacheNotice}
            />
          </div>
        </div>
      {/if}
    {/if}
  {/snippet}
  <div
    class="relative flex min-h-0 flex-1"
    data-chat-body
    bind:clientWidth={bodyWidth}
    style:--side-panel-w="{panelWidth}px"
  >
    {#if laidOut}
      <!-- The chat's own tabs in groups; the side panel stays right of them all. -->
      <LayoutView layout={workspace.layout} {drag} label="Resize groups">
        {#snippet group(g)}
          {@const focused = g.id === workspace.layout.focused}
          {@const t = g.tabs.find((x) => x.id === g.active)}
          <GroupView
            id={g.id}
            {drag}
            {focused}
            focusTick={workspace.layout.focusTick}
            onFocus={() => workspace.layout.focus(g.id)}
          >
            {#snippet tabRow()}
              <ChatTabRow
                {workspace}
                groupId={g.id}
                {drag}
                panelId={panelOf(g)}
                onOpenLocal={openLocal ? (path) => void openLocal(path).catch(() => {}) : undefined}
              />
            {/snippet}
            {#if t}
              <div
                role="tabpanel"
                id={panelOf(g)}
                aria-label={tabPanelLabel(t)}
                tabindex="-1"
                data-focused={(grouped && focused) || undefined}
                class="relative flex min-h-0 min-w-0 flex-1 flex-col outline-none"
              >
                {#if t.kind === 'chat'}
                  <!-- The chat itself moves in here (see `chatHost`). -->
                  <div class="contents" use:chatPane></div>
                {:else}
                  {#key t.id}
                    {@render tabContent(t)}
                  {/key}
                {/if}
              </div>
            {/if}
          </GroupView>
        {/snippet}
      </LayoutView>
    {:else if !chatTabShown}
      <div
        class="flex min-h-0 min-w-0 flex-1 flex-col"
        id={tabPanelId}
        role="tabpanel"
        aria-label={tabPanelLabel(activeTab)}
      >
        {#key activeTab.id}
          {@render tabContent(activeTab)}
        {/key}
      </div>
    {/if}
    <!--
      The chat itself, made once and never again while this view lives: behind
      a file tab it is hidden here; side by side its element moves into its
      group and back. Its scroll, draft, focus and undo keep throughout.
    -->
    <div class="contents" bind:this={chatHome}>
      <div
        bind:this={chatHost}
        class={cn('flex min-h-0 min-w-0 flex-1 flex-col', chatHidden && 'hidden')}
        id={!laidOut && chatTabShown ? tabPanelId : undefined}
        role={!laidOut && workspace.tabs.length > 1 ? 'tabpanel' : undefined}
        aria-label={!laidOut && workspace.tabs.length > 1 ? 'Chat' : undefined}
      >
        {@render chatContent()}
      </div>
    </div>
    {#if chat && sidePanel}
      {#if overlay && !(isPhone && (filesShown || gitShown || processesShown || tasksShown || threadsShown))}
        <!-- Clicking beside the drawer closes it; Esc and its close button do too. -->
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div
          class="absolute inset-0 z-20 bg-black/20"
          data-activity-scrim
          aria-hidden="true"
          onclick={() => void closeDrawer()}
        ></div>
      {/if}
      {#if !isPhone}
        <Resizable
          label="Resize the side panel"
          side="right"
          width={panelWidth}
          min={SIDE_PANEL_MIN_PX}
          max={sidePanelMax(panelRoom)}
          initial={sidePanelDefault(settings.scale)}
          class="absolute inset-y-0 right-[calc(var(--side-panel-w)-4px)] z-40 mx-0"
          onChange={settings.setSidePanelWidth}
          onReset={() => settings.setSidePanelWidth(null)}
        />
      {/if}
      {#if filesShown}
        <FilesPanel
          {workspace}
          {chat}
          {cwd}
          supported={filesSupported}
          manageable={filesManageable}
          machine={entry?.info ?? undefined}
          onReveal={revealLocal}
          away={machineAway}
          {machineName}
          overlay={overlay && !isPhone}
          sheet={isPhone}
          bind:element={drawer}
          onOpen={openTab}
          onClose={toggleFiles}
        />
      {:else if gitShown}
        <GitPanel
          chatKey={chatKey(ref)}
          api={machineAway ? null : scope.api}
          {machineName}
          machine={entry?.info ?? undefined}
          {cwd}
          working={chat.status === 'working'}
          {agentName}
          overlay={overlay && !isPhone}
          sheet={isPhone}
          bind:element={drawer}
          items={chat.conversationItems}
          onReview={!readOnly && !movedTo && !editing && !docked && !teamRunning && composer
            ? (url) => void reviewPr(url)
            : undefined}
          onOpenDiff={openGitDiff}
          onClose={toggleGit}
        />
      {:else if processesShown}
        <ProcessesPanel
          {scope}
          {sessionId}
          {machineName}
          away={machineAway}
          supported={processesSupported}
          overlay={overlay && !isPhone}
          sheet={isPhone}
          bind:element={drawer}
          onOpenRun={openTab}
          onClose={toggleProcesses}
        />
      {:else if threadsShown}
        <ThreadsPanel
          coordinatorId={sessionId}
          overlay={overlay && !isPhone}
          sheet={isPhone}
          bind:element={drawer}
          onOpen={openThread}
          onClose={() => toggleSide('threads')}
        />
      {:else if tasksShown}
        <TasksPanel
          checklist={chat.checklist}
          {agentName}
          offer={todoOffer}
          overlay={overlay && !isPhone}
          sheet={isPhone}
          bind:element={drawer}
          onClose={toggleTasks}
        />
      {:else}
        <ActivityPanel
          {chat}
          {overlay}
          bind:element={drawer}
          onClose={toggleActivity}
          onShowAgent={showAgent}
        />
      {/if}
    {/if}
  </div>
</div>

{#if picking}
  <FilePicker
    items={picking.items}
    title={picking.title}
    more={picking.more}
    onPick={(item) => {
      const open = picking?.open;
      picking = null;
      open?.(item);
    }}
    onCancel={() => (picking = null)}
  />
{/if}

{#if mcp}
  <McpServersDialog
    bind:open={mcpOpen}
    {mcp}
    live={chat?.ownedLive === true}
    canConfigure={supportsMcpConfig(entry)}
    remote={!entry?.local}
    {machineName}
    onWake={async () => {
      await wakeChat();
    }}
  />
{/if}

{#if inventory?.sessionId === sessionId}
  <CodexCatalog
    {sessionId}
    kind={inventory.kind}
    {machineName}
    onClose={() => (inventory = undefined)}
  />
{/if}

{#if codexAction && entry}
  <AccountDialog.Root
    open
    onOpenChange={(open) => {
      if (!open) codexAction = undefined;
    }}
  >
    <AccountDialog.Content class="max-h-[85dvh] sm:max-w-md">
      {#snippet fixedHeader()}
        <AccountDialog.Header class="pr-10">
          <AccountDialog.Title>Codex account</AccountDialog.Title>
          <AccountDialog.Description
            >Manage the saved login on {machineName}.</AccountDialog.Description
          >
        </AccountDialog.Header>
      {/snippet}
      <CodexAccountPanel machine={entry} action={codexAction} />
    </AccountDialog.Content>
  </AccountDialog.Root>
{/if}

{#if signInOn}
  <ClaudeSignInDialog
    bind:open={signInOpen}
    machineId={scope.machineId}
    {machineName}
    sessionId={signInSession}
  />
  <ConfirmDialog
    bind:open={signOutOpen}
    title={`Sign out of Claude on ${machineName}?`}
    description={`Chats on ${machineName} can't answer until you sign in again with /login.`}
    confirmLabel="Sign out"
    destructive
    onConfirm={signOutNow}
  />
{/if}

<ConfirmDialog
  bind:open={confirmEndHolder}
  title={END_OTHER_TITLE}
  description={END_OTHER_DESCRIPTION}
  confirmLabel="End process"
  onConfirm={endHolderNow}
/>

<ConfirmDialog
  bind:open={confirmOpen}
  title="Continue this chat here?"
  description={confirmText}
  confirmLabel="Continue here"
  onConfirm={confirmResume}
/>
