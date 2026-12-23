<script lang="ts">
  import BotIcon from '@lucide/svelte/icons/bot';
  import StatusIcon from '#lib/components/layout/StatusIcon.svelte';
  import { useApp } from '#lib/state/context.js';
  import BarTip from './BarTip.svelte';
  import { barButton } from './MachineChip.svelte';

  /**
   * How many agents work and how many chats wait for the user, on every
   * machine: the numbers beside Running and Needs you in the left column, so
   * the two never disagree. In short: their icons and the numbers.
   */
  const { places, power } = useApp();

  const working = $derived(places.counts.running);
  const waiting = $derived(power.needsYouCount(places.counts.needsYou));
  const waits = $derived(waiting === 1 ? 'needs you' : 'need you');
  const name = $derived.by(() => {
    const parts = [
      ...(working > 0 ? [`${working} working`] : []),
      ...(waiting > 0 ? [`${waiting} ${waits}`] : []),
    ];
    return parts.length > 0 ? `Agents: ${parts.join(', ')}` : 'No agents working';
  });
</script>

<BarTip>
  {#snippet trigger(props)}
    <button
      {...props}
      type="button"
      class="{barButton} gap-1 tabular-nums"
      aria-label={name}
      onclick={() => places.select({ kind: waiting > 0 ? 'needsYou' : 'running' })}
    >
      {#if working > 0}
        <StatusIcon status="working" decorative />
        <span>{working}<span data-words>{' working'}</span></span>
      {/if}
      {#if working > 0 && waiting > 0}
        <span class="text-muted-foreground" data-words>·</span>
      {/if}
      {#if waiting > 0}
        <StatusIcon status="needsYou" decorative />
        <span>{waiting}<span data-words>{` ${waits}`}</span></span>
      {/if}
      {#if working === 0 && waiting === 0}
        <BotIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        <span class="text-muted-foreground"
          ><span data-words>No agents working</span><span data-brief>0</span></span
        >
      {/if}
    </button>
  {/snippet}
  <p>
    {working === 0
      ? 'No agents are working'
      : `${working} ${working === 1 ? 'agent is' : 'agents are'} working`}
  </p>
  <p>
    {waiting === 0
      ? 'Nothing waits for you'
      : `${waiting} ${waiting === 1 ? 'waits' : 'wait'} for you`}
  </p>
  <p class="text-muted-foreground mt-1">Shows {waiting > 0 ? 'Needs you' : 'Running'}</p>
</BarTip>
