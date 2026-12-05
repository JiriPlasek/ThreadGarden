<script lang="ts">
  import { fileIcon, folderIcon, iconUrl } from '#lib/files/icons.js';
  import { cn } from '#lib/utils.js';

  /**
   * A file's or folder's icon (Material Icon Theme, `files/icons.ts`), by its
   * name; decorative, the name beside it says what it is. Icons too pale on
   * light looks show the theme's light variant there.
   */
  let {
    path,
    folder = false,
    open = false,
    class: className,
  }: {
    /** The file's or folder's path (or just its name). */
    path: string;
    folder?: boolean;
    /** A folder shown expanded. */
    open?: boolean;
    class?: string;
  } = $props();

  const icon = $derived(folder ? folderIcon(path, open) : fileIcon(path));
  const base = $derived(cn('size-3.5 shrink-0 select-none', className));
</script>

{#if icon.light}
  <img
    src={iconUrl(icon.light)}
    alt=""
    aria-hidden="true"
    draggable="false"
    data-file-icon={icon.light}
    class={cn(base, 'dark:hidden')}
  />
  <img
    src={iconUrl(icon.name)}
    alt=""
    aria-hidden="true"
    draggable="false"
    data-file-icon={icon.name}
    class={cn(base, 'hidden dark:block')}
  />
{:else}
  <img
    src={iconUrl(icon.name)}
    alt=""
    aria-hidden="true"
    draggable="false"
    data-file-icon={icon.name}
    class={base}
  />
{/if}
