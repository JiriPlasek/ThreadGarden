<script lang="ts">
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import { coordinatorStatus, threadTotals } from './sections';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import type { Bucket, ChatSummary, ScheduledSend } from '@threadgarden/protocol';
  import AlarmClockIcon from '@lucide/svelte/icons/alarm-clock';
  import ArrowRightLeftIcon from '@lucide/svelte/icons/arrow-right-left';
  import ArchiveIcon from '@lucide/svelte/icons/archive';
  import InboxIcon from '@lucide/svelte/icons/inbox';
  import PauseIcon from '@lucide/svelte/icons/pause';
  import PencilIcon from '@lucide/svelte/icons/pencil';
  import PinIcon from '@lucide/svelte/icons/pin';
  import PinOffIcon from '@lucide/svelte/icons/pin-off';
  import SquareTerminalIcon from '@lucide/svelte/icons/square-terminal';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import { isCodexChat } from '#lib/runtime.js';
  import ShortcutHint from '#lib/components/ShortcutHint.svelte';
  import { ariaKeyShortcuts, shortcut } from '#lib/shortcuts.js';
  import { formatHoldUntil } from '#lib/format/hold.js';
  import { fullTime, relativeTime } from '#lib/format/time.js';
  import { compactNumber } from '#lib/format/numbers.js';
  import { cn } from '#lib/utils.js';
  import { externalLabel, previewLine, rawStatus, volumeTitle } from './chat-info';
  import RunningBadge from './RunningBadge.svelte';
  import ScheduledBadge from './ScheduledBadge.svelte';
  import StatusIcon, { isYourTurn } from './StatusIcon.svelte';
  import ProviderIcon from './ProviderIcon.svelte';

  let {
    chat,
    id,
    index,
    setSize,
    describedBy,
    selected,
    checked = false,
    cursor = false,
    active,
    projectName,
    machineId,
    now,
    running = 0,
    scheduled = [],
    showProvider = false,
    onThreads,
    expanded,
    onOpen,
    onRename,
    onTogglePin,
    onMove,
    onMoveMachine,
  }: {
    chat: ChatSummary;
    onThreads?: (() => void) | undefined;
    expanded?: boolean | undefined;
    /** DOM id, referenced by the list's `aria-activedescendant`. */
    id: string;
    index: number;
    setSize: number;
    /** Id of the element naming the row's section (v1.2 §2). */
    describedBy?: string;
    /** `aria-selected`: in the multi-selection, or the keyboard cursor when nothing is selected. */
    selected: boolean;
    /** In the multi-selection (v1.2 §3). */
    checked?: boolean;
    /** The keyboard cursor (`aria-activedescendant`); marked apart from the selection. */
    cursor?: boolean;
    /** Open in the active tab. */
    active: boolean;
    /** Shown when the place spans projects; omitted inside a project. */
    projectName?: string;
    /** The chat's machine, shown in cross-machine lists while more than one machine is paired. */
    machineId?: string;
    now: number;
    /** Running agents and processes (known for chats open in a tab only). */
    running?: number;
    /** v1.3 B: the chat's scheduled messages (the clock badge). */
    scheduled?: readonly ScheduledSend[];
    /** Only mixed Claude/Codex lists need a runtime mark. */
    showProvider?: boolean;
    /** A click (with its modifiers: Ctrl/Cmd and Shift select), or "Open" from the menu. */
    onOpen: (chat: ChatSummary, e?: MouseEvent) => void;
    onRename: (chat: ChatSummary) => void;
    onTogglePin: (chat: ChatSummary) => void;
    /** Make active / Put on hold… / Archive (v1.2 §3). */
    onMove?: (chat: ChatSummary, bucket: Bucket) => void;
    /** Move to… another machine (move-chat §3); absent with This PC alone. */
    onMoveMachine?: (chat: ChatSummary) => void;
  } = $props();
  /** Tokens the chat processed: a team's both agents together. */
  const volume = $derived(chat.teamUsage?.totalTokens ?? chat.totalTokens);

  const group = $derived(!!onThreads && chat.threads?.length);
  const status = $derived(group ? coordinatorStatus(chat) : chat.status);
  const line = $derived(
    group
      ? threadTotals(chat.threads!)
      : chat.threadOf
        ? `in ${chat.threadOf.title}`
        : previewLine(chat),
  );
  const waiting = $derived(chat.status === 'needsYou' && !!chat.waitingFor);
  const yourTurn = $derived(isYourTurn(chat.status, chat.unread));
  const onHold = $derived(chat.bucket === 'onHold');
  const archived = $derived(chat.bucket === 'archived');
