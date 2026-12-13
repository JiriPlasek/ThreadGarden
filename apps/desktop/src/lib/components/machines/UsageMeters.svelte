<script lang="ts">
  import type { MachineStats } from '@threadgarden/protocol';
  import {
    diskPercent,
    memoryPercent,
    toneBar,
    toneText,
    usageTone,
  } from '#lib/format/machine-usage.js';
  import { cn } from '#lib/utils.js';

  /**
   * A machine's RAM, CPU and disk as three small meters with their
   * percentages, amber from 80 and red from 90, the figure always written
   * out. A CPU not read yet shows "CPU —"; a disk that couldn't be read is left
   * out. Only a picture: nothing is ever limited by it.
   */
  let {
    stats,
    name,
    wsl = false,
    class: className,
  }: {
    stats: MachineStats;
    /** The machine's name, for the meters' labels ("Ubuntu PC memory used"). */
    name: string;
    /** A worker in WSL: its memory is WSL's share of the PC's. */
    wsl?: boolean;
    class?: string;
  } = $props();

  type Meter = { key: string; text: string; label: string; percent: number | null; title?: string };

  const meters = $derived.by((): Meter[] => {
    const cpu = stats.cpu.percent === null ? null : Math.round(stats.cpu.percent);
    const disk = diskPercent(stats);
    const ram = memoryPercent(stats);
    return [
      {
        key: 'ram',
        text: `RAM ${ram}%`,
        label: `${name} memory used${wsl ? " (WSL's share)" : ''}`,
        percent: ram,
        title: wsl ? "WSL's share" : undefined,
      },
      {
        key: 'cpu',
        text: cpu === null ? 'CPU —' : `CPU ${cpu}%`,
        label: `${name} CPU used`,
        percent: cpu,
      },
      ...(disk === null
        ? []
        : [{ key: 'disk', text: `Disk ${disk}%`, label: `${name} disk used`, percent: disk }]),
    ];
  });
</script>

<div class={cn('text-muted-foreground grid grid-cols-3 gap-3 text-xs tabular-nums', className)}>
  {#each meters as meter (meter.key)}
    {@const tone = meter.percent === null ? 'neutral' : usageTone(meter.percent)}
    <div class="grid min-w-0 gap-1" title={meter.title}>
      <span class={cn('truncate', toneText(tone))}>{meter.text}</span>
      {#if meter.percent === null}
        <div class="bg-foreground/10 h-1.5 rounded-full" aria-hidden="true"></div>
      {:else}
        <div
          class="bg-foreground/10 h-1.5 overflow-hidden rounded-full"
          role="meter"
          aria-label={meter.label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={meter.percent}
        >
          <div
            class={cn('h-full rounded-full', toneBar(tone))}
            style:width="{Math.min(100, meter.percent)}%"
          ></div>
        </div>
      {/if}
    </div>
  {/each}
</div>
