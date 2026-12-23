<script lang="ts">
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { useApp } from '#lib/state/context.js';
  import { updateStops } from '#lib/state/updates.svelte.js';

  /**
   * "Update and restart?": restarting to update asks first when it would stop
   * work on This PC. The bottom bar holds it, beside its update notice: the
   * notice may be in the "⋯" panel, which closes when this opens.
   */
  const { updates, lifecycle, scheduled, scopes } = useApp();

  let open = $state(false);

  // A chat waiting for its usage limit still continues after the restart.
  const pendingSends = $derived(
    scheduled.items.filter((s) => s.state === 'pending' && !s.auto).length,
  );
  const processes = $derived(scopes.local().processes.running.length);

  /** Updates, at once when that stops nothing. */
  export const ask = (): void => {
    if (lifecycle.stoppedByRestart.length > 0 || pendingSends > 0 || processes > 0) open = true;
    else void updates.install();
  };
</script>

<ConfirmDialog
  bind:open
  title="Update and restart?"
  description={updateStops(
    lifecycle.stoppedByRestart.map((c) => c.title),
    pendingSends,
    processes,
  )}
  confirmLabel="Update and restart"
  onConfirm={() => {
    // The dialog closes at once; the bar shows the download and any error.
    void updates.install();
  }}
/>
