<script lang="ts">
  import GitBranchIcon from '@lucide/svelte/icons/git-branch';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import type { ChatThread } from '@threadgarden/protocol';
  import { agentNameOf } from '#lib/runtime.js';
  import { canStopThread } from '#lib/state/chat-threads.svelte.js';
  import { cn } from '#lib/utils.js';
  import ProviderIcon from '../layout/ProviderIcon.svelte';
  import { threadLabels, threadTotals } from '../layout/sections.js';

  let {
    coordinatorKey,
    items,
    online,
    panelOpen,
    onToggle,
    onOpen,
  }: {
    coordinatorKey: string;
    items: readonly ChatThread[];
    online: boolean;
    panelOpen: boolean;
    onToggle: () => void;
    onOpen: (id: string) => void;
  } = $props();

  const storageKey = $derived('threadgarden.threads.overviewCollapsed/' + coordinatorKey);
  let collapsed = $derived.by(() => {
    try {
      return localStorage.getItem(storageKey) === 'true';
    } catch {
      return false;
    }
  });
  const toggleOverview = () => {
    collapsed = !collapsed;
    try {
      if (collapsed) localStorage.setItem(storageKey, 'true');
      else localStorage.removeItem(storageKey);
    } catch {
      // The control still works without web storage.
    }
  };
  const toggleLabel = $derived(collapsed ? 'Expand thread overview' : 'Collapse thread overview');

  // The coordinator's summary tracks state changes without opening its children.
  // Keep the active tasks in front, even after several rounds of plans.
  const ordered = $derived([
    ...items.filter(canStopThread),
    ...items.filter((t) => !canStopThread(t)),
  ]);
</script>

<section
  aria-label="Thread overview"
  class="bg-muted/30 min-w-0 shrink-0 border-b px-3 py-1.5 text-xs"
>
  <div class="flex items-center gap-2">
    {#if online && !panelOpen && ordered.length}
      <button
        type="button"
        class="hover:bg-accent shrink-0 rounded p-1.5"
        aria-expanded={!collapsed}
        aria-label={toggleLabel}
        title={toggleLabel}
        onclick={toggleOverview}
      >
        <ChevronRightIcon aria-hidden="true" class={cn('size-4', !collapsed && 'rotate-90')} />
      </button>
    {/if}
    <button
      type="button"
      aria-label="Threads panel"
      aria-pressed={panelOpen}
      class="hover:bg-muted aria-pressed:bg-accent flex shrink-0 items-center gap-1.5 rounded border bg-background px-2 py-1 font-medium tabular-nums"
      onclick={onToggle}
    >
      <GitBranchIcon aria-hidden="true" class="size-3.5" />
      Threads {items.length || ''}
    </button>
    <span role="status" class="min-w-0 tabular-nums">
      {online ? threadTotals(items) : 'Reconnect for live thread status.'}
    </span>
    <span class="text-muted-foreground ml-auto hidden min-w-0 flex-1 truncate text-right sm:block"
      >Moving, switching agents and teams are unavailable with threads.</span
    >
  </div>
  {#if online && !panelOpen && ordered.length && !collapsed}
    <ul
      class="mt-1 grid max-h-28 grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-1 overflow-y-auto overscroll-y-contain pb-0.5"
    >
      {#each ordered as t (t.sessionId)}
        {@const label = threadLabels[t.state]}
        {@const agent = agentNameOf(t.agent)}
        <li class="min-w-0">
          <button
            type="button"
            disabled={!t.hasChat}
            title="{agent} · {t.title} · {label}"
            class="flex w-full items-center gap-1.5 rounded-md border bg-background px-2 py-1 enabled:hover:bg-accent"
            onclick={() => onOpen(t.sessionId)}
          >
            <ProviderIcon codex={t.agent === 'codex'} decorative />
            <span class="font-medium">{agent}</span>
            <span class="min-w-0 flex-1 truncate text-left">{t.title}</span>
            <span
              class={cn(
                'shrink-0 rounded px-1.5 py-0.5 text-[0.6875rem] font-medium',
                t.state === 'needsYou'
                  ? 'bg-needs-you-500/20 text-needs-you-800 dark:text-needs-you-300'
                  : t.state === 'working'
                    ? 'bg-working-500/15 text-working-700 dark:text-working-300'
                    : t.state === 'ready'
                      ? 'bg-success-500/15 text-success-700 dark:text-success-300'
                      : t.state === 'failed' || t.state === 'interrupted'
                        ? 'bg-destructive/10 text-destructive'
                        : 'bg-muted text-muted-foreground',
              )}>{label}</span
            >
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</section>
