<script lang="ts">
  import { useApp } from '#lib/state/context.js';
  import { machineNameOf } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';
  import { glyphs } from './icons.js';

  let {
    machineId,
    decorative = false,
    badgeClass,
    label,
    title,
    class: className,
  }: {
    machineId: string;
    /** Beside a visible name, the icon needs no label or text fallback. */
    decorative?: boolean;
    /** Original text styles when icons are disabled. */
    badgeClass?: string;
    label?: string;
    title?: string;
    class?: string;
  } = $props();

  const { machines } = useApp();
  const name = $derived(label ?? machineNameOf(machines, machineId));
  const icon = $derived(machines.iconFor(machineId));
  const Icon = $derived(glyphs[icon]);
</script>

{#if machines.iconsDisabled}
  {#if !decorative}
    <span class={badgeClass} {title}>{name}</span>
  {/if}
{:else}
  <span
    data-machine-icon={icon}
    class={cn('inline-flex size-3.5 shrink-0 items-center justify-center', className)}
    title={title ?? (!decorative ? name : undefined)}
  >
    <Icon class="size-full" aria-hidden="true" />
    {#if !decorative}<span class="sr-only">{name}</span>{/if}
  </span>
{/if}
