<script lang="ts" module>
  import { SvelteMap } from 'svelte/reactivity';

  /** The list's open or closed state as the user last set it, per chat, while the app runs. */
  const chosen = new SvelteMap<string, boolean>();
</script>

<script lang="ts">
  import type { Checklist, ChecklistEntry } from '@threadgarden/protocol';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import CircleIcon from '@lucide/svelte/icons/circle';
  import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
  import CircleDotIcon from '@lucide/svelte/icons/circle-dot';
  import ListChecksIcon from '@lucide/svelte/icons/list-checks';
  import LockIcon from '@lucide/svelte/icons/lock';
  import { cn } from '#lib/utils.js';

  /**
   * The agent's to-do list above the composer: Claude Code's tasks
   * (TaskCreate, TaskUpdate) or its TodoWrite list, whichever it used last.
   * Closed, it is one line: progress and what the agent is on now. It starts
   * open while work remains and closed once every entry is done.
   */
  let { sessionId, checklist }: { sessionId: string; checklist: Checklist } = $props();

  const tasks = $derived(checklist.showing === 'tasks');
  const entries = $derived(tasks ? checklist.tasks : checklist.todos);
  const done = $derived(entries.filter((e) => e.status === 'completed').length);
  const allDone = $derived(entries.length > 0 && done === entries.length);
  const current = $derived(entries.find((e) => e.status === 'in_progress'));
  const statusOf = $derived(new Map(entries.map((e) => [e.id, e.status])));

  const open = $derived(chosen.get(sessionId) ?? !allDone);
  const toggle = (): void => {
    chosen.set(sessionId, !open);
  };

  /** Blockers not completed yet: an entry waiting on them can't start. */
  const waitingOn = (e: ChecklistEntry): string[] =>
    e.status === 'completed'
      ? []
      : e.blockedBy.filter((id) => statusOf.has(id) && statusOf.get(id) !== 'completed');

  const statusLabel = (status: string): string =>
    status === 'completed'
      ? 'Done'
      : status === 'in_progress'
        ? 'In progress'
        : status === 'pending'
          ? 'Pending'
          : status;
</script>

{#if entries.length > 0}
  <section
    class="rounded-md border text-xs"
    aria-label={tasks ? 'Tasks' : 'Todos'}
    data-checklist={checklist.showing}
  >
    <button
      type="button"
      class="hover:bg-muted/60 flex w-full min-w-0 items-center gap-2 rounded-md px-3 py-1.5 text-left"
      aria-expanded={open}
      onclick={toggle}
    >
      <ChevronRightIcon
        class={cn(
          'text-muted-foreground size-3.5 shrink-0 transition-transform',
          open && 'rotate-90',
        )}
        aria-hidden="true"
      />
      <ListChecksIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      <span class="shrink-0 font-medium">{tasks ? 'Tasks' : 'Todos'}</span>
      <span class="text-muted-foreground shrink-0 tabular-nums" data-checklist-progress>
        {allDone ? `All ${entries.length} done` : `${done}/${entries.length} done`}
      </span>
      <span
        class="bg-muted relative h-1 w-16 shrink-0 overflow-hidden rounded-full"
        aria-hidden="true"
      >
        <span
          class="bg-success-600 dark:bg-success-400 absolute inset-y-0 left-0 rounded-full"
          style:width="{(done / entries.length) * 100}%"
        ></span>
      </span>
      {#if current && !open}
        <span class="min-w-0 truncate" data-checklist-current>
          {current.activeForm || current.subject}
        </span>
      {/if}
    </button>
    {#if open}
      <ul class="max-h-56 overflow-y-auto px-3 pb-2" aria-label={tasks ? 'Tasks' : 'Todos'}>
        {#each entries as entry (entry.id)}
          {@const blockers = waitingOn(entry)}
          <li
            class="flex items-start gap-2 py-0.5"
            title={entry.description}
            data-status={entry.status}
          >
            {#if entry.status === 'completed'}
              <CircleCheckIcon
                class="text-success-600 dark:text-success-400 mt-px size-3.5 shrink-0"
                aria-label={statusLabel(entry.status)}
              />
            {:else if entry.status === 'in_progress'}
              <CircleDotIcon
                class="text-needs-you-600 dark:text-needs-you-400 mt-px size-3.5 shrink-0"
                aria-label={statusLabel(entry.status)}
              />
            {:else if blockers.length > 0}
              <LockIcon
                class="text-muted-foreground mt-px size-3.5 shrink-0"
                aria-label="Blocked"
              />
            {:else}
              <CircleIcon
                class="text-muted-foreground mt-px size-3.5 shrink-0"
                aria-label={statusLabel(entry.status)}
              />
            {/if}
            {#if tasks}
              <span class="text-muted-foreground shrink-0 font-mono tabular-nums">#{entry.id}</span>
            {/if}
            <span class="min-w-0 flex-1 break-words">
              <span
                class={cn(
                  entry.status === 'completed' && 'text-muted-foreground line-through',
                  entry.status === 'in_progress' && 'font-medium',
                )}>{entry.subject}</span
              >
              {#if entry.status === 'in_progress' && entry.activeForm}
                <span class="text-muted-foreground"> · {entry.activeForm}</span>
              {/if}
              {#if blockers.length > 0}
                <span class="text-muted-foreground">
                  · after {blockers.map((b) => `#${b}`).join(', ')}</span
                >
              {/if}
              {#if !['pending', 'in_progress', 'completed'].includes(entry.status)}
                <span class="text-muted-foreground font-mono">({entry.status})</span>
              {/if}
            </span>
            {#if entry.owner}
              <span class="bg-muted text-muted-foreground shrink-0 rounded px-1.5">
                {entry.owner}
              </span>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}
