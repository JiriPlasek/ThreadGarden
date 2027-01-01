<script lang="ts">
  import { tick, untrack } from 'svelte';
  import type { ChatThread, ChatThreadDiff } from '@threadgarden/protocol';
  import { RequestError } from '#lib/service/client.js';
  import type { Api } from '#lib/state/api.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';

  let {
    api,
    item,
    onClose,
    online = true,
  }: {
    api: Api;
    item: ChatThread;
    onClose: () => void;
    online?: boolean;
  } = $props();

  let open = $state(true);
  let files = $state.raw<ChatThreadDiff['files']>([]);
  let path = $state('');
  let patch = $state('');
  const pageSize = 300;
  let shown = $state(pageSize);
  const lines = $derived(patch.split('\n', shown + 1));
  const tone = (line: string): string =>
    line.startsWith('+')
      ? 'bg-success-500/12 text-success-950 dark:text-success-100'
      : line.startsWith('-')
        ? 'bg-danger-500/12 text-danger-950 dark:text-danger-100'
        : line.startsWith('@@')
          ? 'bg-muted text-muted-foreground'
          : '';
  let error = $state('');
  let markError = $state('');
  let loading = $state(false);
  let generation = 0;
  let marked = false;
  let closed = false;

  // A sessions.changed event can replace the whole row as soon as the review
  // is recorded. Keep the selected file and any in-flight patch through that.
  const availableId = $derived(online && item.worktree === 'present' ? item.sessionId : null);

  const mark = async () => {
    if (
      marked ||
      closed ||
      !open ||
      !online ||
      item.state !== 'ready' ||
      item.worktree !== 'present'
    )
      return;
    marked = true;
    markError = '';
    try {
      await api.request('chatThreads.reviewed', { sessionId: item.sessionId });
    } catch {
      marked = false;
      markError = 'Could not mark this thread as reviewed.';
    }
  };

  const read = async (file?: string, acknowledge = true): Promise<void> => {
    const id = item.sessionId;
    const ready = item.state === 'ready';
    const mine = ++generation;
    path = file ?? '';
    error = patch = '';
    shown = pageSize;
    loading = true;
    try {
      const result = await api.request('chatThreads.diff', {
        sessionId: id,
        ...(file !== undefined && { path: file }),
      });
      if (closed || !open || generation !== mine || id !== item.sessionId) return;
      files = result.files;
      patch = result.diff ?? '';
      loading = false;
      if (acknowledge && ready && file === undefined) {
        await tick();
        if (mine === generation && item.sessionId === id) void mark();
      }
    } catch (e) {
      if (mine !== generation || closed || !open) return;
      if (file !== undefined && e instanceof RequestError && e.code === 'NOT_FOUND') {
        // A later turn can undo a file's changes while this list is open.
        await read(undefined, false);
        return;
      }
      error = e instanceof Error ? e.message : String(e);
    } finally {
      if (mine === generation) loading = false;
    }
  };
  $effect(() => {
    if (availableId) untrack(() => void read());
    return () => {
      generation++;
    };
  });
  $effect(() => () => {
    closed = true;
  });
</script>

<Dialog.Root
  bind:open
  onOpenChange={(value) => {
    if (!value) {
      closed = true;
      onClose();
    }
  }}
>
  <Dialog.Content class="flex max-h-[90dvh] flex-col gap-3 p-4 sm:max-w-4xl">
    <Dialog.Header class="min-w-0 pr-7 text-left">
      <Dialog.Title class="truncate">Review · {item.title}</Dialog.Title>
      <Dialog.Description class="break-all"
        >{item.branch} · Changes since {item.base.slice(0, 8)}</Dialog.Description
      >
    </Dialog.Header>
    {#if !online || item.worktree === 'removed'}
      <p role="status">{!online ? 'Reconnect to review changes.' : 'The worktree was removed.'}</p>
    {:else}
      {#if markError && item.state === 'ready'}
        <p role="alert">{markError} <button class="underline" onclick={mark}>Try again</button></p>
      {/if}
      {#if error}
        <p role="alert">
          {error} <button class="underline" onclick={() => read()}>Refresh files</button>
        </p>
      {/if}
      <div class="grid min-h-0 gap-3 overflow-y-auto sm:grid-cols-[minmax(12rem,1fr)_2fr]">
        <div class="min-w-0 overflow-y-auto">
          {#each files as f (f.path)}
            <button
              type="button"
              class="hover:bg-muted aria-pressed:bg-muted flex w-full items-center gap-2 rounded px-2 py-2 text-left text-xs"
              aria-pressed={path === f.path}
              onclick={() => read(f.path)}
            >
              <span class="min-w-0 flex-1 break-all">{f.path}</span>
              <span class="text-success-700 dark:text-success-400">+{f.added}</span>
              <span class="text-destructive">−{f.removed}</span>
            </button>
          {/each}
        </div>
        {#if loading}<p role="status">Loading changes…</p>
        {:else if !error && !files.length}<p>No changes since this thread started.</p>
        {:else if !error && !path}<p class="text-muted-foreground">
            Select a file to see its changes.
          </p>
        {:else if !error}
          <div class="min-w-0 overflow-auto rounded-md border">
            {#if patch}
              <pre
                class="min-w-max py-2 font-mono text-xs leading-5 whitespace-pre">{#each lines.slice(0, shown) as line, i (i)}<span
                    class="block min-h-5 px-3 {tone(line)}">{line}</span
                  >{/each}</pre>
              {#if lines.length > shown}
                <button class="m-2 text-xs underline" onclick={() => (shown += pageSize)}
                  >Show more lines</button
                >
              {/if}
            {:else}
              <p class="p-3 text-xs">No text patch available.</p>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
