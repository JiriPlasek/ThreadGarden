<script lang="ts" module>
  /** Offering to turn on the agent's to-do tool where its session reported none. */
  export type TodoToolOffer = {
    /** Says what is off and where ("Claude Code's to-do tools are off on Desktop."). */
    text: string;
    /** Turns it on; rejects with a message to show. */
    turnOn: () => Promise<void>;
  };
</script>

<script lang="ts">
  import type { Checklist, ChecklistEntry } from '@threadgarden/protocol';
  import CircleIcon from '@lucide/svelte/icons/circle';
  import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
  import CircleDotIcon from '@lucide/svelte/icons/circle-dot';
  import LockIcon from '@lucide/svelte/icons/lock';
  import XIcon from '@lucide/svelte/icons/x';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { shortcut } from '#lib/shortcuts.js';
  import { cn } from '#lib/utils.js';

  /**
   * The Tasks panel: the agent's to-do list, as its tool calls left it
   * (Claude Code's TaskCreate and TaskUpdate, its TodoWrite, or Codex's plan;
   * `foldChecklist`). It sits with Activity, Files, Git and Processes on the
   * right; a drawer over a narrow chat; a sheet on the phone. Where the chat's
   * agent has no to-do tool, it offers to turn one on (`offer`).
   */
  let {
    checklist,
    agentName,
    offer,
    overlay = false,
    sheet = false,
    element = $bindable(null),
    onClose,
  }: {
    checklist: Checklist | null;
    agentName: string;
    offer?: TodoToolOffer | undefined;
    overlay?: boolean;
    sheet?: boolean;
    element?: HTMLElement | null;
    onClose: () => void;
  } = $props();

  const tasks = $derived(checklist?.showing !== 'todos');
  const entries = $derived(
    !checklist ? [] : checklist.showing === 'tasks' ? checklist.tasks : checklist.todos,
  );
  const done = $derived(entries.filter((e) => e.status === 'completed').length);
  const current = $derived(entries.filter((e) => e.status === 'in_progress'));
  const statusOf = $derived(new Map(entries.map((e) => [e.id, e.status])));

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

  let turningOn = $state(false);
  let offerError = $state<string | null>(null);
  let turnedOn = $state(false);
  const turnOn = async (): Promise<void> => {
    if (!offer || turningOn) return;
    turningOn = true;
    offerError = null;
    try {
      await offer.turnOn();
      turnedOn = true;
    } catch (err) {
      offerError = err instanceof Error ? err.message : String(err);
    } finally {
      turningOn = false;
    }
  };
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  bind:this={element}
  aria-label="Tasks"
  role={sheet ? 'dialog' : undefined}
  data-state={sheet ? 'open' : undefined}
  data-overlay={overlay || undefined}
  data-tasks-panel
  class={cn(
    'flex min-h-0 flex-col',
    sheet
      ? 'bg-background absolute inset-0 z-30'
      : overlay
        ? 'bg-background absolute inset-y-0 right-0 z-30 w-[var(--side-panel-w,min(18rem,90%))] border-l shadow-lg'
        : 'bg-muted/20 w-[var(--side-panel-w,min(18rem,40%))] shrink-0 border-l',
  )}
  onkeydown={(e) => {
    if ((overlay || sheet) && e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      onClose();
    }
  }}
>
  <div class="flex h-8 shrink-0 items-center gap-2 border-b pr-1.5 pl-3">
    <h2 class="shrink-0 text-xs font-semibold">Tasks</h2>
    {#if entries.length > 0}
      <span class="text-muted-foreground text-xs tabular-nums" data-tasks-progress>
        {done === entries.length ? `All ${entries.length} done` : `${done}/${entries.length} done`}
      </span>
      <span
        class="bg-muted relative h-1 min-w-8 flex-1 overflow-hidden rounded-full"
        aria-hidden="true"
      >
        <span
          class="bg-success-600 dark:bg-success-400 absolute inset-y-0 left-0 rounded-full"
          style:width="{(done / entries.length) * 100}%"
        ></span>
      </span>
    {:else}
      <span class="flex-1"></span>
    {/if}
    <IconButton
      label="Hide tasks"
      shortcut={sheet ? undefined : shortcut('tasks-toggle').combos[0]}
      side="left"
      onclick={onClose}
    >
      <XIcon />
    </IconButton>
  </div>

  <div class="min-h-0 flex-1 overflow-y-auto text-xs">
    {#if entries.length === 0}
      <div class="space-y-2 px-3 py-4" role="status">
        <p class="text-muted-foreground">No tasks yet.</p>
        <p class="text-muted-foreground">
          When {agentName} plans its work as a to-do list, the list shows here and follows the work as
          it goes.
        </p>
        {#if offer && !turnedOn}
          <div class="space-y-1.5 rounded-md border px-2.5 py-2" data-todo-offer>
            <p>{offer.text}</p>
            <button
              type="button"
              class="bg-background hover:bg-muted inline-flex h-6 items-center rounded border px-2 disabled:opacity-50"
              disabled={turningOn}
              onclick={() => void turnOn()}>Turn on</button
            >
            {#if offerError}
              <p class="text-destructive" role="alert">{offerError}</p>
            {/if}
          </div>
        {:else if turnedOn}
          <p data-todo-offer-done>
            Turned on: chats started from now on can keep a list, this one when it next starts.
          </p>
        {/if}
      </div>
    {:else}
      {#if current.length > 0}
        <div class="border-b px-3 py-2" data-tasks-current>
          {#each current as entry (entry.id)}
            <p class="font-medium">{entry.activeForm || entry.subject}</p>
          {/each}
        </div>
      {/if}
      <ul class="px-3 py-1.5" aria-label={tasks ? 'Task list' : 'Todo list'}>
        {#each entries as entry (entry.id)}
          {@const blockers = waitingOn(entry)}
          <li class="flex items-start gap-2 py-1" data-status={entry.status}>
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
            <div class="min-w-0 flex-1 break-words">
              <p>
                {#if tasks}
                  <span class="text-muted-foreground font-mono tabular-nums">#{entry.id}</span>
                {/if}
                <span
                  class={cn(
                    entry.status === 'completed' && 'text-muted-foreground line-through',
                    entry.status === 'in_progress' && 'font-medium',
                  )}>{entry.subject}</span
                >
                {#if !['pending', 'in_progress', 'completed'].includes(entry.status)}
                  <span class="text-muted-foreground font-mono">({entry.status})</span>
                {/if}
              </p>
              {#if entry.description && entry.status !== 'completed'}
                <p class="text-muted-foreground line-clamp-2" title={entry.description}>
                  {entry.description}
                </p>
              {/if}
              {#if blockers.length > 0 || entry.owner}
                <p class="text-muted-foreground">
                  {#if blockers.length > 0}after {blockers.map((b) => `#${b}`).join(', ')}{/if}
                  {#if entry.owner}<span class="bg-muted ml-1 rounded px-1">{entry.owner}</span
                    >{/if}
                </p>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</section>
