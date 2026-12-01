<script lang="ts">
  import type { ImageRef } from '@threadgarden/protocol';
  import AttachmentPreview from './AttachmentPreview.svelte';
  import { onDestroy } from 'svelte';
  import { canScroll, gestureStartedIn, trackWheelGestures, wheelPixels } from './wheel';
  let {
    label,
    image,
    text,
    missing = false,
    tile = false,
    tabbable = true,
    ariaLabel = label,
  }: {
    label: string;
    image?: ImageRef;
    text?: string;
    missing?: boolean;
    tile?: boolean;
    tabbable?: boolean;
    ariaLabel?: string;
  } = $props();
  let anchor = $state<{ left: number; top: number } | null>(null);
  let pinned = $state(false);
  let scrollElement = $state<HTMLPreElement | null>(null);
  let button = $state<HTMLButtonElement | null>(null);
  let previewElement = $state<HTMLDivElement | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const keep = (): void => clearTimeout(timer);
  const hide = (): void => {
    keep();
    if (!pinned)
      timer = setTimeout(() => {
        if (!pinned) anchor = null;
      }, 180);
  };
  onDestroy(keep);
  trackWheelGestures();
  const show = (event: Event): void => {
    if (pinned) return;
    keep();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    anchor = { left: rect.left, top: rect.top - 6 };
  };
  $effect(() => {
    if (!anchor) return;
    const outside = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        (button?.contains(event.target) || previewElement?.contains(event.target))
      )
        return;
      pinned = false;
      anchor = null;
    };
    document.addEventListener('pointerdown', outside, true);
    const escape = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        pinned = false;
        anchor = null;
      }
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  });
</script>

<button
  bind:this={button}
  type="button"
  data-attachment-badge
  class={tile
    ? 'relative block size-14 overflow-hidden rounded border bg-background text-left'
    : 'rounded bg-sky-500/15 px-0.5 text-sky-900 dark:text-sky-200'}
  aria-label={ariaLabel}
  tabindex={tabbable ? undefined : -1}
  onmouseenter={show}
  onmouseleave={hide}
  onfocus={show}
  onblur={() => {
    if (!pinned) anchor = null;
  }}
  onkeydown={(e) => {
    if (e.key === 'Escape') {
      pinned = false;
      anchor = null;
    }
  }}
  onclick={(e) => {
    show(e);
    keep();
    pinned = true;
  }}
  onwheel={(e) => {
    // A chat scrolled past the badge mid-gesture keeps scrolling; the wheel only
    // moves the preview when it started here and the preview has room to move.
    // Ctrl+wheel is the pinch-zoom gesture: leave it to the webview.
    if (text === undefined || e.ctrlKey || !gestureStartedIn(e.currentTarget)) return;
    show(e);
    if (!scrollElement) return;
    const pixels = wheelPixels(e, scrollElement.clientHeight);
    if (!canScroll(scrollElement, pixels)) return;
    e.preventDefault();
    scrollElement.scrollTop += pixels;
  }}
>
  {#if tile}
    <span
      aria-hidden="true"
      class="pointer-events-none block h-full overflow-hidden p-1 font-mono text-[0.375rem] leading-tight whitespace-pre-wrap"
      >{text?.slice(0, 180)}</span
    >
    <span
      aria-hidden="true"
      class="absolute inset-x-0 bottom-0 bg-background/95 px-1 text-[0.625rem] font-medium"
      >{label}</span
    >
  {:else}{label}{/if}
</button>
{#if anchor}
  <AttachmentPreview
    {label}
    {image}
    {text}
    {missing}
    {...anchor}
    anchor={button ?? undefined}
    onmouseenter={keep}
    onmouseleave={hide}
    bind:scrollElement
    bind:element={previewElement}
  />
{/if}
