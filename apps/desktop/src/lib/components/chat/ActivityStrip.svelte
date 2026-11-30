<script lang="ts">
  import type { TimelineActivity } from '@threadgarden/protocol';
  import { ACTIVITY_COLORS, activityRuns } from './timeline-activity';

  let {
    activity,
    top,
    height,
    yOf,
  }: {
    activity: TimelineActivity;
    top: number;
    height: number;
    yOf: (at: number) => number;
  } = $props();
  let canvas = $state<HTMLCanvasElement | null>(null);
  /** What was last drawn: a new layout that maps this block the same way draws nothing. */
  let drawn = '';
  $effect(() => {
    const element = canvas;
    const data = activity;
    const blockTop = top;
    const blockHeight = height;
    const mapY = yOf;
    if (!element || blockHeight <= 0) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const rows = Math.min(4096, Math.max(1, Math.ceil(blockHeight * ratio)));
    const rasterY = (at: number): number => ((mapY(at) - blockTop) / blockHeight) * rows;
    const runs = activityRuns(data).map((run) => {
      const first = Math.floor(Math.min(rows - 1, Math.max(0, rasterY(run.from))));
      const last = Math.min(rows, Math.max(first + 1, Math.ceil(rasterY(run.to))));
      return { first, last, mask: run.mask };
    });
    const key = `${ratio}:${rows}:${runs.map((r) => `${r.first}-${r.last}-${r.mask}`).join(',')}`;
    if (key === drawn) return;
    const context = element.getContext('2d');
    if (!context) return;
    drawn = key;
    element.width = Math.round(8 * ratio);
    element.height = rows;
    context.fillStyle = 'rgba(148,163,184,0.22)';
    context.fillRect(0, 0, element.width, element.height);
    for (const run of runs) {
      for (let channel = 0; channel < 4; channel++) {
        if (!(run.mask & (1 << channel))) continue;
        context.fillStyle = ACTIVITY_COLORS[channel]!;
        context.fillRect(channel * 2 * ratio, run.first, 2 * ratio, run.last - run.first);
      }
    }
  });
</script>

<canvas
  bind:this={canvas}
  aria-hidden="true"
  class="pointer-events-none absolute inset-y-0 left-0 h-full w-2"
></canvas>
