<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import { useApp } from '#lib/state/context.js';

  /**
   * The bar while the socket to the local service is down. On the desktop a
   * service that stopped unasked is started again (`LifecycleState.recover`):
   * the bar says so, and after the last failed try says why, with Retry.
   */
  const { lifecycle } = useApp();
</script>

<div
  role="status"
  class="flex shrink-0 items-center gap-2 bg-amber-500/15 px-3 py-1 text-xs text-amber-900 dark:text-amber-200"
>
  {#if lifecycle.restartFailure}
    <span class="min-w-0 break-words"
      >The Threadgarden service stopped and could not be started again: {lifecycle.restartFailure}</span
    >
    <Button variant="outline" size="xs" class="ml-auto shrink-0" onclick={lifecycle.retryRestart}>
      Retry
    </Button>
  {:else if lifecycle.restarting}
    The Threadgarden service stopped. Starting it again…
  {:else}
    Reconnecting to the Threadgarden service…
  {/if}
</div>
