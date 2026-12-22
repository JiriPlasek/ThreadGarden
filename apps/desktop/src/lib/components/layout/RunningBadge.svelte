<script lang="ts">
  import { cn } from '#lib/utils.js';

  /**
   * The "N running" pill of a chat whose agents or background processes are
   * running (spec v1.1 §2). `compact` (tabs, the bottom bar's running agents):
   * the count alone on show, "running" for screen readers and in the hover.
   */
  let {
    count,
    compact = false,
    class: className,
  }: { count: number; compact?: boolean; class?: string } = $props();
</script>

<span
  class={cn(
    'shrink-0 rounded-full bg-working-500/15 px-1.5 text-[0.625rem] leading-4 font-medium whitespace-nowrap text-working-800 tabular-nums dark:text-working-300',
    compact && 'relative min-w-4 px-1 text-center',
    className,
  )}
  title="{count} {count === 1 ? 'agent or process' : 'agents or processes'} running"
  >{#if compact}{count}<span class="sr-only">{' running'}</span>{:else}{count} running{/if}</span
>
