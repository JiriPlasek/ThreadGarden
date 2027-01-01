<script lang="ts">
  import { untrack } from 'svelte';
  import type { ChatThread } from '@threadgarden/protocol';
  import XIcon from '@lucide/svelte/icons/x';
  import RefreshIcon from '@lucide/svelte/icons/refresh-cw';
  import { agentNameOf } from '#lib/runtime.js';
  import { useScope } from '#lib/state/context.js';
  import {
    ChatThreads,
    canStopThread,
    canMoveStopped,
    moveStopped,
    threadGroups,
  } from '#lib/state/chat-threads.svelte.js';
  import ConfirmDialog from '../ConfirmDialog.svelte';
  import ProviderIcon from '../layout/ProviderIcon.svelte';
  import ThreadReview from './ThreadReview.svelte';

  let {
    coordinatorId,
    onOpen,
    onClose,
    element = $bindable(null),
    overlay = false,
    sheet = false,
    standalone = false,
  }: {
    coordinatorId: string;
    onOpen: (id: string) => void;
    onClose: () => void;
    element?: HTMLElement | null;
    overlay?: boolean;
    sheet?: boolean;
    standalone?: boolean;
  } = $props();

  const { api } = useScope();
  const group = $derived(new ChatThreads(api, coordinatorId));
  $effect(() => {
    const current = group;
    return untrack(() => current.watch());
  });
  const active = $derived(group.items.filter(canStopThread));
  const unstarted = $derived(group.items.filter((t) => canMoveStopped(t) && !t.summary));
  const toArchive = $derived(unstarted.filter((t) => !t.archived));
  const archived = $derived(unstarted.filter((t) => t.archived));
  const groups = $derived(
    threadGroups.map(([label, states]) => ({
      label,
      rows: group.items.filter(
        (t) =>
          states.some((s) => s === t.state) && !(canMoveStopped(t) && !t.summary && t.archived),
      ),
    })),
  );
  const disabled = $derived(!group.online || !!group.error);
  let stopAll = $state(false);
  let stopping = $state('');
  let moving = $state(false);
  let error = $state('');
  let reviewId = $state('');
  const review = $derived(group.items.find((t) => t.sessionId === reviewId));
  $effect(() => {
    if (disabled || review?.worktree !== 'present') reviewId = '';
    if (!group.online) stopAll = false;
  });
  const stop = async (id: string) => {
    if (stopping) return;
    stopping = id;
    error = '';
    try {
      await group.stop(id);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      stopping = '';
    }
  };
  const move = async (rows: ChatThread[], bucket: 'active' | 'archived') => {
    if (moving) return;
    moving = true;
    error = '';
    try {
      await moveStopped(api, rows, bucket);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      await group.refresh();
      moving = false;
    }
  };
  const button =
    'rounded-md border bg-background px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50';
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  aria-label="Threads"
  data-threads-panel
  bind:this={element}
  role={sheet ? 'dialog' : undefined}
  data-state={sheet ? 'open' : undefined}
  class="flex min-h-0 flex-col {standalone
    ? 'flex-1'
    : sheet
      ? 'absolute inset-0 z-30 bg-background'
      : overlay
        ? 'absolute inset-y-0 right-0 z-30 w-[var(--side-panel-w,min(18rem,90%))] border-l bg-background shadow-lg'
        : 'bg-muted/20 w-[var(--side-panel-w,min(18rem,40%))] shrink-0 border-l'}"
  onkeydown={(e) => {
    if ((overlay || sheet) && e.key === 'Escape' && !e.defaultPrevented && !review && !stopAll) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  }}
