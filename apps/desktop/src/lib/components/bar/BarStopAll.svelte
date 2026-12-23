<script lang="ts">
  import CircleStopIcon from '@lucide/svelte/icons/circle-stop';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { useApp } from '#lib/state/context.js';
  import { stopAllDescription } from '#lib/state/lifecycle.svelte.js';
  import { onMachineNames } from '#lib/state/machines.svelte.js';

  /**
   * "Stop all work": enabled while any Threadgarden chat is live (it closes
   * idle ones too), on every connected machine, after a confirmation.
   */
  const { agents, machines } = useApp();

  let confirming = $state(false);
  const canStop = $derived(agents.items.some((a) => a.live));
</script>

<Button
  variant="ghost"
  size="xs"
  class="text-muted-foreground hover:text-destructive shrink-0"
  aria-label="Stop all work"
  title="Stop all work on {onMachineNames(machines).join(', ')}"
  disabled={!canStop}
  onclick={() => (confirming = true)}
>
  <CircleStopIcon aria-hidden="true" />
  {#if canStop}<span data-words>Stop all work</span>{/if}
</Button>

<ConfirmDialog
  bind:open={confirming}
  title="Stop all work?"
  description={stopAllDescription(onMachineNames(machines))}
  confirmLabel="Stop all work"
  destructive
  onConfirm={async () => {
    await agents.stopAll();
  }}
/>
