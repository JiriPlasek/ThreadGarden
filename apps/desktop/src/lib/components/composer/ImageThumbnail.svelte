<script lang="ts">
  import type { ImageRef } from '@threadgarden/protocol';
  import { dataUrl, thumbnails, type Thumbnail } from './thumbnails';

  /**
   * A tile's picture from the shared thumbnail cache: decoding a full screenshot for
   * every 56 px tile each time a virtual-list row mounts is what this avoids.
   */
  let {
    image,
    alt,
    class: className = '',
  }: { image: ImageRef; alt: string; class?: string } = $props();
  let src = $state<string | null>(null);
  $effect(() => {
    const current = image;
    const thumbnail = thumbnails.acquire(current);
    let live = true;
    // The cache keeps no image data, so a failed thumbnail falls back to this tile's own.
    const pick = (t: Thumbnail): string | null => t.url ?? (t.fallback ? dataUrl(current) : null);
    src = pick(thumbnail);
    if (src === null)
      void thumbnail.ready.then(() => {
        if (live) src = pick(thumbnail);
      });
    return () => {
      live = false;
      thumbnails.release(current);
    };
  });
</script>

<img
  src={src ?? undefined}
  {alt}
  decoding="async"
  loading="lazy"
  class={[className, !src && 'opacity-0']}
/>
