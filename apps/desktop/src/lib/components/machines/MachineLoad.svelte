<script lang="ts">
  import { toned } from '#lib/components/bar/tone.js';
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import LoadGraph from '#lib/components/machines/LoadGraph.svelte';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import {
    FIGURE_LABELS,
    figureDetail,
    figurePercent,
    osLabel,
    uptimeText,
    usageTone,
    type LoadFigure,
  } from '#lib/format/machine-usage.js';
  import { clockTime } from '#lib/format/usage.js';
  import {
    average,
    highest,
    linesOf,
    mean,
    peak,
    spanOf,
    valueAt,
    type Point,
  } from '#lib/machines/graph.js';
  import { appVersion } from '#lib/native.js';
  import { compareVersions } from '#lib/state/connection.svelte.js';
  import { useApp } from '#lib/state/context.js';
  import { keepsRecord } from '#lib/state/machine-history.svelte.js';
  import { pingText, pingTone } from '#lib/state/machine-pings.svelte.js';
  import { reportsLoad } from '#lib/state/machine-stats.svelte.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * One machine in the Machines window: how loaded it is now and was in the
   * range chosen (`machineHistory.range`), RAM and CPU over the same time. The
   * pointer, or the arrow keys, read both at one moment. When there is less to
   * see than there could be, a line at the bottom says why (`note`).
   *
   * Made anew for each machine.
   */
  let { machine: m }: { machine: MachineEntry } = $props();

  const { agents, connection, interaction, machineHistory, machines, machineStats, pings } =
    useApp();

  const MINUTE_MS = 60_000;
  const headingId = $props.id();

  const name = $derived(machineLabel(m));
  const status = $derived(machines.shown(m));
  const on = $derived(status === 'on');
  const shown = $derived(machineState({ name: m.name, status }));
  const stats = $derived(on ? machineStats.reading(m.id) : null);

  $effect(() => machineHistory.show(m.id));

  // Each reading moves the time on. This does while none comes, and after a sleep.
  let ticks = $state(0);
  $effect(() => {
    const timer = setInterval(() => ticks++, 5000);
    return () => clearInterval(timer);
  });
  const day = $derived.by(() => {
    void ticks;
    return machineHistory.day(m.id, Date.now());
  });
  const span = $derived(spanOf(machineHistory.range, day.minute));
  const ram = $derived(linesOf(day.ram, day, span, peak));
  const cpu = $derived(linesOf(day.cpu, day, span, mean));

  const timeOf = (minute: number): string => clockTime(minute * MINUTE_MS);
  const RANGE_WORDS = { hour: 'the last hour', day: 'the last 24 hours' };

  /** Beside a graph's title: what the figure now is of, and how it was in the range. */
  const about = $derived.by((): Record<'ram' | 'cpu', string> => {
    const wsl = m.info?.host === 'wsl';
    const top = highest(day, span);
    const usual = average(day, span);
    const join = (...parts: (string | null)[]): string => parts.filter(Boolean).join(' · ');
    return {
      ram: join(
        stats && figureDetail(stats, 'ram', wsl),
        top && `highest ${top.percent}% at ${timeOf(top.minute)}`,
      ),
      cpu: join(
        stats && `of ${figureDetail(stats, 'cpu', wsl)}`,
        usual === null ? null : `average ${usual}%`,
      ),
    };
  });

  /**
   * What is read: the step under the pointer, or the minute the arrow keys went
   * to, which moves to the left as time goes on. At the right end both read the
   * newest, whatever comes. Null: nothing.
   */
  let at = $state.raw<{ step: number } | { minute: number } | null>(null);
  const last = $derived(span.count - 1);
  const onGraph = (step: number): number => Math.min(last, Math.max(0, step));
  const reading = $derived.by(() => {
    if (at === null) return null;
    const step = onGraph('step' in at ? at.step : Math.floor((at.minute - span.first) / span.step));
    return {
      step,
      time: timeOf(span.first + step * span.step),
      ram: valueAt(ram, step),
      cpu: valueAt(cpu, step),
    };
  });
  /** For a screen reader: said when a key asks for it, not with each reading that comes. */
  let said = $state('');
  const say = (): void => {
    if (!reading) return;
    const { time } = reading;
    said =
      reading.ram === null
        ? `${time}: no readings`
        : `${time}: RAM ${reading.ram}%, CPU ${reading.cpu === null ? 'not read' : `${reading.cpu}%`}`;
  };

  /** The step nearest to the pointer, also from beside the graphs. */
  const follow = (e: PointerEvent & { currentTarget: HTMLElement }): void => {
    const plot = e.currentTarget.querySelector('[data-load-plot]')!.getBoundingClientRect();
    if (plot.width === 0) return;
    at = { step: onGraph(Math.round(((e.clientX - plot.left) / plot.width) * last)) };
  };
  const onkeydown = (e: KeyboardEvent): void => {
    const from = reading?.step ?? last;
    const to =
      e.key === 'ArrowLeft'
        ? from - 1
        : e.key === 'ArrowRight'
          ? from + 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : null;
    if (to === null) return;
    e.preventDefault();
    const step = onGraph(to);
    at = step === last ? { step } : { minute: span.first + step * span.step };
    say();
  };

  const record = $derived(machineHistory.record(m.id));
  /** Said only of a record that keeps one waiting. */
  let slow = $state(false);
  $effect(() => {
    if (record !== 'asking') return;
    const timer = setTimeout(() => (slow = true), 400);
    return () => {
      clearTimeout(timer);
      slow = false;
    };
  });

  /** In place of the RAM line. */
  const nothing = $derived(
    ram.length > 0 || record === 'asking'
      ? null
      : day.ram.every((v) => v === null)
        ? 'No readings yet.'
        : 'No readings in the last hour.',
  );

  /** What would make the machine tell more; null: nothing one could do. */
  const remedy = $derived(
    m.local
      ? connection.restartNeeded
        ? 'Restart the service'
        : null
      : m.version && compareVersions(m.version, appVersion) < 0
        ? `Update Threadgarden on ${name}`
        : null,
  );
  const note = $derived.by((): string | null => {
    if (!on) return keepsRecord(m) ? 'Its own record comes back with it.' : null;
    if (!reportsLoad(m.client)) return remedy && `${remedy} to see how loaded it is.`;
    if (keepsRecord(m))
      return record === 'failed'
        ? "Couldn't load the last day."
        : record === 'asking' && slow
          ? 'Loading the last day…'
          : null;
    const since = machineHistory.since(m.id);
    if (since === null || since <= span.first * MINUTE_MS) return null;
    const known = `Readings since ${clockTime(since)}.`;
    return remedy ? `${known} ${remedy} to see the whole day.` : known;
  });

  const disk = $derived(stats && figurePercent(stats, 'disk'));
  const ping = $derived(pings.of(m.id));
  const working = $derived(
    agents.items.filter((a) => a.machineId === m.id && a.status === 'working').length,
  );
