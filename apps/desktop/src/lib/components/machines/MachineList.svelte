<script lang="ts">
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import UsageMeters from '#lib/components/machines/UsageMeters.svelte';
  import { osLabel } from '#lib/format/machine-usage.js';
  import { appVersion } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * Settings → Machines' list: one row per machine with its state (a dot and a
   * label), name, OS, version ("x available" when behind) and, while it is
   * on, its RAM, CPU and disk meters. A machine that isn't on says why in
   * their place: off, or the reason it needs attention. One without readings
   * (an older service) shows no meters. A single-select list: ↑ and ↓ move
   * the selection, Home and End go to the ends.
   */
  let {
    items,
    selected = $bindable(),
  }: {
    items: MachineEntry[];
    /** The selected machine's id. */
    selected: string | null;
  } = $props();

  const { machines, machineStats, machineUpdates } = useApp();

  let list = $state<HTMLElement | null>(null);

  const optionId = (id: string): string => `machine-option-${id}`;

  const select = (id: string): void => {
    selected = id;
    list?.querySelector<HTMLElement>(`#${CSS.escape(optionId(id))}`)?.focus();
  };

  const onkeydown = (event: KeyboardEvent): void => {
    const at = items.findIndex((m) => m.id === selected);
    const last = items.length - 1;
    const to =
      event.key === 'ArrowDown'
        ? Math.min(at + 1, last)
        : event.key === 'ArrowUp'
          ? Math.max(at - 1, 0)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    if (to === null || last < 0) return;
    event.preventDefault();
    select(items[to]!.id);
  };
</script>

<div
  bind:this={list}
  role="listbox"
  aria-label="Machines"
  class="divide-y overflow-hidden rounded-md border"
>
  {#each items as m (m.id)}
    {@const status = machines.shown(m)}
    {@const shown = machineState({ name: m.name, status })}
    {@const stats = status === 'on' ? machineStats.reading(m.id) : null}
    {@const version = m.local ? appVersion : m.version}
    {@const isSelected = selected === m.id}
    {@const name = machineLabel(m)}
    <div
      id={optionId(m.id)}
      role="option"
      aria-selected={isSelected}
      aria-labelledby="{optionId(m.id)}-name"
      aria-describedby="{optionId(m.id)}-about"
      tabindex={isSelected || (selected === null && m === items[0]) ? 0 : -1}
      class={cn(
        'flex cursor-default flex-wrap items-center gap-x-4 gap-y-1.5 px-3 py-2 outline-none',
        'focus-visible:ring-ring/50 focus-visible:ring-2 focus-visible:ring-inset',
        isSelected ? 'bg-muted' : 'hover:bg-muted/50',
      )}
      onclick={() => select(m.id)}
      {onkeydown}
    >
      <div class="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
        <span
          aria-hidden="true"
          class={cn(
            'size-1.5 shrink-0 rounded-full',
            shown.tone === 'green' && 'bg-success-500',
            shown.tone === 'amber' && 'bg-needs-you-500',
            shown.tone === 'red' && 'bg-danger-500',
          )}
        ></span>
        <span id="{optionId(m.id)}-name" class="min-w-0 truncate font-medium">{name}</span>
        <span id="{optionId(m.id)}-about" class="text-muted-foreground min-w-0 truncate text-xs">
          · <span class={cn(shown.tone === 'red' && 'text-danger-700 dark:text-danger-400')}
            >{shown.label}</span
          >
          {#if m.info}· {osLabel(m.info)}{/if}
          {#if version}· {version}{/if}
          {#if !m.local && machineUpdates.behind(m) && machineUpdates.latest}
            <span class="text-needs-you-700 dark:text-needs-you-400"
              >· {machineUpdates.latest} available</span
            >
          {/if}
        </span>
      </div>
      {#if stats}
        <UsageMeters
          {stats}
          {name}
          wsl={m.info?.host === 'wsl'}
          class="w-60 shrink-0 max-sm:w-full"
        />
      {:else if status === 'off'}
        <span class="text-muted-foreground text-xs">No readings while it's off</span>
      {:else if shown.reason}
        <span class="text-muted-foreground min-w-0 text-xs">{shown.reason}</span>
      {/if}
    </div>
  {/each}
</div>
