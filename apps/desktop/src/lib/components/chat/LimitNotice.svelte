<script lang="ts">
  import GaugeIcon from '@lucide/svelte/icons/gauge';
  import { useApp, useScope } from '#lib/state/context.js';
  import { limitNotice } from '#lib/usage/limit-notice.js';

  /**
   * A chat a usage limit cut off, above the composer: when it continues by
   * itself, with Cancel; or when the limit resets, with Continue at reset once
   * that was cancelled. The chat's own machine knows, with its own account's
   * limits.
   */
  let { sessionId }: { sessionId: string } = $props();

  const { usageAccounts } = useApp();
  const { usage, scheduled } = useScope();

  const auto = $derived(scheduled.autoOf(sessionId));
  const notice = $derived(limitNotice(usage.refusal(sessionId), auto, usage.now));
  let busy = $state(false);
  let error = $state<string | null>(null);

  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    if (busy) return;
    busy = true;
    error = null;
    try {
      await fn();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  };

  const buttonClass = 'shrink-0 font-medium underline-offset-2 hover:underline disabled:opacity-40';
</script>

{#if notice}
  <div class="rounded-md bg-red-500/10 px-3 py-1 text-xs text-red-900 dark:text-red-200">
    <div class="flex items-center gap-x-3" role="status">
      <GaugeIcon class="size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1">{notice.text}</span>
      {#if notice.action === 'cancel' && auto}
        <button
          type="button"
          class={buttonClass}
          disabled={busy}
          aria-label="Cancel continuing"
          title="This chat won't continue by itself"
          onclick={() => void run(() => scheduled.cancel(auto.id))}>Cancel</button
        >
      {:else if notice.action === 'resume'}
        <button
          type="button"
          class={buttonClass}
          disabled={busy}
          title="Threadgarden continues this chat once the limit resets"
          onclick={() => void run(() => scheduled.resume(sessionId))}>Continue at reset</button
        >
      {/if}
      <button type="button" class={buttonClass} onclick={() => usageAccounts.open()}>Usage</button>
    </div>
    {#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
  </div>
{/if}
