<script lang="ts">
  import type { Snippet } from 'svelte';
  import { USAGE_RED, type LoadFigure } from '#lib/format/machine-usage.js';
  import { placeOf, ticksOf, valueAt, type Point, type Span } from '#lib/machines/graph.js';
  import { useApp } from '#lib/state/context.js';

  /**
   * One figure of a machine over time, 0 to 100 % (the Machines window): its
   * line, broken where nothing was recorded, and clock times below. The dashed
   * line is where a figure turns red. `at` is the step under the crosshair,
   * which both graphs share; `children` stands beside it. The drawing is
   * decoration (`aria-hidden`): `MachineLoad` says what it shows.
   */
  let {
    figure,
    lines,
    span,
    at,
    nothing = null,
    children,
  }: {
    figure: LoadFigure;
    lines: readonly Point[][];
    span: Span;
    at: number | null;
    /** What to say in place of a line. */
    nothing?: string | null;
    children?: Snippet;
  } = $props();

  const { settings } = useApp();

  let width = $state(0);
  let height = $state(0);

  const x = (step: number): number => (step * width) / (span.count - 1);
  const y = (percent: number): number => ((100 - percent) * height) / 100;
  const path = (points: readonly Point[]): string =>
    `M${points.map((p) => `${x(p.step)},${y(p.value)}`).join('L')}`;

  /** The dot stands at the crosshair, else where the line ends. */
  const dot = $derived.by((): Point | null => {
    if (at === null) return lines.at(-1)?.at(-1) ?? null;
    const value = valueAt(lines, at);
    return value === null ? null : { step: at, value };
  });
  // The times are as large as the interface, and so is the room each needs.
  const ticks = $derived(ticksOf(span, width / settings.scale));
</script>

<div
  class="load-graph text-muted-foreground flex grow flex-col px-9 pt-2 pb-5 text-[0.625rem] tabular-nums"
  data-load-graph={figure}
>
  <div
    class="relative min-h-24 grow"
    data-load-plot
    bind:clientWidth={width}
    bind:clientHeight={height}
  >
    <svg {width} {height} aria-hidden="true" class="absolute inset-0 block overflow-visible">
      {#each [100, 50, 0] as percent (percent)}
        <line
          x1="0"
          x2={width}
          y1={y(percent)}
          y2={y(percent)}
          stroke={percent === 0 ? 'var(--load-axis)' : 'var(--load-grid)'}
          shape-rendering="crispEdges"
        />
      {/each}
      <line
        x1="0"
        x2={width}
        y1={y(USAGE_RED)}
        y2={y(USAGE_RED)}
        stroke="currentColor"
        stroke-width="1.5"
        stroke-dasharray="6 4"
      />
      {#each lines as points (points[0]!.step)}
        {#if points.length > 1}
          <path
            d="{path(points)}L{x(points.at(-1)!.step)},{height}L{x(points[0]!.step)},{height}Z"
            fill="var(--load-line)"
            opacity="0.1"
          />
        {/if}
        <!-- A point by itself has a length too, or its round ends wouldn't be drawn. -->
        <path
          d="{path(points)}{points.length > 1 ? '' : 'h0.01'}"
          fill="none"
          stroke="var(--load-line)"
          stroke-width="2"
          stroke-linejoin="round"
          stroke-linecap="round"
          data-line
        />
      {/each}
      {#if at !== null}
        <line
          x1={x(at)}
          x2={x(at)}
          y1="0"
          y2={height}
          stroke="currentColor"
          stroke-opacity="0.6"
          data-crosshair
        />
      {/if}
      {#if dot}
        <circle
          cx={x(dot.step)}
          cy={y(dot.value)}
          r="4"
          fill="var(--load-line)"
          stroke="var(--popover)"
          stroke-width="2"
        />
      {/if}
    </svg>
    <div aria-hidden="true">
      {#each [100, 50, 0] as percent (percent)}
        <span class="absolute right-full -translate-y-1/2 pr-1.5" style:top="{100 - percent}%"
          >{percent}%</span
        >
      {/each}
      <span class="absolute left-full -translate-y-1/2 pl-1.5" style:top="{100 - USAGE_RED}%"
        >{USAGE_RED}%</span
      >
      {#each ticks as { minute, label } (minute)}
        <span
          class="absolute top-full mt-1.5 -translate-x-1/2"
          style:left="{placeOf(span, minute) * 100}%"
          data-tick>{label}</span
        >
      {/each}
    </div>
    {#if nothing}
      <p class="absolute inset-0 flex items-center justify-center text-xs">
        <span class="bg-popover px-2">{nothing}</span>
      </p>
    {/if}
    {@render children?.()}
  </div>
</div>

<style>
  /* The first slot, the grid and the axis of the Analytics charts. */
  .load-graph {
    --load-line: #2a78d6;
    --load-grid: #e8e7e1;
    --load-axis: #c3c2b7;
  }
  :global([data-theme='dark']) .load-graph {
    --load-line: #3987e5;
    --load-grid: #383835;
    --load-axis: #55544f;
  }
</style>
