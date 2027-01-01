<script lang="ts">
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import { untrack } from 'svelte';
  import ProviderIcon from '#lib/components/layout/ProviderIcon.svelte';
  import { AGENT_SWITCH_CAPABILITY, PERMISSION_MODE_OPTIONS } from '@threadgarden/protocol';
  import ActivityIcon from '@lucide/svelte/icons/activity';
  import ArrowRightLeftIcon from '@lucide/svelte/icons/arrow-right-left';
  import ArchiveIcon from '@lucide/svelte/icons/archive';
  import CheckIcon from '@lucide/svelte/icons/check';
  import CirclePlayIcon from '@lucide/svelte/icons/circle-play';
  import CircleStopIcon from '@lucide/svelte/icons/circle-stop';
  import EllipsisIcon from '@lucide/svelte/icons/ellipsis';
  import FolderTreeIcon from '@lucide/svelte/icons/folder-tree';
  import GitBranchIcon from '@lucide/svelte/icons/git-branch';
  import InboxIcon from '@lucide/svelte/icons/inbox';
  import InfoIcon from '@lucide/svelte/icons/info';
  import ListChecksIcon from '@lucide/svelte/icons/list-checks';
  import PauseIcon from '@lucide/svelte/icons/pause';
  import PencilIcon from '@lucide/svelte/icons/pencil';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import PowerIcon from '@lucide/svelte/icons/power';
  import ServerIcon from '@lucide/svelte/icons/server';
  import TerminalIcon from '@lucide/svelte/icons/terminal';
  import WorkflowIcon from '@lucide/svelte/icons/workflow';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import BypassPermissionsDialog from '#lib/components/BypassPermissionsDialog.svelte';
  import RenameDialog from '#lib/components/layout/RenameDialog.svelte';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
  import { formatHoldUntil } from '#lib/format/hold.js';
  import { fullTime } from '#lib/format/time.js';
  import { baseName, rawStatus, shownStatus } from '#lib/components/layout/chat-info.js';
  import { modelChoices, withCurrent } from './model-choices.js';
  import { agentNameOf, modelsByRuntime, runtimeOfChat } from '#lib/runtime.js';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import ProjectIcon from '#lib/components/layout/ProjectIcon.svelte';
  import StatusIcon from '#lib/components/layout/StatusIcon.svelte';
  import { copyText, isPhone } from '#lib/native.js';
  import { supportsContinuation, supportsMove, supportsTitleSuggest } from '#lib/projects.js';
  import { ariaKeyShortcuts, isChatRenameKey, shortcut } from '#lib/shortcuts.js';
  import { taskRunning, type ChatState, type ChatViewMode } from '#lib/state/chats.svelte.js';
  import { useApp, useScope } from '#lib/state/context.js';
  import { newChatSessionId } from '#lib/state/refs.js';
  import { machineNameOf } from '#lib/state/machines.svelte.js';
  import { END_OTHER_DESCRIPTION, END_OTHER_TITLE } from './end-other';
  import { endSessionWarning } from './end-session';
  import { estimateText, estimateTitle, tokens, usd } from './format';
  import RunningTaskList from './RunningTaskList.svelte';
  import ThreadAutoStart from './ThreadAutoStart.svelte';

  /**
   * Title row plus the chat's controls (spec §6.4): model, effort and permission
   * mode pickers, context usage (a running chat's,
   * else the history's: a bar when the window's size is known, the tokens alone
   * when not), the session cost for a chat on an API key or the estimated cost
   * for any other (on the phone: in the menu), auth, Claude Code version, End
   * session and Copy resume command. A chat running outside
   * Threadgarden gets Stop when Claude Code's background service runs it, and End
   * the process beside its note when another Claude Code process (a terminal,
   * an editor's agent) holds it. The Activity button
   * shows or hides the Activity panel (Ctrl/Cmd+., handled by ChatView), the
   * Tasks button the agent's to-do list (Ctrl/Cmd+Shift+T, with a count of
   * what is left while it is hidden); the
   * Processes button shows when the chat's folder has something to run, with
   * a dot while one runs and the panel is hidden (the menu always has it). The
   * "Chat state" menu moves the chat between Active, On hold and Archived; an
   * on-hold chat shows until when and its note (v1.2 §3). With more than one
   * machine it also offers Move to… (move-chat §3), except on a moved-away copy
   * or when the chat's own machine's service can't move chats.
   *
   * On the desktop the rows never overflow: the title truncates first, the
   * machine and project at a share of the row, beside the fixed buttons; the controls row
   * wraps onto a second line when the pane is narrow, where it also drops the
   * auth label and the version (a container query on the header's width),
   * whose text an info icon then carries.
   */
  let {
    chat,
    readOnly = false,
    teamMode = false,
    activityOpen = false,
    onToggleActivity,
    tasksOpen = false,
    tasksLeft = 0,
    onToggleTasks,
    filesOpen = false,
    onToggleFiles,
    gitOpen = false,
    onToggleGit,
    gitNote,
    processesOpen = false,
    onToggleProcesses,
    processesNote,
    processesButton = false,
    processesRunning = false,
    viewMode = 'conversation',
    onViewModeChange,
    onOpenMcp,
    onWake,
  }: {
    chat: ChatState;
    /**
     * Nothing runs the chat here and now (its machine is away): no live
     * controls, and a status it had as working shows as idle.
     */
    readOnly?: boolean;
    /** The Activity panel is shown. */
    teamMode?: boolean;
    activityOpen?: boolean;
    onToggleActivity?: () => void;
    tasksOpen?: boolean;
    /** The agent's to-do entries not done yet (the Tasks button's count while its panel is hidden). */
    tasksLeft?: number;
    onToggleTasks?: () => void;
    /** The Files panel is shown (in the Activity panel's place). */
    filesOpen?: boolean;
    onToggleFiles?: () => void;
    /** The Git panel is shown (in their place). */
    gitOpen?: boolean;
    onToggleGit?: () => void;
    /** Why Git is off on the chat's machine ("Update Threadgarden on ‹machine› for Git."). */
    gitNote?: string;
    /** The Processes panel is shown (in their place). */
    processesOpen?: boolean;
    onToggleProcesses?: () => void;
    /** Why Processes is off ("Update Threadgarden on ‹machine› for Processes."). */
    processesNote?: string;
    /** The header has the Processes button: the folder has something to run, saved or running. */
    processesButton?: boolean;
    /** A process of the chat's folder runs (a dot on the button while the panel is hidden). */
    processesRunning?: boolean;
    viewMode?: ChatViewMode;
    onViewModeChange?: (mode: ChatViewMode) => void;
    /** Opens the MCP servers dialog (Claude chats on a machine that manages them). */
    onOpenMcp?: () => void;
    onWake?: () => Promise<boolean>;
  } = $props();

  const VIEW_MODES: readonly ChatViewMode[] = ['conversation', 'concise', 'timeline'];
  const { machines, interaction, agents, tabs } = useApp();
  /** The chat's machine: its chat, project and bucket stores. */
  const {
    chats,
    places,
    buckets,
    sessions,
    machineId,
    interaction: machineInteraction,
  } = useScope();
  /** With more than one machine, the header names the chat's machine. */
  const machineName = $derived(machines.several ? machineNameOf(machines, machineId) : null);

  const sessionId = $derived(chat.sessionId);
  const codex = $derived(runtimeOfChat(sessionId) === 'codex');
  const agent = $derived(agentNameOf(runtimeOfChat(sessionId)));
  /** Codex names bypass after what it does there: it never asks. */
  const PERMISSION_MODES = $derived(
    codex
      ? PERMISSION_MODE_OPTIONS.map((m) =>
          m.value === 'bypassPermissions' ? { ...m, label: "Don't ask permissions" } : m,
        )
      : PERMISSION_MODE_OPTIONS,
  );
  const header = $derived(chat.header);
  const summary = $derived(chat.summary);
  const removed = $derived(summary?.chatThread?.worktree === 'removed');
  let renaming = $state(false);
  export const openRename = (): void => {
    renaming = true;
  };
  const rename = async (id: string, title: string | null): Promise<void> => {
    await sessions.rename(id, title);
    void agents.refresh().catch(() => {});
  };
  /**
   * F2 renames the open chat, unless the chat list's cursor took it first (or a popup is open).
   * In groups, the focused group's chat (the active one).
   */
  const onWindowKey = (e: KeyboardEvent): void => {
    if (!summary || !isChatRenameKey(e)) return;
    if (tabs.inUnfocusedPane({ machineId, sessionId })) return;
    e.preventDefault();
    renaming = true;
  };
  /** Threadgarden's own process runs this chat: header controls and End session apply. */
  const live = $derived(!readOnly && chat.ownedLive);
  let autoStart = $state<ReturnType<typeof ThreadAutoStart>>();
  const threadStart = $derived(
    live &&
      chat.loaded &&
      !chat.resyncing &&
      !chat.movedTo &&
      !teamMode &&
      summary &&
      !summary.agentPair &&
      !summary.threadOf &&
      !summary.chatThread
      ? header.threadStart
      : undefined,
  );
  const external = $derived(!readOnly && chat.live ? (summary?.external ?? null) : null);
  /** Ruling R10: a machine that is away runs nothing. */
  const status = $derived(shownStatus(chat.status, readOnly));
  /** Run by Claude Code's background service: `claude stop <id>` can stop it. */
  const background = $derived(external?.kind === 'background' && !!external.shortId);
  /** Held by another Claude Code process that `external.stop` can end by its pid. */
  const holder = $derived(
    !!external &&
      external.kind !== 'background' &&
      external.pid !== undefined &&
      Number.isSafeInteger(external.pid) &&
      external.pid > 0,
  );
  const project = $derived(
    summary
      ? (places.projects.find((p) => p.projectId === summary.projectId)?.displayName ??
          baseName(summary.cwd))
      : '',
  );

  const canWake = $derived(
    !!onWake && !readOnly && !teamMode && !summary?.external && chat.status === 'paused',
  );
  let waking = $state(false);
  let modelsFailed = $state(false);
  const canChoose = $derived(!waking && (live || canWake));
  $effect(() => {
    if (!teamMode && (live ? !chat.modelsFromLive : canWake && chat.models === null)) {
      modelsFailed = false;
      void chats.loadModels(sessionId).catch(() => {
        modelsFailed = true;
      });
    }
  });

  const { shownModel, modelOptions, effortOptions, noEffortLabel, knownModel } = $derived(
    modelChoices(chat, codex),
  );
  const modeOptions = $derived(
    withCurrent(PERMISSION_MODES, header.permissionMode).map((option) =>
      option.value === 'custom' ? { ...option, label: 'Custom (Codex configuration)' } : option,
    ),
  );

  let error = $state<string | null>(null);
  /** Names on request: the chat's machine has a service that answers them (protocol 15). */
  const titleSuggest = $derived(
    !readOnly && !chat.movedTo && supportsTitleSuggest(machines.get(machineId)),
  );
  let regenerating = $state(false);
  /** Said for a few seconds when Regenerate name found no new name, so the click is seen. */
  let notice = $state<string | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const say = (text: string | null): void => {
    clearTimeout(noticeTimer);
    notice = text;
    if (text) noticeTimer = setTimeout(() => (notice = null), 5000);
  };
  $effect(() => () => clearTimeout(noticeTimer));
  const regenerateName = async (): Promise<void> => {
    if (regenerating || !titleSuggest) return;
    regenerating = true;
    error = null;
    say(null);
    try {
      const { changed } = await chats.regenerateTitle(sessionId, true);
      if (!changed) say('No new name came up; the name stays.');
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      regenerating = false;
    }
  };
  let confirmBypass = $state(false);
  let bypassSession: string | null = null;
  const changePermissionMode = (event: Event & { currentTarget: HTMLSelectElement }): void => {
    const current = header.permissionMode ?? 'default';
    if (event.currentTarget.value === 'bypassPermissions' && current !== 'bypassPermissions') {
      event.currentTarget.value = current;
      bypassSession = sessionId;
      confirmBypass = true;
      return;
    }
    void change(chats.setPermissionMode, () => header.permissionMode ?? 'default')(event);
  };

  const wake = async (): Promise<boolean> => {
    if (!canWake || !onWake || waking) return false;
    waking = true;
    error = null;
    try {
      return await onWake();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      waking = false;
    }
  };

  const change =
    (apply: (sessionId: string, value: string) => Promise<void>, current: () => string) =>
    async (e: Event & { currentTarget: HTMLSelectElement }): Promise<void> => {
      const select = e.currentTarget;
      const id = sessionId;
      const value = select.value;
      error = null;
      try {
        if (!live && !(await wake())) {
          select.value = current();
          return;
        }
        await apply(id, value);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        select.value = current();
      }
    };

  const usage = $derived.by(() => {
    const u = header.contextUsage;
    if (!u || !(u.max > 0)) return null;
    const pct = Math.min(100, Math.max(0, Math.round((u.used / u.max) * 100)));
    return { pct, text: `${tokens(u.used)} / ${tokens(u.max)} tokens (${pct}%)` };
  });

  /**
   * On an API key Claude Code's own figure shows instead, as what the chat did cost.
   * A team's is both agents together (`team`); each agent's is in the team controls.
   */
  const estimate = $derived.by(() => {
    if (header.auth?.kind === 'apiKey') return undefined;
    const both = summary?.teamUsage?.estimatedCost;
    if (both) return { ...both, team: true };
    return summary?.estimatedCost ? { ...summary.estimatedCost, team: false } : undefined;
  });

  let copied = $state(false);
  const copyResume = async (): Promise<void> => {
    error = null;
    try {
      await copyText(await chats.resumeCommand(sessionId));
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  };

  const nextAgent = $derived(codex ? 'Claude' : 'Codex');
  /**
   * Continue in Codex / Claude: the chat's own machine must offer it (protocol
   * 16); a chat that already continued shows its link instead (one agent per folder).
   */
  const canContinue = $derived(
    !summary?.threadOf &&
      !summary?.threads &&
      !readOnly &&
      !chat.movedTo &&
      chat.continuationLinks.to.length === 0 &&
      supportsContinuation(machines.get(machineId)),
  );
  const CODEX_MISSING = 'Install the Codex CLI and run codex login to use Codex here';
  /** Whether the chat's machine offers Codex in its folder, asked when the menu first opens. */
  let codexCheck = $state<{ cwd: string; offered: boolean } | null>(null);
  const codexMissing = $derived(
    !codex && !!summary && codexCheck?.cwd === summary.cwd && !codexCheck.offered,
  );
  const checkCodex = (open: boolean): void => {
    const cwd = summary?.cwd;
    if (!open || codex || !canContinue || !cwd || codexCheck?.cwd === cwd) return;
    machineInteraction
      .models(cwd)
      .then((list) => {
        codexCheck = { cwd, offered: modelsByRuntime(list).codex.length > 0 };
      })
      .catch(() => {});
  };
  let confirmContinue = $state(false);
  let continuation = $state<{ source: string; target: string; agent: string } | null>(null);
  const prepareContinuation = (): void => {
    if (!canContinue) return;
    // Kept until it worked: a retry after a lost answer reaches the same target, never a second one.
    chat.continuationTarget ??= newChatSessionId(codex ? undefined : 'codex:default');
    continuation = { source: sessionId, target: chat.continuationTarget, agent: nextAgent };
    confirmContinue = true;
  };
  const continueNow = async (): Promise<void> => {
    if (!continuation) return;
    const id = await chats.continueWith(continuation.source, continuation.target);
    tabs.openTab({ machineId, sessionId: id });
  };

  let confirmEnd = $state(false);
  /** Background agents and processes that ending the session stops with the process. */
  const runningTasks = $derived(chat.tasks.filter(taskRunning));
  const busy = $derived(status === 'working' || status === 'needsYou');
  const canSwitch = $derived(
    !summary?.threadOf &&
      !summary?.threads &&
      !readOnly &&
      !chat.movedTo &&
      !external &&
      summary?.cwd &&
      machines.get(machineId)?.info?.capabilities.includes(AGENT_SWITCH_CAPABILITY),
  );
  let confirmSwitch = $state(false);
  let switching = $state(false);
  let waitingToSwitch = $state(false);

  const switchNow = async (interrupt: boolean): Promise<void> => {
    switching = true;
    error = null;
    const source = sessionId;
    try {
      const target = await chats.switchAgent(source, interrupt);
      tabs.retarget({ machineId, sessionId: source }, { machineId, sessionId: target });
    } finally {
      switching = false;
    }
  };
  const switchWhenIdle = () => {
    switchNow(false).catch((err: unknown) => {
      error = err instanceof Error ? err.message : String(err);
    });
  };
  export const switchAgent = (): void => {
    if (!canSwitch || switching) return;
    if (waitingToSwitch) {
      waitingToSwitch = false;
      return;
    }
    if (!summary?.agentPair || busy) confirmSwitch = true;
    else switchWhenIdle();
  };
  $effect(() => {
    if (waitingToSwitch && !busy && canSwitch) {
      waitingToSwitch = false;
      untrack(switchWhenIdle);
    }
  });
  $effect(() => {
    const target = summary?.agentPair?.activeId;
    if (
      target &&
      target !== sessionId &&
      !readOnly &&
      !switching &&
      chat.peer?.summary?.agentPair?.activeId === target
    )
      untrack(() => tabs.retarget({ machineId, sessionId }, { machineId, sessionId: target }));
  });
  /** A `!` command that ending the session stops. */
  const command = $derived(
    chat.shell && chat.shell.state !== 'ended' ? chat.shell.command : undefined,
  );
  const endDescription = $derived(
    endSessionWarning({
      agentName: agent,
      busy,
      tasks: runningTasks.length,
      listed: true,
      loop: summary?.loop === true,
      command,
    }) ?? undefined,
  );
  const endNow = async (): Promise<void> => {
    await chats.end(sessionId);
  };
  const end = (): void => {
    if (endDescription !== undefined) {
      confirmEnd = true;
      return;
    }
    error = null;
    endNow().catch((err: unknown) => {
      error = err instanceof Error ? err.message : String(err);
    });
  };

  let confirmStop = $state(false);
  const stopNow = async (): Promise<void> => {
    await chats.stopExternal(sessionId);
  };

  let confirmEndOther = $state(false);
  const endOther = (): void => {
    confirmEndOther = true;
  };

  const bucket = $derived(summary?.bucket ?? 'active');
  /** Ticks once a minute while the chat is on hold ("until today 18:30" reads relative to now). */
  let now = $state(Date.now());
  $effect(() => {
    if (bucket !== 'onHold') return;
    now = Date.now();
    const t = setInterval(() => (now = Date.now()), 60_000);
    return () => clearInterval(t);
  });
  const moveTo = (to: 'active' | 'onHold' | 'archived'): void => {
    if (!summary) return;
    if (to === 'onHold') buckets.hold([summary]);
    else if (to === 'archived') void buckets.archive([summary]);
    else void buckets.activate([summary]);
  };

  /**
   * The phone's pickers say what each is ("Model: Default", "Mode: Default"):
   * they sit side by side with no label beside them.
   */
  const labelled = (what: string, label: string): string => (isPhone ? `${what}: ${label}` : label);

  /** The auth label and the versions, for a header too narrow to show them. */
  const narrowDetails = $derived(
    [
      header.auth?.label,
      header.claudeVersion ? `claude ${header.claudeVersion}` : undefined,
      header.runtimeVersion && header.runtime === 'codex'
        ? `codex ${header.runtimeVersion}`
        : undefined,
    ]
      .filter(Boolean)
      .join(' · '),
  );

  const selectClass = isPhone
    ? // Readable on the phone: a share of the row each, never squeezed to a letter.
      'bg-background hover:bg-muted min-w-[5.5rem] max-w-[9rem] flex-1 truncate rounded border px-1 text-xs disabled:cursor-not-allowed disabled:opacity-60'
    : 'bg-background hover:bg-muted h-6 max-w-40 min-w-0 truncate rounded border px-1 text-xs disabled:cursor-not-allowed disabled:opacity-60';
</script>

<svelte:window onkeydown={onWindowKey} />

{#snippet stateMenu()}
  {#if summary}
    <DropdownMenu.Root onOpenChange={checkCodex}>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="ghost"
            size="icon-xs"
            class="text-muted-foreground hover:text-foreground"
            aria-label="Chat state"
            title="Chat state: Active, On hold or Archived"
          >
            <EllipsisIcon />
          </Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="min-w-40">
        <DropdownMenu.Item
          class="py-1 text-xs"
          aria-keyshortcuts={isPhone ? undefined : ariaKeyShortcuts(shortcut('chat-rename').combos)}
          onSelect={openRename}
        >
          <PencilIcon /> Rename…
          {#if !isPhone}<ShortcutHint combos={shortcut('chat-rename').combos} />{/if}
        </DropdownMenu.Item>
        {#if titleSuggest}
          <DropdownMenu.Item
            class="py-1 text-xs"
            disabled={regenerating}
            aria-busy={regenerating}
            onSelect={() => void regenerateName()}
          >
            <RefreshCwIcon class={regenerating ? 'animate-spin' : undefined} />
            {regenerating ? 'Regenerating name...' : 'Regenerate name'}
          </DropdownMenu.Item>
        {/if}
        <DropdownMenu.Separator />
        <!-- The list's keys act on the chat list's cursor, so their hints say so; the phone has none. -->
        {#if bucket !== 'active'}
          <DropdownMenu.Item class="py-1 text-xs" onSelect={() => moveTo('active')}>
            <InboxIcon /> Make active
            {#if !isPhone}<ShortcutHint
                combos={shortcut('list-activate').combos}
                scopeLabel="chat list"
              />{/if}
          </DropdownMenu.Item>
        {/if}
        <DropdownMenu.Item class="py-1 text-xs" onSelect={() => moveTo('onHold')}>
          <PauseIcon /> Put on hold…
          {#if !isPhone}<ShortcutHint
              combos={shortcut('list-hold').combos}
              scopeLabel="chat list"
            />{/if}
        </DropdownMenu.Item>
        {#if bucket !== 'archived'}
          <DropdownMenu.Item class="py-1 text-xs" onSelect={() => moveTo('archived')}>
            <ArchiveIcon /> Archive
            {#if !isPhone}<ShortcutHint
                combos={shortcut('list-archive').combos}
                scopeLabel="chat list"
              />{/if}
          </DropdownMenu.Item>
        {/if}
        {#if canContinue}
          <DropdownMenu.Separator />
          <DropdownMenu.Item
            class="py-1 text-xs"
            disabled={codexMissing}
            aria-describedby={codexMissing ? 'continue-codex-missing' : undefined}
            onSelect={prepareContinuation}
          >
            <ArrowRightLeftIcon /> Continue in {nextAgent}…
          </DropdownMenu.Item>
          {#if codexMissing}
            <p id="continue-codex-missing" class="text-muted-foreground max-w-56 px-2 pb-1 text-xs">
              {CODEX_MISSING}
            </p>
          {/if}
        {/if}
        {#if machines.several && !chat.movedTo && !summary.agentPair && !summary.threads && !summary.threadOf && !codex && supportsMove(machines.get(machineId))}
          <DropdownMenu.Separator />
          <DropdownMenu.Item
            class="py-1 text-xs"
            onSelect={() => interaction.openMoveChat({ machineId, sessionId }, summary)}
          >
            <ArrowRightLeftIcon /> Move to…
          </DropdownMenu.Item>
        {/if}
        {#if threadStart?.mode === 'ask'}
          <DropdownMenu.Separator />
          <DropdownMenu.Item class="py-1 text-xs" onSelect={() => autoStart?.confirm()}>
            <WorkflowIcon /> Allow automatic threads…
          </DropdownMenu.Item>
        {/if}
        {#if onOpenMcp}
          <DropdownMenu.Separator />
          <DropdownMenu.Item class="py-1 text-xs" onSelect={onOpenMcp}>
            <ServerIcon /> MCP servers…
          </DropdownMenu.Item>
        {/if}
        {#if onToggleTasks}
          <DropdownMenu.Separator />
          <DropdownMenu.Item
            class="py-1 text-xs"
            aria-keyshortcuts={isPhone
              ? undefined
              : ariaKeyShortcuts(shortcut('tasks-toggle').combos)}
            onSelect={onToggleTasks}
          >
            <ListChecksIcon />
            {tasksOpen ? 'Hide tasks' : 'Show tasks'}
            {#if !isPhone}<ShortcutHint combos={shortcut('tasks-toggle').combos} />{/if}
          </DropdownMenu.Item>
        {/if}
        {#if onToggleFiles}
          {#if !onToggleTasks}<DropdownMenu.Separator />{/if}
          <DropdownMenu.Item
            class="py-1 text-xs"
            aria-keyshortcuts={isPhone
              ? undefined
              : ariaKeyShortcuts(shortcut('files-toggle').combos)}
            onSelect={onToggleFiles}
          >
            <FolderTreeIcon />
            {filesOpen ? 'Hide files' : 'Show files'}
            {#if !isPhone}<ShortcutHint combos={shortcut('files-toggle').combos} />{/if}
          </DropdownMenu.Item>
        {/if}
        {#if onToggleGit}
          <DropdownMenu.Item
            class="py-1 text-xs"
            disabled={!!gitNote && !gitOpen}
            title={gitNote}
            aria-keyshortcuts={isPhone
              ? undefined
              : ariaKeyShortcuts(shortcut('git-toggle').combos)}
            onSelect={onToggleGit}
          >
            <GitBranchIcon />
            {gitOpen ? 'Hide Git' : 'Show Git'}
            {#if !isPhone}<ShortcutHint combos={shortcut('git-toggle').combos} />{/if}
          </DropdownMenu.Item>
        {/if}
        {#if onToggleProcesses}
          <!-- Always here: a saved command can be added where nothing is detected. -->
          <DropdownMenu.Item
            class="py-1 text-xs"
            disabled={!!processesNote && !processesOpen}
            title={processesNote}
            aria-keyshortcuts={isPhone
              ? undefined
              : ariaKeyShortcuts(shortcut('processes-toggle').combos)}
            onSelect={onToggleProcesses}
          >
            <CirclePlayIcon />
            {processesOpen ? 'Hide processes' : 'Show processes'}
            {#if !isPhone}<ShortcutHint combos={shortcut('processes-toggle').combos} />{/if}
          </DropdownMenu.Item>
        {/if}
        {#if isPhone}
          <!-- The phone's header has room for one row: these live here. -->
          <DropdownMenu.Separator />
          {#if onToggleActivity}
            <DropdownMenu.Item class="py-1 text-xs" onSelect={onToggleActivity}>
              <ActivityIcon />
              {activityOpen ? 'Hide activity' : 'Show activity'}
            </DropdownMenu.Item>
          {/if}
          {#if !removed}<DropdownMenu.Item class="py-1 text-xs" onSelect={() => void copyResume()}>
              <TerminalIcon /> Copy resume command
            </DropdownMenu.Item>{/if}
          {#if external && background}
            <DropdownMenu.Item class="py-1 text-xs" onSelect={() => (confirmStop = true)}>
              <CircleStopIcon /> Stop background session
            </DropdownMenu.Item>
          {:else if holder}
            <DropdownMenu.Item class="py-1 text-xs" onSelect={endOther}>
              <CircleStopIcon /> End the process
            </DropdownMenu.Item>
          {:else}
            <DropdownMenu.Item class="py-1 text-xs" disabled={!live} onSelect={end}>
              <PowerIcon /> End session
            </DropdownMenu.Item>
          {/if}
          {#if estimate}
            <!-- Touch has no tooltip: the figure comes with its words. -->
            <DropdownMenu.Separator />
            <div class="text-muted-foreground max-w-56 px-2 py-1 text-xs">
              <p class="text-foreground">{estimateText(estimate.usd)}</p>
              <p class="break-words">{estimateTitle(estimate.unpricedModels, estimate.team)}</p>
            </div>
          {/if}
        {/if}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  {/if}
{/snippet}

<!-- The chats this one continued from and in (Continue in Codex / Claude), on its machine. -->
{#snippet continuationLinks()}
  {@const from = chat.continuationLinks.from}
  {#if from || chat.continuationLinks.to.length > 0}
    <div
      class="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 border-t px-4 py-1.5 text-xs"
    >
      {#if from}
        <button
          class="hover:text-foreground underline underline-offset-2"
          onclick={() => tabs.openTab({ machineId, sessionId: from })}
        >
          Continued from {agentNameOf(runtimeOfChat(from))}
        </button>
      {/if}
      {#each chat.continuationLinks.to as id (id)}
        <button
          class="hover:text-foreground underline underline-offset-2"
          onclick={() => tabs.openTab({ machineId, sessionId: id })}
        >
          Continued in {agentNameOf(runtimeOfChat(id))}
        </button>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet pickers()}
  {#if canSwitch}
    <button
      type="button"
      class="bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center gap-1.5 rounded border px-1.5 text-xs disabled:opacity-60"
      aria-label={waitingToSwitch ? 'Cancel agent switch' : 'Switch agent'}
      title={waitingToSwitch
        ? 'Cancel switch after this turn'
        : `Switch to ${nextAgent} in this chat`}
      disabled={switching}
      onclick={switchAgent}
    >
      <ProviderIcon {codex} decorative />
      {waitingToSwitch ? 'Cancel switch' : agent}
      <ArrowRightLeftIcon class="size-3" aria-hidden="true" />
    </button>
  {/if}
  {#if !teamMode}
    <select
      aria-label="Model"
      class={selectClass}
      disabled={!canChoose || modelOptions.length === 0 || (canWake && !chat.models?.length)}
      title={canWake ? 'Changing the model wakes this chat' : undefined}
      value={shownModel ?? ''}
      onchange={change(chats.setModel, () => shownModel ?? '')}
    >
      {#if modelOptions.length === 0}
        <option value="">Model</option>
      {/if}
      {#each modelOptions as o (o.value)}
        <option value={o.value}>{labelled('Model', o.label)}</option>
      {/each}
    </select>
    {#if effortOptions.length > 0}
      <select
        aria-label="Effort"
        class={selectClass}
        disabled={!canChoose || (canWake && !knownModel)}
        title={canWake ? 'Changing the effort wakes this chat' : undefined}
        value={header.effort ?? ''}
        onchange={change(chats.setEffort, () => header.effort ?? '')}
      >
        {#if !header.effort}
          <option value="">{noEffortLabel}</option>
        {/if}
        {#each effortOptions as o (o.value)}
          <option value={o.value}>{labelled('Effort', o.label)}</option>
        {/each}
      </select>
    {/if}
    {#if canWake && !knownModel && (chat.models !== null || modelsFailed)}
      <button type="button" data-wake-models class={selectClass} disabled={waking} onclick={wake}>
        Wake to load models
      </button>
    {/if}
  {/if}
  <select
    aria-label="Permission mode"
    class={selectClass}
    disabled={!live}
    value={header.permissionMode ?? 'default'}
    onchange={changePermissionMode}
  >
    {#each modeOptions as o (o.value)}
      <option value={o.value} disabled={!PERMISSION_MODES.some((m) => m.value === o.value)}
        >{labelled('Mode', o.label)}</option
      >
    {/each}
  </select>
  {#if threadStart?.mode === 'ask' || threadStart?.mode === 'auto'}
    <!-- A replaced grant invalidates the open prompt even when the mode is unchanged. -->
    {#key `${sessionId}/${threadStart.revision}`}
      <ThreadAutoStart
        bind:this={autoStart}
        {sessionId}
        revision={threadStart.revision}
        enabled={threadStart.mode === 'auto'}
      />
    {/key}
  {/if}
{/snippet}

{#snippet viewSwitcher()}
  {#if onViewModeChange}
    <div
      role="group"
      aria-label="Chat view"
      title="Choose chat view"
      class="inline-flex shrink-0 overflow-hidden rounded-md bg-muted/50 text-xs"
    >
      {#each VIEW_MODES as mode (mode)}
        <button
          type="button"
          aria-pressed={viewMode === mode}
          class="rounded-md px-2 py-1 font-medium transition-colors focus-visible:relative focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-ring {mode !==
          'conversation'
            ? 'ml-0.5'
            : ''} {viewMode === mode
            ? 'bg-accent text-link'
            : 'text-muted-foreground hover:bg-muted'}"
          onclick={() => onViewModeChange?.(mode)}
          >{mode === 'conversation' ? 'Chat' : mode === 'concise' ? 'Turns' : 'Timeline'}</button
        >
      {/each}
    </div>
  {/if}
{/snippet}

{#if isPhone}
  <!-- The phone: one row under its bar, which shows the title; the rest is in the menu. -->
  <header class="shrink-0 border-b">
    <h1 class="sr-only">{summary?.title ?? 'Loading…'}</h1>
    <div class="flex min-w-0 flex-wrap items-center gap-1.5 px-2 py-1">
      {#if chat.loaded}
        <StatusIcon {status} raw={rawStatus(summary)} />
      {/if}
      {#if external}
        <span class="text-foreground/80 min-w-0 truncate text-xs"
          >{background ? 'Running in the background service' : 'Running in another process'}</span
        >
      {/if}
      {@render pickers()}
      <span class="ml-auto flex shrink-0 items-center">
        {#if copied}<CheckIcon class="text-muted-foreground size-4" aria-label="Copied" />{/if}
        {@render stateMenu()}
      </span>
    </div>
    {#if onViewModeChange}<div class="flex justify-end px-2 pb-1">
        {@render viewSwitcher()}
      </div>{/if}
    {#if error}
      <p class="text-destructive px-3 pb-1 text-xs" role="alert">{error}</p>
    {:else if notice}
      <p class="text-muted-foreground px-3 pb-1 text-xs" role="status">{notice}</p>
    {/if}
    {@render continuationLinks()}
  </header>
{:else}
  <header class="@container shrink-0 border-b">
    <div class="flex h-10 items-center gap-2 px-4">
      {#if chat.loaded}
        <StatusIcon {status} raw={rawStatus(summary)} />
      {/if}
      <!-- The title gives way first; the machine and project keep up to a share of the row. -->
      <h1 class="min-w-0 truncate text-sm font-semibold">
        {summary?.title ?? 'Loading…'}
      </h1>
      {#if machineName}
        <MachineIcon
          {machineId}
          class="text-muted-foreground size-4"
          badgeClass="bg-muted text-muted-foreground max-w-[min(10rem,20%)] shrink-0 truncate rounded px-1.5 text-xs leading-5"
          title="Runs on {machineName}"
        />
      {/if}
      {#if project && summary}
        <span
          class="text-muted-foreground flex max-w-[min(12rem,25%)] shrink-0 items-center gap-1.5 text-xs"
          title={project}
        >
          <ProjectIcon projectId={summary.projectId} name={project} icons={places.icons} />
          <span class="truncate">{project}</span>
        </span>
      {/if}
      {#if bucket === 'onHold'}
        <span
          class="bg-muted text-muted-foreground flex min-w-0 shrink items-center gap-1 overflow-hidden rounded px-1.5 text-xs leading-5"
        >
          <PauseIcon class="size-3.5 shrink-0" aria-hidden="true" />
          <span
            class="min-w-0 truncate"
            title={summary?.holdUntil ? fullTime(summary.holdUntil) : undefined}
            >On hold{summary?.holdUntil !== undefined
              ? ` until ${formatHoldUntil(summary.holdUntil, now)}`
              : ''}</span
          >
          {#if summary?.holdNote}
            <span class="text-foreground/80 min-w-0 truncate" title={summary.holdNote}
              >{summary.holdNote}</span
            >
          {/if}
        </span>
      {:else if bucket === 'archived'}
        <span
          class="bg-muted text-muted-foreground flex shrink-0 items-center gap-1 rounded px-1.5 text-xs leading-5"
        >
          <ArchiveIcon class="size-3.5" aria-hidden="true" />Archived
        </span>
      {/if}
      <div class="ml-auto flex shrink-0 items-center gap-0.5">
        {@render stateMenu()}
        {#if onToggleActivity}
          <IconButton
            label="Activity panel"
            shortcut={shortcut('activity-toggle').combos[0]}
            pressed={activityOpen}
            class="relative"
            onclick={onToggleActivity}
          >
            <ActivityIcon />
            {#if !activityOpen && !readOnly && chat.running > 0}
              <span
                class="absolute -top-1 -right-1 min-w-3.5 rounded-full bg-working-600 px-0.5 text-[0.625rem] text-white"
                aria-hidden="true">{chat.running}</span
              >
            {/if}
          </IconButton>
        {/if}
        {#if onToggleTasks}
          <IconButton
            label="Tasks panel"
            shortcut={shortcut('tasks-toggle').combos[0]}
            pressed={tasksOpen}
            class="relative"
            onclick={onToggleTasks}
          >
            <ListChecksIcon />
            {#if !tasksOpen && tasksLeft > 0}
              <span
                class="bg-muted-foreground text-background absolute -top-1 -right-1 min-w-3.5 rounded-full px-0.5 text-[0.625rem]"
                aria-hidden="true"
                data-tasks-left>{tasksLeft}</span
              >
            {/if}
          </IconButton>
        {/if}
        {#if onToggleFiles}
          <IconButton
            label="Files panel"
            shortcut={shortcut('files-toggle').combos[0]}
            pressed={filesOpen}
            onclick={onToggleFiles}
          >
            <FolderTreeIcon />
          </IconButton>
        {/if}
        {#if onToggleGit}
          <IconButton
            label={gitNote ? `Git panel. ${gitNote}` : 'Git panel'}
            shortcut={gitNote ? undefined : shortcut('git-toggle').combos[0]}
            pressed={gitOpen}
            unavailable={!!gitNote && !gitOpen}
            onclick={onToggleGit}
          >
            <GitBranchIcon />
          </IconButton>
        {/if}
        {#if onToggleProcesses && (processesButton || processesOpen || !!processesNote)}
          <IconButton
            label={processesNote ? `Processes panel. ${processesNote}` : 'Processes panel'}
            shortcut={processesNote ? undefined : shortcut('processes-toggle').combos[0]}
            pressed={processesOpen}
            unavailable={!!processesNote && !processesOpen}
            class="relative"
            onclick={onToggleProcesses}
          >
            <CirclePlayIcon />
            {#if !processesOpen && processesRunning}
              <!-- A process of this folder runs while the panel is hidden. -->
              <span
                class="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-green-600 dark:bg-green-400"
                data-running-dot
                aria-hidden="true"
              ></span>
            {/if}
          </IconButton>
        {/if}
        {#if !removed}<IconButton label="Copy resume command" onclick={copyResume}>
            {#if copied}<CheckIcon />{:else}<TerminalIcon />{/if}
          </IconButton>{/if}
        {#if external && background}
          <IconButton label="Stop background session" onclick={() => (confirmStop = true)}>
            <CircleStopIcon />
          </IconButton>
        {:else}
          <IconButton label="End session" onclick={end} disabled={!live}>
            <PowerIcon />
          </IconButton>
        {/if}
      </div>
    </div>

    <div
      class="text-muted-foreground flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-1 text-xs"
      title={live
        ? undefined
        : external
          ? 'This chat is running outside Threadgarden'
          : 'Settings apply to running chats; send a message to resume this one'}
    >
      {#if external && !background}
        <span class="text-foreground/80 shrink-0">Running in another Claude Code process</span>
        {#if holder}
          <button
            type="button"
            class="text-foreground bg-background hover:bg-muted inline-flex h-6 shrink-0 items-center gap-1 rounded border px-2"
            onclick={endOther}
          >
            <CircleStopIcon class="text-destructive size-3.5" aria-hidden="true" />
            End the process
          </button>
        {/if}
      {:else if external}
        <span class="text-foreground/80 shrink-0">Running in Claude Code's background service</span>
      {/if}
      {@render pickers()}

      {#if error}
        <span class="text-destructive min-w-0 truncate" role="alert" title={error}>{error}</span>
      {:else if notice}
        <span class="text-muted-foreground min-w-0 truncate" role="status" title={notice}
          >{notice}</span
        >
      {/if}

      <div class="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1">
        {@render viewSwitcher()}
        {#if usage}
          <span class="flex items-center gap-1.5" title="Context: {usage.text}">
            <span
              class="bg-muted relative h-1.5 w-16 overflow-hidden rounded-full"
              role="meter"
              aria-label="Context used"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={usage.pct}
              aria-valuetext={usage.text}
            >
              <span
                class="absolute inset-y-0 left-0 rounded-full {usage.pct >= 80
                  ? 'bg-needs-you-500'
                  : 'bg-foreground/50'}"
                style:width="{usage.pct}%"
              ></span>
            </span>
            {usage.pct}%
          </span>
        {:else if codex}
          <span
            class="text-muted-foreground"
            title="Codex has not reported a context reading for this chat"
            >Context not reported</span
          >
        {/if}
        {#if !usage && header.contextTokens !== undefined}
          <!-- From the history, when no run of this chat (or its model) has said the window's size. -->
          <span title="Context: {tokens(header.contextTokens)} tokens"
            >{tokens(header.contextTokens)} tokens</span
          >
        {/if}
        {#if header.auth?.kind === 'apiKey' && header.costUsd !== undefined}
          <!-- On an API key the SDK's running total is what the chat has cost; on a subscription it means little. -->
          <span title="Session cost (API billing)">{usd(header.costUsd)}</span>
        {:else if estimate}
          <span
            class="whitespace-nowrap"
            title={estimateTitle(estimate.unpricedModels, estimate.team)}
            >{estimateText(estimate.usd)}</span
          >
        {/if}
        {#if header.auth}
          <span
            class="@max-5xl:hidden"
            title={header.auth.kind === 'apiKey'
              ? 'API billing'
              : header.auth.kind === 'subscription'
                ? 'Subscription'
                : 'Authentication'}>{header.auth.label}</span
          >
        {/if}
        {#if header.claudeVersion}
          <span class="@max-5xl:hidden" title="Claude Code version"
            >claude {header.claudeVersion}</span
          >
        {/if}
        {#if header.runtimeVersion && header.runtime === 'codex'}
          <span class="@max-5xl:hidden" title="Codex version recorded for this chat"
            >codex {header.runtimeVersion}</span
          >
        {/if}
        {#if narrowDetails}
          <!-- A narrow header hides the three above: their text is here, on hover and to screen readers. -->
          <span
            role="img"
            class="inline-flex @5xl:hidden"
            aria-label="Account and version: {narrowDetails}"
            title={narrowDetails}
          >
            <InfoIcon class="size-3.5" aria-hidden="true" />
          </span>
        {/if}
      </div>
    </div>
    {@render continuationLinks()}
  </header>
{/if}

<RenameDialog
  chat={renaming ? summary : null}
  onSubmit={rename}
  onSuggest={titleSuggest
    ? async (id) => (await chats.regenerateTitle(id, false)).title
    : undefined}
  onClose={() => (renaming = false)}
/>

<ConfirmDialog
  bind:open={confirmEnd}
  title="End this session?"
  description={endDescription}
  confirmLabel="End anyway"
  destructive
  onConfirm={endNow}
>
  <RunningTaskList tasks={runningTasks} />
</ConfirmDialog>

<BypassPermissionsDialog
  agentName={agent}
  bind:open={confirmBypass}
  onConfirm={async () => {
    if (bypassSession) await chats.setPermissionMode(bypassSession, 'bypassPermissions');
  }}
/>

<ConfirmDialog
  bind:open={confirmStop}
  title="Stop this background session?"
  description="Claude Code's background service runs this chat. Stopping ends its current work (claude stop); the chat stays in your history and can be resumed."
  confirmLabel="Stop session"
  destructive
  onConfirm={stopNow}
/>

<ConfirmDialog
  bind:open={confirmEndOther}
  title={END_OTHER_TITLE}
  description={END_OTHER_DESCRIPTION}
  confirmLabel="End process"
  onConfirm={stopNow}
/>

<ConfirmDialog
  bind:open={confirmSwitch}
  title="Switch to {nextAgent} in this chat?"
  description="Both agents keep their own model, effort and permissions. When you send a message, the other agent’s new messages and trimmed tool inputs and outputs are shared with the selected provider. Long history is summarized. Images stay with the original agent."
  confirmLabel={busy ? 'Interrupt and switch' : `Switch to ${nextAgent}`}
  alternativeLabel={busy ? 'Wait for this turn' : undefined}
  onAlternative={() => {
    waitingToSwitch = true;
  }}
  onConfirm={() => switchNow(busy)}
/>

<ConfirmDialog
  bind:open={confirmContinue}
  title="Continue in {continuation?.agent ?? nextAgent}?"
  description="This chat's session ends, and {continuation?.agent ??
    nextAgent} starts a new chat in the same folder from a copy of this conversation, sent to {continuation?.agent ??
    nextAgent}'s provider:"
  confirmLabel="Continue in {continuation?.agent ?? nextAgent}"
  onConfirm={continueNow}
>
  <ul class="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
    <li>The chat's title and folder path</li>
    <li>Messages and replies, subagents' too (very long ones shortened)</li>
    <li>Tool calls, task lists and notes, trimmed to their first and last lines</li>
    <li>Messages still waiting to be sent, as pending instructions</li>
    <li>Newest first; in a long chat the oldest turns are left out</li>
  </ul>
  <p class="text-muted-foreground text-sm">
    Images and thinking are not copied. The copy's file is deleted after {continuation?.agent ??
      nextAgent}'s first good turn; what it read stays in its own chat, and this chat stays in your
    history. Stop background tasks, /loop wake-ups and copies running outside Threadgarden first.
  </p>
</ConfirmDialog>
