<script lang="ts">
  import CalendarClockIcon from '@lucide/svelte/icons/calendar-clock';
  import { halfMinutes } from '#lib/bar/clock.svelte.js';
  import { waitingMessages, type WaitingMessage } from '#lib/bar/waiting.js';
  import { formatHoldUntil } from '#lib/format/hold.js';
  import { atTimeText, clockTime } from '#lib/format/usage.js';
  import { useApp } from '#lib/state/context.js';
  import { machineAway, machineNameOf } from '#lib/state/machines.svelte.js';
  import BarTip from './BarTip.svelte';
  import { barButton } from './MachineChip.svelte';
  import { toned } from './tone';

  /**
   * How many messages go out by themselves, on every machine, and when the
   * next one does; first, in red, how many were not sent. Hovering lists them,
   * a click opens the chat of the first. Gone while there are none.
   */
  const { away, machines, scopes, tabs } = useApp();

  /** The hover lists this many. */
  const LISTED = 8;

  const list = $derived(waitingMessages(scopes, away, (id) => machineAway(machines, id)));
  const failed = $derived(list.filter((m) => m.failed).length);
  const going = $derived(list.length - failed);
  /** The next one's time; null: none has one. */
  const next = $derived(list.find((m) => m.at !== null)?.at ?? null);
  const clock = halfMinutes(() => next !== null);

  /** "14:00" today, else with the day: "tomorrow 09:00", "Sat 09:00". */
  const time = (at: number, now: number): string =>
    at <= now
      ? 'now'
      : new Date(at).toDateString() === new Date(now).toDateString()
        ? clockTime(at)
        : formatHoldUntil(at, now);
  const when = (m: WaitingMessage): string =>
    m.failed
      ? 'Not sent'
      : m.waitsFor === 'machine'
        ? `When ${machineNameOf(machines, m.machineId)} is on`
        : m.at === null
          ? 'After other chats'
          : time(m.at, clock.now);

  const name = $derived.by(() => {
    const at =
      next === null ? '' : `, the next ${next <= clock.now ? 'now' : atTimeText(next, clock.now)}`;
    if (failed === 0) return `Scheduled messages: ${going}${at}`;
    return `Scheduled messages: ${failed} not sent${going > 0 ? `; ${going} more${at}` : ''}`;
  });
</script>

{#if list.length > 0}
  <BarTip class="max-w-md">
    {#snippet trigger(props)}
      <button
        {...props}
        type="button"
        class="{barButton} gap-1 tabular-nums"
        aria-label={name}
        onclick={() => tabs.openTab(list[0]!)}
      >
        <CalendarClockIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        <span
          >{#if failed > 0}<span {...toned('red')}>{failed} not sent</span>{/if}{#if going > 0}<span
              data-words={failed > 0 || undefined}
              >{failed > 0 ? ' · ' : ''}{going}<span data-words
                >{' scheduled'}{next === null ? '' : ` · ${time(next, clock.now)}`}</span
              ></span
            >{/if}</span
        >
      </button>
    {/snippet}
    <ul class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
      {#each list.slice(0, LISTED) as m, i (i)}
        <li class="contents">
          <span {...toned(m.failed ? 'red' : 'neutral', 'tabular-nums')}>{when(m)}</span>
          <span class="min-w-0">
            <span class="line-clamp-1 break-all">{m.text}</span>
            {#if m.error}<span class="text-muted-foreground block">{m.error}</span>{/if}
          </span>
        </li>
      {/each}
      {#if list.length > LISTED}
        <li class="text-muted-foreground col-span-full">and {list.length - LISTED} more</li>
      {/if}
    </ul>
  </BarTip>
{/if}
