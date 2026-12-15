<script module lang="ts">
  // Split panes share one microphone.
  let active: AbortController | undefined;
</script>

<script lang="ts">
  import MicIcon from '@lucide/svelte/icons/mic';
  import SquareIcon from '@lucide/svelte/icons/square';
  import XIcon from '@lucide/svelte/icons/x';
  import { onDestroy } from 'svelte';
  import { dictation } from '#lib/native.js';
  import ActionTooltip from '#lib/components/ActionTooltip.svelte';
  import { record } from './recording';

  let {
    busy = $bindable(false),
    disabled,
    onText,
    onError,
  }: {
    busy: boolean;
    disabled: boolean;
    onText: (text: string) => void;
    onError: (message: string | null) => void;
  } = $props();

  let indicator = $state<HTMLSpanElement>();
  let session: AbortController | undefined;
  let finish = $state<(() => void) | null>(null);
  let status = $state('');
  let elapsed = $state(0);
  let timer: ReturnType<typeof setInterval> | undefined;

  const reset = () => {
    clearInterval(timer);
    if (session === active) active = undefined;
    session = undefined;
    finish = null;
    busy = false;
  };

  const cancel = () => {
    session?.abort();
    reset();
  };

  const stop = () => {
    clearInterval(timer);
    finish?.();
    finish = null;
    status = 'Transcribing…';
  };

  const start = async () => {
    if (busy || disabled) return;
    if (active) {
      onError('Finish dictation in the other chat first.');
      return;
    }
    onError(null);
    busy = true;
    status = 'Starting microphone…';
    session = new AbortController();
    active = session;
    const { signal } = session;
    try {
      await dictation.check();
      signal.throwIfAborted();
      const pcm = await record(signal, (done) => {
        finish = done;
        elapsed = 0;
        timer = setInterval(() => {
          if (++elapsed >= 120) stop();
        }, 1000);
      });
      signal.throwIfAborted();
      stop();
      const transcript = (await dictation.transcribe(pcm)).trim();
      if (!transcript) throw new Error('No speech detected. Try again.');
      if (!signal.aborted && !disabled) onText(transcript);
    } catch (error) {
      if (!signal.aborted) {
        onError(
          error instanceof DOMException
            ? 'Could not record audio. Check your microphone and its permissions.'
            : error instanceof Error
              ? error.message
              : String(error),
        );
      }
    } finally {
      if (!signal.aborted) reset();
    }
  };

  $effect(() => {
    if (disabled && busy) cancel();
  });
  // A chat can stay mounted while hidden behind another tab.
  $effect(() => {
    if (!indicator || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting) cancel();
    });
    observer.observe(indicator);
    return () => observer.disconnect();
  });
  onDestroy(cancel);
  const escape = (event: KeyboardEvent) => {
    if (busy && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  };
  $effect(() => {
    if (!busy) return;
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  });
</script>

<svelte:document
  onvisibilitychange={() => {
    if (document.hidden && busy) cancel();
  }}
/>

{#if !busy || finish}
  {@const label = finish ? 'Stop dictation' : 'Dictate message'}
  <ActionTooltip {label}>
    {#snippet children({ props })}
      <button
        {...props}
        type="button"
        aria-label={label}
        {disabled}
        class="flex size-7 shrink-0 items-center justify-center rounded-md disabled:opacity-40 {finish
          ? 'bg-destructive/10 text-destructive'
          : 'text-muted-foreground hover:text-foreground hover:bg-muted'}"
        onmousedown={(e) => e.preventDefault()}
        onclick={() => (finish ? stop() : void start())}
      >
        {#if finish}
          <SquareIcon class="size-3.5 fill-current" aria-hidden="true" />
        {:else}
          <MicIcon class="size-4" aria-hidden="true" />
        {/if}
      </button>
    {/snippet}
  </ActionTooltip>
{/if}
{#if busy}
  <span
    bind:this={indicator}
    class="text-muted-foreground truncate text-xs tabular-nums"
    role="status"
  >
    {#if finish}Recording {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(
        2,
        '0',
      )}{:else}{status}{/if}
  </span>
  <button
    type="button"
    class="hover:bg-muted flex size-7 shrink-0 items-center justify-center rounded-md"
    aria-label="Cancel dictation"
    title="Cancel dictation (Esc)"
    onclick={cancel}
  >
    <XIcon class="size-4" aria-hidden="true" />
  </button>
{/if}