</script>

{#if onThreads}
  <button
    type="button"
    aria-label="{expanded ? 'Hide' : 'Show'} threads in {chat.title}"
    aria-expanded={expanded}
    tabindex={expanded === undefined ? 0 : -1}
    class={cn(
      'hover:bg-accent text-muted-foreground absolute inset-y-0 left-1 z-10 flex items-center justify-center rounded-md',
      expanded === undefined ? 'w-11' : 'w-6',
    )}
    onclick={onThreads}
    onkeydown={(e) => e.stopPropagation()}
  >
    <ChevronRightIcon class={cn('size-4', expanded && 'rotate-90')} aria-hidden="true" />
  </button>
{/if}
<ContextMenu.Root>
  <ContextMenu.Trigger>
    {#snippet child({ props })}
      <div
        {...props}
        {id}
        role="option"
        aria-selected={selected}
        aria-setsize={setSize}
        aria-posinset={index + 1}
        aria-describedby={describedBy}
        data-session-id={chat.sessionId}
        data-active={active || undefined}
        data-cursor={cursor || undefined}
        tabindex="-1"
        class={cn(
          'relative mx-1 flex h-full cursor-pointer flex-col justify-center gap-0.5 rounded-md px-2.5 select-none',
          'hover:bg-accent/60',
          onThreads && (expanded === undefined ? 'pl-11' : 'pl-6'),
          selected && 'bg-accent text-accent-foreground hover:bg-accent',
          checked && 'bg-primary/10 ring-primary/40 hover:bg-primary/15 ring-1 ring-inset',
          checked && cursor && 'ring-primary ring-2',
          cursor && !selected && 'ring-ring ring-1 ring-inset',
          active &&
            'before:bg-link before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full',
        )}
        onclick={(e) => onOpen(chat, e)}
      >
        <div class="flex min-w-0 items-center gap-1.5">
          {#if status === 'ready'}
            <span
              class="text-your-turn-600 flex size-3.5 shrink-0 items-center justify-center"
              role="img"
              aria-label="Ready for review"
              title="Ready for review"><span class="size-2.5 rounded-full bg-current"></span></span
            >
          {:else}
            <StatusIcon {status} raw={rawStatus(chat)} unread={chat.unread} />
          {/if}
          <span title={chat.title} class="min-w-0 truncate text-[0.8125rem] leading-5 font-medium"
            >{chat.title}</span
          >
          {#if chat.pinned}
            <PinIcon class="text-muted-foreground size-3.5 shrink-0" aria-label="Pinned" />
          {/if}
          {#if archived}
            <span role="img" class="shrink-0" aria-label="Archived" title="Archived">
              <ArchiveIcon class="text-muted-foreground/70 size-3.5" aria-hidden="true" />
            </span>
          {/if}
          {#if scheduled.length > 0}
            <ScheduledBadge sends={scheduled} {now} class="ml-auto" />
          {/if}
          {#if running > 0}
            <RunningBadge count={running} class={scheduled.length === 0 ? 'ml-auto' : ''} />
          {/if}
          <span
            class={cn(
              'text-muted-foreground inline-flex shrink-0 items-center gap-1 text-[0.625rem] tabular-nums',
              running === 0 && scheduled.length === 0 && 'ml-auto',
            )}
          >
            {#if volume !== undefined && volume > 0}
              <!-- Named like the row's other marks (role="img"): a plain span cannot carry
                   a name, and the short "650K tokens" keeps each row quick to listen to. -->
              <span
                data-chat-volume
                role="img"
                title={volumeTitle(volume)}
                aria-label={`${compactNumber(volume)} tokens`}>{compactNumber(volume)}</span
              >
              <span aria-hidden="true">·</span>
            {/if}
            <time
              datetime={chat.lastActivity > 0
                ? new Date(chat.lastActivity).toISOString()
                : undefined}
              title={fullTime(chat.lastActivity)}>{relativeTime(chat.lastActivity, now)}</time
            >
          </span>
        </div>
        <div
          class="text-muted-foreground flex min-w-0 items-center gap-1.5 pl-5.5 text-xs leading-4"
        >
          {#if showProvider}
            {@const codex = isCodexChat(chat.sessionId)}
            {#if chat.agentPair || !codex}
              <ProviderIcon codex={false} />
            {/if}
            {#if chat.agentPair || codex}
              <ProviderIcon codex={true} />
            {/if}
          {/if}
          {#if machineId}
            <MachineIcon
              {machineId}
              badgeClass="bg-muted max-w-[30%] shrink-0 truncate rounded px-1 text-[0.6875rem]"
            />
          {/if}
          {#if projectName && !group && !chat.threadOf}
            <span class="bg-muted max-w-[45%] shrink-0 truncate rounded px-1 text-[0.6875rem]"
              >{projectName}</span
            >
          {/if}
          {#if chat.backFromHold}
            <span
              class="flex shrink-0 items-center gap-1 font-medium text-violet-700 dark:text-violet-300"
            >
              <AlarmClockIcon class="size-3.5" aria-hidden="true" />Back from hold</span
            >
          {:else if yourTurn}
            <!-- The status icon already says it to assistive technology. -->
            <span
              class="shrink-0 font-medium text-your-turn-600 dark:text-your-turn-400"
              aria-hidden="true">Your turn</span
            >
          {/if}
          {#if onHold}
            <span role="img" class="shrink-0" aria-label="On hold" title="On hold">
              <PauseIcon class="size-3.5" aria-hidden="true" />
            </span>
            {#if chat.holdUntil !== undefined}
              <span class="shrink-0" title={fullTime(chat.holdUntil)}
                >until {formatHoldUntil(chat.holdUntil, now)}</span
              >
            {/if}
            {#if chat.holdNote && !group && !chat.threadOf}
              <span class="text-foreground/80 min-w-0 truncate" title={chat.holdNote}
                >{chat.holdNote}</span
              >
            {:else}
              <span class="min-w-0 truncate">{line}</span>
            {/if}
          {:else}
            <span
              class={cn(
                'min-w-0 truncate',
                waiting && 'text-needs-you-700 dark:text-needs-you-400',
              )}>{line}</span
            >
          {/if}
          {#if chat.external}
            <span
              role="img"
              class="ml-auto shrink-0"
              aria-label={externalLabel(chat)}
              title={externalLabel(chat)}
            >
              <SquareTerminalIcon class="size-3.5" aria-hidden="true" />
            </span>
          {/if}
        </div>
      </div>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Content class="min-w-40">
    <ContextMenu.Item
      class="py-1 text-xs"
      aria-keyshortcuts={ariaKeyShortcuts(shortcut('list-open').combos)}
      onSelect={() => onOpen(chat)}
    >
      Open <ShortcutHint combos={shortcut('list-open').combos} />
    </ContextMenu.Item>
    <ContextMenu.Separator />
    <ContextMenu.Item class="py-1 text-xs" onSelect={() => onTogglePin(chat)}>
      {#if chat.pinned}<PinOffIcon /> Unpin{:else}<PinIcon /> Pin{/if}
    </ContextMenu.Item>
    <ContextMenu.Item
      class="py-1 text-xs"
      aria-keyshortcuts={ariaKeyShortcuts(shortcut('chat-rename').combos)}
      onSelect={() => onRename(chat)}
    >
      <PencilIcon /> Rename…
      <ShortcutHint combos={shortcut('chat-rename').combos} />
    </ContextMenu.Item>
    {#if onMove}
      <ContextMenu.Separator />
      {#if chat.bucket !== 'active'}
        <ContextMenu.Item
          class="py-1 text-xs"
          aria-keyshortcuts={ariaKeyShortcuts(shortcut('list-activate').combos)}
          onSelect={() => onMove(chat, 'active')}
        >
          <InboxIcon /> Make active
          <ShortcutHint combos={shortcut('list-activate').combos} />
        </ContextMenu.Item>
      {/if}
      <ContextMenu.Item
        class="py-1 text-xs"
        aria-keyshortcuts={ariaKeyShortcuts(shortcut('list-hold').combos)}
        onSelect={() => onMove(chat, 'onHold')}
      >
        <PauseIcon /> Put on hold…
        <ShortcutHint combos={shortcut('list-hold').combos} />
      </ContextMenu.Item>
      {#if !archived}
        <ContextMenu.Item
          class="py-1 text-xs"
          aria-keyshortcuts={ariaKeyShortcuts(shortcut('list-archive').combos)}
          onSelect={() => onMove(chat, 'archived')}
        >
          <ArchiveIcon /> Archive
          <ShortcutHint combos={shortcut('list-archive').combos} />
        </ContextMenu.Item>
      {/if}
    {/if}
    {#if onMoveMachine}
      <ContextMenu.Separator />
      <ContextMenu.Item class="py-1 text-xs" onSelect={() => onMoveMachine(chat)}>
        <ArrowRightLeftIcon /> Move to…
      </ContextMenu.Item>
    {/if}
  </ContextMenu.Content>
</ContextMenu.Root>
