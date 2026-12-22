<script lang="ts">
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import { useApp } from '#lib/state/context.js';
  import { machineNameOf } from '#lib/state/machines.svelte.js';

  /**
   * Which machine a figure on the bottom bar is of: its icon, or its name, cut
   * short, where icons are disabled. The button around it names it in words.
   */
  let { machineId }: { machineId: string } = $props();

  const { machines } = useApp();
</script>

{#if machines.iconsDisabled}
  <span class="max-w-20 truncate">{machineNameOf(machines, machineId)}</span>
{:else}
  <MachineIcon decorative {machineId} />
{/if}
