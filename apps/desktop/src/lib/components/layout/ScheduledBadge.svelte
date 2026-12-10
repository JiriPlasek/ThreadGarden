<script lang="ts">
  import CalendarClockIcon from '@lucide/svelte/icons/calendar-clock';
  import type { ScheduledSend } from '@threadgarden/protocol';
  import { sendTimeText } from '#lib/format/usage.js';
  import { waitsAuto } from '#lib/state/scheduled.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * v1.3 B: the clock badge of a chat with scheduled messages (spec §3), or one
   * that continues by itself after a usage limit: when the next one goes out;
   * red when one could not be sent.
   */
  let {
    sends,
    now,
    class: className,
  }: { sends: readonly ScheduledSend[]; now: number; class?: string } = $props();

  const failed = $derived(sends.some((s) => s.state === 'failed'));
  /** Continues the chat after a usage limit: no message anyone scheduled. */
  const auto = $derived(sends.find(waitsAuto));
  const own = $derived(sends.filter((s) => !waitsAuto(s)));
  const next = $derived(own.find((s) => s.state === 'pending'));
  const label = $derived.by(() => {
    if (auto && own.length === 0)
      return auto.waiting
        ? 'Continues when another chat is done'
        : `Continues after the usage limit, ${sendTimeText(auto.sendAt, now)}`;
    const n = own.length;
    const what = n === 1 ? '1 scheduled message' : `${n} scheduled messages`;
    if (failed) return `${what}, one could not be sent`;
    return next ? `${what}, next ${sendTimeText(next.sendAt, now)}` : what;
  });
</script>

<span
  role="img"
  aria-label={label}
  title={label}
  class={cn('shrink-0', failed ? 'text-destructive' : 'text-sky-700 dark:text-sky-400', className)}
>
  <CalendarClockIcon class="size-3.5" aria-hidden="true" />
</span>