</script>

{#snippet heading(figure: Extract<LoadFigure, 'ram' | 'cpu'>)}
  {@const percent = stats ? figurePercent(stats, figure) : null}
  <h4 class="flex flex-wrap items-baseline gap-x-2 tabular-nums">
    <span class="font-medium">{FIGURE_LABELS[figure]}</span>
    {#if stats}
      <span {...toned(percent === null ? 'neutral' : usageTone(percent))}
        >{percent === null ? '—' : `${percent}%`}</span
      >
    {/if}
    <span class="text-muted-foreground">{about[figure]}</span>
  </h4>
{/snippet}

{#snippet graph(figure: Extract<LoadFigure, 'ram' | 'cpu'>, lines: Point[][])}
  {@render heading(figure)}
  <LoadGraph
    {figure}
    {lines}
    {span}
    at={reading?.step ?? null}
    nothing={figure === 'ram' ? nothing : null}
  >
    {#if figure === 'ram' && reading}
      <div
        class={cn(
          'bg-popover text-popover-foreground pointer-events-none absolute top-1 z-10 w-max rounded-md border px-2.5 py-1.5 text-xs shadow-md',
          reading.step > last / 2 ? '-ml-3 -translate-x-full' : 'ml-3',
        )}
        style:left="{(reading.step / last) * 100}%"
        aria-hidden="true"
        data-load-tip
      >
        <div class="text-muted-foreground">{reading.time}</div>
        {#if reading.ram === null}
          <div>No readings</div>
        {:else}
          {#each ['ram', 'cpu'] as const as f (f)}
            <div class="flex gap-1.5">
              <span class="min-w-9 text-right font-semibold"
                >{reading[f] === null ? '—' : `${reading[f]}%`}</span
              >
              <span class="text-muted-foreground">{FIGURE_LABELS[f]}</span>
            </div>
          {/each}
        {/if}
      </div>
    {/if}
  </LoadGraph>
{/snippet}

<!-- The graphs take the height that is left over. -->
<section class="flex shrink-0 grow flex-col gap-3 text-xs" aria-labelledby={headingId}>
  <header class="flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-1">
    <div class="flex min-w-0 flex-wrap items-center gap-x-2">
      <h3 id={headingId} class="flex min-w-0 items-center gap-1.5 text-sm font-semibold">
        <MachineIcon decorative machineId={m.id} />
        <span class="min-w-0 truncate">{name}</span>
      </h3>
      <p class="text-muted-foreground">
        {#if on}
          {[m.info && osLabel(m.info), stats && uptimeText(stats.uptime)]
            .filter(Boolean)
            .join(' · ')}
        {:else}
          <span class={cn(shown.tone === 'red' && 'text-danger-700 dark:text-danger-400')}
            >{shown.label}</span
          >{#if shown.reason}{' · '}{shown.reason}{/if}
        {/if}
      </p>
    </div>
    <Button variant="outline" size="xs" onclick={() => interaction.openMachineSettings(m.id)}>
      Settings
    </Button>
  </header>

  <!-- Reads out its values with the arrow keys, the same as under the pointer. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    class="focus-visible:ring-ring/50 flex grow flex-col gap-1 rounded outline-none focus-visible:ring-2"
    role="group"
    tabindex="0"
    aria-label="RAM and CPU over {RANGE_WORDS[
      machineHistory.range
    ]}: use the arrow keys to read each moment"
    {onkeydown}
    onpointermove={follow}
    onpointerleave={() => (at = null)}
    onfocus={() => {
      at ??= { step: last };
      say();
    }}
    onblur={() => {
      at = null;
      said = '';
    }}
  >
    {@render graph('ram', ram)}
    {@render graph('cpu', cpu)}
    <span class="sr-only" role="status">{said}</span>
  </div>

  {#if on}
    <dl class="flex flex-wrap gap-x-6 gap-y-1 tabular-nums" data-machine-facts>
      {#if stats && disk !== null}
        <div class="flex gap-1.5">
          <dt class="text-muted-foreground">Disk</dt>
          <dd>
            <span {...toned(usageTone(disk))}>{disk}%</span>
            <span class="text-muted-foreground">· {figureDetail(stats, 'disk', false)}</span>
          </dd>
        </div>
      {/if}
      {#if !m.local && reportsLoad(m.client)}
        <div class="flex gap-1.5">
          <dt class="text-muted-foreground">Ping</dt>
          <dd {...toned(ping === null ? 'neutral' : pingTone(ping))}>
            {ping === null ? '—' : pingText(ping)}
          </dd>
        </div>
      {/if}
      <div class="flex gap-1.5">
        <dt class="text-muted-foreground">Agents working</dt>
        <dd>{working}</dd>
      </div>
    </dl>
  {/if}
  <!-- Its line is always there: the graphs must not jump when it comes and goes. -->
  <div class="text-muted-foreground min-h-4">
    {#if note}
      <p data-record-note>
        {note}
        {#if record === 'failed' && on}
          <Button
            variant="link"
            size="xs"
            class="-my-px h-auto p-0"
            onclick={() => machineHistory.again(m.id)}>Try again</Button
          >
        {/if}
      </p>
    {/if}
  </div>
</section>
