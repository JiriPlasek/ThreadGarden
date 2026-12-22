<script lang="ts">
  import BranchIcon from '@lucide/svelte/icons/git-branch';
  import { untrack } from 'svelte';
  import { sequenceTitle } from '#lib/components/vcs/changes.js';
  import { gitStatusFor, markVisible } from '#lib/git/git-status.svelte.js';
  import { useApp } from '#lib/state/context.js';
  import BarTip from './BarTip.svelte';
  import { barButton } from './MachineChip.svelte';
  import { toned } from './tone';

  /**
   * The branch of the chat in front and how many files changed there, from the
   * store its Git panel uses: this counts as a panel that shows it
   * (`markVisible`), so it is as fresh as the panel. A detached HEAD goes by
   * its commit. A click opens that panel. Gone with no chat in front, or none
   * in a repository.
   */
  const { interaction, tabs } = useApp();

  const chat = $derived(tabs.active);
  $effect(() => {
    const key = chat;
    if (key !== null) return untrack(() => markVisible(key));
  });

  // In two steps: one that may make the store and reads it too would never hear it change.
  const store = $derived(chat === null ? null : gitStatusFor(chat));
  const status = $derived(store?.status ?? null);
  const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;
</script>

{#if chat !== null && status}
  {@const branch = status.branch ?? status.head?.slice(0, 7) ?? 'no commits'}
  {@const changes = status.entries.length}
  {@const more = status.truncated ? '+' : ''}
  {@const files =
    changes === 0 ? 'no changes' : `${changes}${more} changed ${changes === 1 ? 'file' : 'files'}`}
  <BarTip>
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class="{barButton} gap-1 tabular-nums"
        aria-label="Git: {branch}, {files}"
        onclick={() => (interaction.gitPanelFor = chat)}
      >
        <BranchIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        <span class="max-w-48 truncate" data-words>{branch}</span>
        <!-- In short the number stands for the item, so it is there for a clean tree too. -->
        <span class="text-muted-foreground" data-brief={changes === 0 || undefined}
          >±{changes}{more}</span
        >
      </button>
    {/snippet}
    <p>
      <span class="font-medium break-all"
        >{status.branch ?? (status.head ? `Detached at ${branch}` : branch)}</span
      >{#if status.upstream && !status.upstreamGone}<span class="text-muted-foreground"
          >{` · tracking ${status.upstream}`}</span
        >{/if}
    </p>
    <p class="text-muted-foreground">
      {[
        changes === 0 ? 'No changes' : files,
        ...(status.ahead > 0 ? [`${status.ahead} ahead`] : []),
        ...(status.behind > 0 ? [`${status.behind} behind`] : []),
      ].join(' · ')}
    </p>
    {#if status.state !== 'none'}
      <p {...toned('amber')}>{sequenceTitle(status)}</p>
    {/if}
  </BarTip>
{/if}
