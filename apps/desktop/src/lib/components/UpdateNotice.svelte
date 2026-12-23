<script lang="ts">
  import DownloadIcon from '@lucide/svelte/icons/download';
  import XIcon from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openExternal } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { RELEASES_URL } from '#lib/state/updates.svelte.js';

  /**
   * The bottom bar's update notice (releases spec §6): quiet, dismissible,
   * never a popup. `onRestart` asks before it stops anything (`UpdateConfirm`);
   * deb and rpm installs get a download link instead. In short: the version,
   * its button and ×. One line on the bar, as many as it takes in the panel of "⋯".
   */
  let { onRestart }: { onRestart: () => void } = $props();

  const { updates } = useApp();

  const version = $derived(updates.available?.version ?? '');
  const releaseUrl = $derived(`${RELEASES_URL}/tag/v${version}`);
  const shown = $derived(
    updates.available !== null &&
      !updates.dismissed &&
      (updates.phase === 'available' ||
        updates.phase === 'downloading' ||
        updates.phase === 'ready' ||
        updates.phase === 'installing'),
  );
  const busy = $derived(updates.phase !== 'available');
</script>

{#if shown}
  <div class="flex flex-wrap items-center gap-1 px-1 whitespace-normal" role="status">
    {#if updates.phase === 'downloading'}
      <span class="text-muted-foreground tabular-nums"
        ><span data-words>{'Downloading update… '}</span>{updates.progress ?? 0}%</span
      >
    {:else if busy}
      <span class="text-muted-foreground">Installing<span data-words>{' update'}</span>…</span>
    {:else}
      {#if updates.lastError}
        <span class="text-destructive" role="alert" title={updates.lastError}
          ><span data-words>{updates.lastError}</span><span data-brief>Update failed</span></span
        >
      {:else}
        <span title="Threadgarden {version} is available."
          ><span data-words>{'Threadgarden '}</span>{version}<span data-words>
            {' is available.'}</span
          ></span
        >
      {/if}
      {#if updates.canSelfUpdate}
        <Button variant="ghost" size="xs" onclick={onRestart}>Restart to update</Button>
      {:else}
        <Button variant="ghost" size="xs" onclick={() => void openExternal(releaseUrl)}>
          <DownloadIcon aria-hidden="true" />
          Download
        </Button>
      {/if}
      <span data-words>
        <Button variant="ghost" size="xs" onclick={() => void openExternal(releaseUrl)}>
          What's new
        </Button>
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="Dismiss update notice"
        onclick={() => updates.dismiss()}
      >
        <XIcon aria-hidden="true" />
      </Button>
    {/if}
  </div>
{/if}
