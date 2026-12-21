<script module lang="ts">
  // Split panes share one microphone.
  let active: AbortController | undefined;
</script>

<script lang="ts">
  import MicIcon from '@lucide/svelte/icons/mic';
  import SquareIcon from '@lucide/svelte/icons/square';
  import XIcon from '@lucide/svelte/icons/x';
  import { onDestroy } from 'svelte';
  import { dictation, isPhone } from '#lib/native.js';
  import ActionTooltip from '#lib/components/ActionTooltip.svelte';
  import { voice } from '#lib/voice.svelte.js';
  import { record } from './recording';
  import {
    acknowledgeModelReady,
    cancelModelDownload,
    downloadCancelled,
    modelDownload,
    startModelDownload,
  } from './model-download.svelte';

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
  let leftCheck: ReturnType<typeof setTimeout> | undefined;
  // First use: the offer to download the model, and this pane's own download.
  let offerBytes = $state<number | null>(null);
  let micButton = $state<HTMLButtonElement>();
  let visible = true;
  let destroyed = false;
  const mb = (bytes: number) => Math.round(bytes / 1_048_576);

  const reset = () => {
    clearInterval(timer);
    clearTimeout(leftCheck);
    if (finish) dictation.keepScreenOn(false);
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
    if (finish) dictation.keepScreenOn(false);
    finish?.();
    finish = null;
    status = 'Transcribing…';
  };

  const start = async () => {
    if (busy || disabled || modelDownload.state === 'running') return;
    acknowledgeModelReady();
    offerBytes = null;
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
      const check = await dictation.check();
      signal.throwIfAborted();
      if (check.state === 'unavailable') throw new Error(check.message);
      if (check.state === 'needs-model') {
        offerBytes = check.bytes;
        return;
      }
      const pcm = await record(
        signal,
        (done) => {
          finish = done;
          dictation.keepScreenOn(true);
          elapsed = 0;
          // Android's permission dialog may still be closing. Hidden for longer, the app was left.
          if (document.hidden)
            leftCheck = setTimeout(() => {
              if (document.hidden) cancel();
            }, 1000);
          timer = setInterval(() => {
            if (++elapsed >= 120) stop();
          }, 1000);
        },
        voice.microphone,
      );
      signal.throwIfAborted();
      stop();
      const transcript = (await dictation.transcribe(pcm, voice.language)).trim();
      if (!transcript) throw new Error('No speech detected. Try again.');
      if (!signal.aborted && !disabled) onText(transcript);
    } catch (error) {
      if (!signal.aborted) {
        onError(
          error instanceof DOMException && isPhone && error.name === 'NotAllowedError'
            ? "Allow the microphone for Threadgarden in Android's settings (App info → Permissions), then try again."
            : error instanceof DOMException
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

  const download = async () => {
    offerBytes = null;
    try {
      await startModelDownload();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== 'cancelled') onError(message);
      return;
    }
    if (downloadCancelled()) return;
    if (destroyed || document.hidden || disabled || !visible) return;
    void start();
  };
  const cancelDownload = () => {
    cancelModelDownload();
  };

  // The phone's buttons are finger-wide and leave the text no room beside them.
  const lineClass = isPhone
    ? 'order-first flex min-w-0 basis-full items-center gap-1 pl-1.5 *:[[role=status]]:flex-1'
    : 'contents';
  const modelLine = $derived(modelDownload.state !== 'idle' || offerBytes !== null);

  $effect(() => {
    if (disabled && busy) cancel();
  });
  // Where the pane sits decides whether a finished download starts recording.
  $effect(() => {
    if (!micButton || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry) visible = entry.isIntersecting;
    });
    observer.observe(micButton);
    return () => observer.disconnect();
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
  onDestroy(() => {
    destroyed = true;
    cancel();
  });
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
  // Esc cancels only while focus is on the offer or download controls.
  const escapeControls = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (modelDownload.state === 'running') cancelDownload();
    else offerBytes = null;
  };
  // A download started elsewhere makes this pane's offer stale.
  $effect(() => {
    if (modelDownload.state !== 'idle') offerBytes = null;
  });
</script>

<svelte:document
  onvisibilitychange={() => {
    // On the phone only a recording ends: Android's permission dialog hides the
    // app while the microphone opens, and transcribing needs no microphone.
    if (document.hidden && busy && (!isPhone || finish)) cancel();
  }}
/>

{#if !busy || finish}
  {@const label = finish ? 'Stop dictation' : 'Dictate message'}
  <ActionTooltip {label}>
    {#snippet children({ props })}
      <button
        {...props}
        bind:this={micButton}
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
  <span class={lineClass} data-dictation-line={isPhone || undefined}>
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
  </span>
{/if}
<!-- svelte-ignore a11y_no_static_element_interactions -->
<span
  class={modelLine ? lineClass : 'contents'}
  data-dictation-line={(isPhone && modelLine) || undefined}
  onkeydown={escapeControls}
>
  {#if modelDownload.state === 'running'}
    <span class="text-muted-foreground truncate text-xs tabular-nums" role="status">
      Downloading speech model…
      {modelDownload.total > 0
        ? `${mb(modelDownload.received)} / ${mb(modelDownload.total)}`
        : mb(modelDownload.received)} MB
    </span>
    <button
      type="button"
      class="hover:bg-muted flex size-7 shrink-0 items-center justify-center rounded-md"
      aria-label="Cancel download"
      title="Cancel download (Esc)"
      onclick={cancelDownload}
    >
      <XIcon class="size-4" aria-hidden="true" />
    </button>
  {:else if modelDownload.state === 'ready'}
    <span class="text-muted-foreground truncate text-xs" role="status">
      {isPhone
        ? 'Speech model ready. Tap the microphone.'
        : 'Speech model ready. Click the microphone to dictate.'}
    </span>
  {:else if offerBytes !== null}
    <span class="text-muted-foreground truncate text-xs" role="status">
      {isPhone
        ? `Needs a ${mb(offerBytes)} MB speech model`
        : `Dictation needs a speech model (${mb(offerBytes)} MB), downloaded once.`}
    </span>
    <button
      type="button"
      class="hover:bg-muted shrink-0 rounded-md px-2 py-1 text-xs font-medium"
      onclick={() => void download()}
    >
      Download
    </button>
    <button
      type="button"
      class="hover:bg-muted flex size-7 shrink-0 items-center justify-center rounded-md"
      aria-label="Not now"
      title="Not now (Esc)"
      onclick={() => (offerBytes = null)}
    >
      <XIcon class="size-4" aria-hidden="true" />
    </button>
  {/if}
</span>
