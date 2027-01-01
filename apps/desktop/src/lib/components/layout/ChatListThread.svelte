<script lang="ts">
  import type { Bucket } from '@threadgarden/protocol';
  import { cn } from '#lib/utils.js';
  import { canMoveStopped } from '#lib/state/chat-threads.svelte.js';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import { threadLabels, type NestedThread } from './sections';
  import ProviderIcon from './ProviderIcon.svelte';
  import RunningBadge from './RunningBadge.svelte';
  import StatusIcon from './StatusIcon.svelte';

  let {
    chat,
    running,
    id,
    index,
    setSize,
    describedBy,
    selected,
    checked,
    cursor,
    active,
    onOpen,
    onRename,
    onMove,
  }: {
    chat: NestedThread;
    running: number;
    id: string;
    index: number;
    setSize: number;
    describedBy: string;
    selected: boolean;
    checked: boolean;
    cursor: boolean;
    active: boolean;
    onOpen: (e?: MouseEvent) => void;
    onRename: () => void;
    onMove: (bucket: Bucket) => void;
  } = $props();

  const item = $derived(chat.nested);
  const state = $derived(item.state);
  const disabled = $derived(item.hasChat === false);
  const stopped = $derived(canMoveStopped(item));
  const dot = $derived(
    state === 'needsYou' || state === 'working' || state === 'failed'
      ? state
      : state === 'ready'
        ? 'yourTurn'
        : state === 'interrupted'
          ? 'failed'
          : state === 'done'
            ? 'idle'
            : 'paused',
  );
</script>

<ContextMenu.Root>
  <ContextMenu.Trigger disabled={disabled && !stopped}>
    {#snippet child({ props })}
      <div
        {...props}
        {id}
        role="option"
        aria-selected={selected}
        aria-disabled={disabled && !stopped}
        aria-setsize={setSize}
        aria-posinset={index + 1}
        aria-describedby={describedBy}
        data-session-id={chat.sessionId}
        data-active={active || undefined}
        data-cursor={cursor || undefined}
        tabindex="-1"
        class={cn(
          'relative mx-1 flex h-full min-w-0 items-center gap-1.5 rounded-md pr-2.5 pl-7 text-xs select-none',
          disabled ? 'text-muted-foreground' : 'hover:bg-accent/60 cursor-pointer',
          selected && 'bg-accent text-accent-foreground',
          checked && 'bg-primary/10 ring-primary/40 ring-1 ring-inset',
          cursor && !selected && 'ring-ring ring-1 ring-inset',
          active &&
            'before:bg-link before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:rounded-full',
        )}
        onclick={(e) => onOpen(e)}
        title={item.error ?? item.title}
      >
        <span
          class="border-border absolute top-0 left-4 h-1/2 w-2 rounded-bl border-b border-l"
          aria-hidden="true"
        ></span>
        <StatusIcon
          status={dot === 'yourTurn' ? 'idle' : dot}
          unread={dot === 'yourTurn'}
          decorative
        />
        <ProviderIcon codex={item.agent === 'codex'} />
        <span class="min-w-0 truncate">{item.title}</span>
        {#if running > 0}
          <RunningBadge count={running} class="ml-auto" />
        {/if}
        <span
          class={cn(
            'shrink-0 text-[0.6875rem]',
            running === 0 && 'ml-auto',
            state === 'needsYou'
              ? 'text-needs-you-700 dark:text-needs-you-400'
              : dot === 'failed'
                ? 'text-destructive'
                : state === 'ready'
                  ? 'text-your-turn-600 dark:text-your-turn-400'
                  : 'text-muted-foreground',
          )}>{threadLabels[state]}</span
        >
      </div>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Content class="min-w-40">
    {#if stopped}
      <ContextMenu.Item
        class="py-1 text-xs"
        onSelect={() => onMove(item.archived ? 'active' : 'archived')}
        >{item.archived ? 'Restore' : 'Archive'}</ContextMenu.Item
      >
    {:else}
      <ContextMenu.Item class="py-1 text-xs" onSelect={() => onOpen()}>Open</ContextMenu.Item>
      <ContextMenu.Item class="py-1 text-xs" onSelect={onRename}>Rename…</ContextMenu.Item>
      <ContextMenu.Separator />
      <ContextMenu.Item class="py-1 text-xs" onSelect={() => onMove('active')}
        >Make active</ContextMenu.Item
      >
      <ContextMenu.Item class="py-1 text-xs" onSelect={() => onMove('onHold')}
        >Put on hold…</ContextMenu.Item
      >
      <ContextMenu.Item class="py-1 text-xs" onSelect={() => onMove('archived')}
        >Archive</ContextMenu.Item
      >
    {/if}
  </ContextMenu.Content>
</ContextMenu.Root>
