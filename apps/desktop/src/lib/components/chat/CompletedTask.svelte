<script lang="ts">
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import type { CompletedTaskSummary } from './concise';
  import { finishedAt, fullTime } from '#lib/format/time.js';
  import { elapsed, tokens } from './format';
  import TaskStatusIcon from './TaskStatusIcon.svelte';

  /**
   * A finished subagent or background task in Turns: one line with its outcome
   * and when it ended (as a turn's end line says it), opening to its summary.
   * `open` comes from the list's memory, so it stays
   * as left when the row is scrolled out of its box and back. Where it is
   * narrow (the phone, a split) the outcome goes on a line below the name.
   */
  let {
    task,
    open = false,
    onToggle,
  }: {
    task: CompletedTaskSummary;
    open?: boolean;
    onToggle?: (open: boolean) => void;
  } = $props();

  /** "6:04 AM" (with the day when it was not today); empty when its end is unknown. */
  const ended = $derived(task.endedAt === undefined ? '' : finishedAt(task.endedAt));
</script>

<details
  data-concise-task
  class="group @container rounded-md border text-xs"
  {open}
  ontoggle={(e) => onToggle?.(e.currentTarget.open)}
>
  <summary
    class="hover:bg-muted/60 flex cursor-pointer list-none items-center gap-x-1.5 rounded-md px-2 py-1 @max-xl:flex-wrap [&::-webkit-details-marker]:hidden"
  >
    <ChevronRightIcon
      class="text-muted-foreground size-4 shrink-0 transition-transform group-open:rotate-90"
      aria-hidden="true"
    />
    <TaskStatusIcon {task} />
    <span class="min-w-0 truncate font-medium @max-xl:flex-1" data-task-name
      >{task.description}</span
    >
    <span class="text-muted-foreground shrink-0 @max-xl:w-full @max-xl:pl-11">
      {task.status === 'unknown'
        ? 'Finished, outcome unknown'
        : task.status === 'completed'
          ? 'Completed'
          : task.status === 'failed'
            ? 'Failed'
            : 'Stopped'}
      {#if task.durationMs !== undefined}
        · {elapsed(task.durationMs)}{/if}
      {#if task.tokens !== undefined}
        · {tokens(task.tokens)} tokens{/if}
      {#if task.model}
        · {task.model}{/if}
      {#if ended}
        · <time datetime={new Date(task.endedAt!).toISOString()} title={fullTime(task.endedAt!)}
          >{ended}</time
        >{/if}
    </span>
  </summary>
  {#if task.summary && task.summary !== task.description}
    <div class="border-t px-2 py-1 break-words whitespace-pre-wrap">{task.summary}</div>
  {/if}
</details>
