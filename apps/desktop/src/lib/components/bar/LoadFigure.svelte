<script lang="ts">
  import { usageTone, type LoadFigure } from '#lib/format/machine-usage.js';
  import { cn } from '#lib/utils.js';
  import { FIGURE_ICONS } from './figure-icons';
  import Percent from './Percent.svelte';
  import { toned } from './tone';

  /** One figure of a machine's load: its icon and percentage, amber from 80 %, red from 90 %. */
  let { figure, percent }: { figure: LoadFigure; percent: number | null } = $props();

  const Icon = $derived(FIGURE_ICONS[figure]);
  const tone = $derived(percent === null ? 'neutral' : usageTone(percent));
</script>

<span {...toned(tone, 'flex items-center gap-0.5')}>
  <Icon
    class={cn('size-3.25 shrink-0', tone === 'neutral' && 'text-muted-foreground')}
    aria-hidden="true"
  />
  <Percent {percent} />
</span>