>
  <div class="flex items-center gap-2 border-b px-3 py-2 text-sm">
    <strong class="mr-auto font-medium"
      >Threads <span class="text-muted-foreground tabular-nums"
        >{group.items.length - archived.length}</span
      ></strong
    >
    {#if active.length}
      <button
        class="{button} text-destructive"
        disabled={disabled || !!stopping}
        onclick={() => (stopAll = true)}>Stop all</button
      >
    {/if}
    <button
      class="hover:bg-muted rounded p-1"
      aria-label="Refresh threads"
      disabled={!group.online || group.loading}
      onclick={group.refresh}><RefreshIcon class="size-3.5" /></button
    >
    {#if !standalone}<button
        class="hover:bg-muted rounded p-1"
        aria-label="Hide threads"
        onclick={onClose}><XIcon class="size-4" /></button
      >{/if}
  </div>
  <div data-thread-scroll class="min-h-0 flex-1 overflow-y-auto p-3 text-xs">
    {#if !group.online}<p role="status">Reconnect to manage these threads.</p>
    {:else if group.error || error}<p class="text-destructive mb-2" role="alert">
        {group.error || error}
      </p>
    {:else if !group.items.length}<p role="status">
        {group.loading ? 'Loading threads…' : 'No threads in this chat.'}
      </p>{/if}
    {#each groups as { label, rows } (label)}
      {#if rows.length}
        <div class="mb-2 flex flex-wrap items-center justify-between gap-1">
          <h3 class="text-muted-foreground font-medium">{label} · {rows.length}</h3>
          {#if label === 'Stopped' && toArchive.length > 1}
            <button
              class={button}
              disabled={disabled || moving}
              onclick={() => move(toArchive, 'archived')}
              >Archive unstarted ({toArchive.length})</button
            >
          {/if}
        </div>
        <ul class="mb-4 grid gap-2">
          {#each rows as t (t.sessionId)}
            <li data-session-id={t.sessionId} class="min-w-0 rounded-lg border bg-background p-3">
              <div class="text-muted-foreground mb-1 flex flex-wrap items-center gap-1.5">
                <ProviderIcon codex={t.agent === 'codex'} decorative />
                <span>{agentNameOf(t.agent)}</span>
                {#if t.effort}
                  <span class="break-words">· Initial effort {t.effort}</span>
                {/if}
              </div>
              <p class="font-medium break-words [overflow-wrap:anywhere]">{t.title}</p>
              {#if t.branch}<p class="text-muted-foreground mt-1 font-mono break-all">
                  {t.branch}
                </p>{/if}
              {#if t.summary ? t.summary.bucket === 'archived' : t.archived}<p class="mt-1">
                  Archived{t.worktree === 'present' ? ' · Worktree present' : ''}
                </p>{/if}
              {#if t.worktree === 'removed' && t.branch}
                <p class="mt-1">
                  Worktree removed{t.branchKept === true
                    ? ' · Branch kept'
                    : t.branchKept === false
                      ? ' · Branch removed'
                      : ''}
                </p>
              {/if}
              {#if t.state === 'failed' || t.state === 'interrupted'}<p class="mt-1">
                  {t.state === 'failed' ? 'Failed' : 'Interrupted'}
                </p>{/if}
              {#if t.error}<p class="text-destructive mt-1 break-words">{t.error}</p>{/if}
              {#if t.changes}
                <p class="text-muted-foreground mt-1 tabular-nums">
                  {t.changes.files}
                  {t.changes.files === 1 ? 'file' : 'files'} ·
                  <span class="text-success-700 dark:text-success-400">+{t.changes.added}</span>
                  −{t.changes.removed}{t.changes.uncommitted ? ' · Uncommitted' : ''}
                </p>
              {:else if t.state === 'ready'}<p class="text-muted-foreground mt-1">
                  Change count unavailable
                </p>{/if}
              <div class="mt-2 flex flex-wrap gap-1.5">
                {#if canMoveStopped(t) && !t.summary}
                  <span class="text-muted-foreground self-center">Never started</span>
                  <button
                    class="{button} ml-auto"
                    disabled={disabled || moving}
                    onclick={() => move([t], 'archived')}>Archive</button
                  >
                {/if}
                {#if t.summary}
                  <button class={button} {disabled} onclick={() => onOpen(t.sessionId)}
                    >{t.state === 'needsYou' ? 'Answer' : 'Open'}</button
                  >
                {/if}
                {#if t.worktree === 'present' && t.state !== 'queued'}
                  <button class={button} {disabled} onclick={() => (reviewId = t.sessionId)}
                    >Review</button
                  >
                {/if}
                {#if canStopThread(t) || (t.state === 'stopped' && t.error && t.summary?.live)}
                  <button
                    class="{button} ml-auto"
                    disabled={disabled || !!stopping}
                    onclick={() => stop(t.sessionId)}
                    >{stopping === t.sessionId ? 'Stopping…' : 'Stop'}</button
                  >
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {/each}
    {#if archived.length}
      <details>
        <summary class="text-muted-foreground cursor-pointer py-1 font-medium"
          >Archived before starting · {archived.length}</summary
        >
        <ul class="mt-1 grid gap-2">
          {#each archived as t (t.sessionId)}
            <li data-session-id={t.sessionId} class="flex items-center justify-between gap-2">
              <span class="min-w-0 break-words [overflow-wrap:anywhere]">{t.title}</span>
              <button
                class={button}
                disabled={disabled || moving}
                onclick={() => move([t], 'active')}>Restore</button
              >
            </li>
          {/each}
        </ul>
      </details>
    {/if}
  </div>
</section>
<ConfirmDialog
  bind:open={stopAll}
  title="Stop all threads?"
  destructive
  confirmLabel="Stop all"
  description={`Stop ${active.filter((t) => t.state !== 'queued').length} working or waiting and drop ${active.filter((t) => t.state === 'queued').length} queued. Changes stay on their branches.`}
  onConfirm={() => group.stop()}
/>
{#if review}
  <ThreadReview {api} item={review} online={!disabled} onClose={() => (reviewId = '')} />
{/if}
