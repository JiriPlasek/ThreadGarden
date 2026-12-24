<script lang="ts">
  import type { UsageSample, UsageWindow } from '@threadgarden/protocol';
  import { dayTimeText } from '#lib/format/usage.js';
  import {
    WEEK_MS,
    lastReset,
    projectionText,
    weekSeries,
    weeklyForecast,
    type Projection,
  } from '#lib/usage/pace.js';

  /**
   * The weekly limit's use over its window, in the Usage dialog (usage-pace
   * design): a stepped line of the readings from the window's start until now
   * (the stretch before the first reading drawn faint: not known), the even
   * pace as a dotted diagonal, a line at now, and two dashed predictions out
   * to the reset, each with a line of text below (no "Last 3 h" from an older
   * service, which keeps no readings). When the limit was reset before its time,
   * the readings from before are drawn faint: the predictions leave them out. The
   * picture is decoration (`aria-hidden`); the text says what it shows. `color`
   * is the bar's color.
   */
  type Props = { window: UsageWindow; now: number; color: string };
  const { window: w, now, color }: Props = $props();

  const HEIGHT = 56;
  const TOP = 3;
  const BOTTOM = HEIGHT - 2;

  let width = $state(0);

  const resetsAt = $derived(w.resetsAt ?? now);
  const start = $derived(resetsAt - WEEK_MS);
  const series = $derived(weekSeries(w, now));
  const forecast = $derived(weeklyForecast(w, now));

  const x = (t: number): number => ((t - start) / WEEK_MS) * width;
  const y = (u: number): number => BOTTOM - (Math.min(100, Math.max(0, u)) / 100) * (BOTTOM - TOP);

  /** Readings as steps: each holds until the next, the last until `until`. */
  const stepped = (points: UsageSample[], until: number): { line: string; area: string } => {
    const [first, ...rest] = points;
    const line = `M${x(first!.at)},${y(first!.utilization)}${rest
      .map((s) => `H${x(s.at)}V${y(s.utilization)}`)
      .join('')}H${x(until)}`;
    return { line, area: `${line}V${BOTTOM}H${x(first!.at)}Z` };
  };
  /** The limit was last reset before its time here; what came before counts no more. */
  const reset = $derived(lastReset(series));
  const resetIndex = $derived(reset ? series.indexOf(reset) : 0);
  const before = $derived(reset && stepped(series.slice(0, resetIndex), reset.at));
  const since = $derived(stepped(series.slice(resetIndex), now));

  /** Where a prediction's line ends: the use at the reset, or the limit when it is reached. */
  const end = (p: Projection): { at: number; utilization: number } | undefined =>
    p.kind === 'ends'
      ? { at: resetsAt, utilization: p.utilization }
      : p.kind === 'limit'
        ? { at: p.at, utilization: 100 }
        : undefined;

  const used = $derived(series.at(-1)!.utilization);
  const predictions = $derived(
    forecast
      ? [
          {
            label: reset ? 'Since reset' : 'Week pace',
            p: forecast.week,
            color: 'var(--pace-week)',
          },
          ...(forecast.recent
            ? [{ label: 'Last 3 h', p: forecast.recent, color: 'var(--pace-recent)' }]
            : []),
        ]
      : [],
  );
</script>

<div class="weekly-graph text-foreground flex flex-col gap-1" data-weekly-graph>
  <div bind:clientWidth={width}>
    <svg {width} height={HEIGHT} aria-hidden="true" class="block overflow-visible">
      <line x1="0" x2={width} y1={y(100)} y2={y(100)} stroke="currentColor" stroke-opacity="0.15" />
      <line x1="0" x2={width} y1={BOTTOM} y2={BOTTOM} stroke="currentColor" stroke-opacity="0.25" />
      <!-- Even pace: all of it used by the reset. -->
      <line
        x1="0"
        y1={y(0)}
        x2={width}
        y2={y(100)}
        stroke="currentColor"
        stroke-opacity="0.35"
        stroke-dasharray="1 3"
      />
      <!-- Before the first reading: not known. -->
      <line
        x1={x(start)}
        y1={y(0)}
        x2={x(series[0]!.at)}
        y2={y(series[0]!.utilization)}
        stroke={color}
        stroke-opacity="0.4"
        stroke-dasharray="2 2"
      />
      {#if reset && before}
        <path d={before.area} fill={color} fill-opacity="0.05" />
        <path
          d="{before.line}V{y(reset.utilization)}"
          fill="none"
          stroke={color}
          stroke-opacity="0.4"
          stroke-width="1.5"
          stroke-linejoin="round"
        />
      {/if}
      <path d={since.area} fill={color} fill-opacity="0.12" />
      <path d={since.line} fill="none" stroke={color} stroke-width="1.5" stroke-linejoin="round" />
      <line
        x1={x(now)}
        x2={x(now)}
        y1={TOP}
        y2={BOTTOM}
        stroke="currentColor"
        stroke-opacity="0.3"
      />
      {#each predictions as pr (pr.label)}
        {@const to = end(pr.p)}
        {#if to}
          <line
            x1={x(now)}
            y1={y(used)}
            x2={x(to.at)}
            y2={y(to.utilization)}
            stroke={pr.color}
            stroke-width="1.5"
            stroke-dasharray="4 3"
          />
        {/if}
      {/each}
    </svg>
  </div>
  <div class="text-muted-foreground flex justify-between text-[0.625rem] tabular-nums">
    <span>{dayTimeText(start)}</span>
    <span>{dayTimeText(resetsAt)}</span>
  </div>
  {#if reset}
    <p class="text-muted-foreground text-xs">Reset seen {dayTimeText(reset.at)}</p>
  {/if}
  {#each predictions as pr (pr.label)}
    <p class="text-muted-foreground flex items-center gap-1.5 text-xs">
      <span class="h-0.5 w-3 shrink-0 rounded-full" style:background={pr.color} aria-hidden="true"
      ></span>
      {projectionText(pr.label, pr.p, now)}
    </p>
  {/each}
</div>

<style>
  /* The dataviz palette's first two categorical slots, as in Analytics. */
  .weekly-graph {
    --pace-week: #2a78d6;
    --pace-recent: #eb6834;
  }
  :global([data-theme='dark']) .weekly-graph {
    --pace-week: #3987e5;
    --pace-recent: #d95926;
  }
</style>
