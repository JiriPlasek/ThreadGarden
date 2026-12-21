<script lang="ts" module>
  /** A machine's row in the list (its option, or its button on the phone). */
  export const machineRowId = (id: string): string => `machine-option-${id}`;
</script>

<script lang="ts">
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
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
   *
   * With `onOpen` (the phone) it is a list of pages instead, as the phone's
   * Settings is: each row a button that opens its machine, its meters
   * wrapped under the name.
   */
  let {
    items,
    selected = $bindable(null),
    onOpen,
  }: {
    items: MachineEntry[];
    /** The selected machine's id. */
    selected?: string | null;
    /** Opens a machine's page (the phone): the rows are buttons, nothing is selected. */
    onOpen?: (id: string) => void;
  } = $props();

  const { machines, machineStats, machineUpdates } = useApp();

  let list = $state<HTMLElement | null>(null);

  const select = (id: string): void => {
    selected = id;
    list?.querySelector<HTMLElement>(`#${CSS.escape(machineRowId(id))}`)?.focus();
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

{#snippet about(m: MachineEntry, shown: ReturnType<typeof machineState>)}
  {@const version = m.local ? appVersion : m.version}
  <span id="{machineRowId(m.id)}-about" class="text-muted-foreground min-w-0 truncate text-xs">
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
{/snippet}

{#snippet dot(shown: ReturnType<typeof machineState>)}
  <span
    aria-hidden="true"
    class={cn(
      'size-1.5 shrink-0 rounded-full',
      shown.tone === 'green' && 'bg-success-500',
      shown.tone === 'amber' && 'bg-needs-you-500',
      shown.tone === 'red' && 'bg-danger-500',
    )}
  ></span>
{/snippet}

{#snippet usage(m: MachineEntry, meters: string)}
  {@const status = machines.shown(m)}
  {@const shown = machineState({ name: m.name, status })}
  {@const stats = status === 'on' ? machineStats.reading(m.id) : null}
  {#if stats}
    <UsageMeters {stats} name={machineLabel(m)} wsl={m.info?.host === 'wsl'} class={meters} />
  {:else if status === 'off'}
    <span class="text-muted-foreground text-xs">No readings while it's off</span>
  {:else if shown.reason}
    <span class="text-muted-foreground min-w-0 text-xs">{shown.reason}</span>
  {/if}
{/snippet}

{#if onOpen}
  <ul aria-label="Machines" class="divide-y overflow-hidden rounded-md border">
    {#each items as m (m.id)}
      {@const shown = machineState({ name: m.name, status: machines.shown(m) })}
      <li>
        <button
          type="button"
          id={machineRowId(m.id)}
          aria-labelledby="{machineRowId(m.id)}-name"
          aria-describedby="{machineRowId(m.id)}-about {machineRowId(m.id)}-usage"
          class={cn(
            'grid w-full min-w-0 gap-1.5 px-3 py-2 text-left outline-none',
            'hover:bg-muted/50 focus-visible:ring-ring/50 focus-visible:ring-2 focus-visible:ring-inset',
          )}
          onclick={() => onOpen(m.id)}
        >
          <span class="flex min-w-0 items-center gap-1.5 text-sm">
            {@render dot(shown)}
            <MachineIcon decorative machineId={m.id} />
            <span id="{machineRowId(m.id)}-name" class="min-w-0 truncate font-medium"
              >{machineLabel(m)}</span
            >
            {@render about(m, shown)}
            <ChevronRightIcon
              class="text-muted-foreground ml-auto size-4 shrink-0"
              aria-hidden="true"
            />
          </span>
          <span id="{machineRowId(m.id)}-usage" class="contents">
            {@render usage(m, 'w-full')}
          </span>
        </button>
      </li>
    {/each}
  </ul>
{:else}
  <div
    bind:this={list}
    role="listbox"
    aria-label="Machines"
    class="divide-y overflow-hidden rounded-md border"
  >
    {#each items as m (m.id)}
      {@const shown = machineState({ name: m.name, status: machines.shown(m) })}
      {@const isSelected = selected === m.id}
      <div
        id={machineRowId(m.id)}
        role="option"
        aria-selected={isSelected}
        aria-labelledby="{machineRowId(m.id)}-name"
        aria-describedby="{machineRowId(m.id)}-about {machineRowId(m.id)}-usage"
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
          {@render dot(shown)}
          <MachineIcon decorative machineId={m.id} />
          <span id="{machineRowId(m.id)}-name" class="min-w-0 truncate font-medium"
            >{machineLabel(m)}</span
          >
          {@render about(m, shown)}
        </div>
        <span id="{machineRowId(m.id)}-usage" class="contents">
          {@render usage(m, 'w-60 shrink-0 max-sm:w-full')}
        </span>
      </div>
    {/each}
  </div>
{/if}
