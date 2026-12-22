<script lang="ts">
  import HourglassIcon from '@lucide/svelte/icons/hourglass';
  import { halfMinutes } from '#lib/bar/clock.svelte.js';
  import ProviderIcon from '#lib/components/layout/ProviderIcon.svelte';
  import { useApp } from '#lib/state/context.js';
  import {
    forecastAccounts,
    forecastLines,
    forecastWords,
    limitForecast,
  } from '#lib/usage/limit-forecast.js';
  import BarTip from './BarTip.svelte';
  import { barButton } from './MachineChip.svelte';
  import { toned } from './tone';

  /**
   * The next thing that happens to a usage limit (`limitForecast`): "Week runs
   * out Sat 14:00", in short just when. With several accounts the provider's
   * logo says whose. A line for each limit on hover; a click opens Usage. Gone
   * while no forecast is known.
   */
  const { usageAccounts } = useApp();

  const clock = halfMinutes();
  const entries = $derived(usageAccounts.entries);
  const forecast = $derived(limitForecast(entries, clock.now));
  const several = $derived(forecastAccounts(entries).length > 1);
</script>

{#if forecast}
  {@const { words, figure, tone } = forecastWords(forecast, clock.now)}
  {@const whose = several ? `${forecast.codex ? 'Codex' : 'Claude'}, ` : ''}
  <BarTip>
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class="{barButton} gap-1"
        aria-label="Limit forecast: {whose}{words} {figure}"
        onclick={() => usageAccounts.open()}
      >
        <HourglassIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        {#if several}<ProviderIcon codex={forecast.codex} decorative />{/if}
        <span class="text-muted-foreground" data-words>{words}</span>
        <span {...toned(tone, 'tabular-nums')}>{figure}</span>
      </button>
    {/snippet}
    <ul>
      {#each forecastLines(entries, clock.now) as line, i (i)}<li>{line}</li>{/each}
    </ul>
  </BarTip>
{/if}
