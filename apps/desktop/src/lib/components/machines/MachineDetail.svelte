<script lang="ts">
  import AutoResumeSetting from '#lib/components/AutoResumeSetting.svelte';
  import ThreadSettings from '#lib/components/ThreadSettings.svelte';
  import MachineUpdate from '#lib/components/MachineUpdate.svelte';
  import MemoryLimitSetting from '#lib/components/MemoryLimitSetting.svelte';
  import PhoneAccess from '#lib/components/PhoneAccess.svelte';
  import PowerSettings from '#lib/components/PowerSettings.svelte';
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import MachineConnection, {
    type ConnectionDrafts,
  } from '#lib/components/machines/MachineConnection.svelte';
  import { machineIcons } from '#lib/components/machines/icons.js';
  import {
    TAB_LABELS,
    hasPowerControl,
    tabsFor,
    type MachineTab,
  } from '#lib/components/machines/tabs.js';
  import PlugCard from '#lib/components/phone/PlugCard.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { usageDetail } from '#lib/format/machine-usage.js';
  import { isPhone } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { hostSuffix, machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * The selected machine in Settings → Machines: its name, state and exact
   * figures on top, with the way to its last day (`History`: the Machines
   * window, not on the phone), then its tabs (`tabsFor`). A paired machine has
   * Connection, Power (the phone's own plug details on the phone), Memory, Updates
   * and Chats; This PC has Phone. When the open tab isn't there for this
   * machine, its first one shows. ← and → move along the tabs.
   *
   * `stacked` (the phone's page for the machine): no tabs, every part at once,
   * each under a small heading.
   */
  let {
    machine: m,
    drafts,
    tab = $bindable(),
    onRemove,
    onStartAtSignIn,
    startOnLogin,
    stacked = false,
  }: {
    machine: MachineEntry;
    drafts: ConnectionDrafts;
    /** The tab last chosen; this machine may not have it. */
    tab: MachineTab;
    /** Every part stacked under its heading instead of tabs (the phone). */
    stacked?: boolean;
    onRemove: (m: MachineEntry) => void;
    onStartAtSignIn?: () => void;
    startOnLogin: boolean;
  } = $props();

  const { interaction, machines, machineStats, machineUpdates, power } = useApp();

  const name = $derived(machineLabel(m));
  const status = $derived(machines.shown(m));
  const shown = $derived(machineState({ name: m.name, status }));
  const figures = $derived.by(() => {
    const stats = status === 'on' ? machineStats.reading(m.id) : null;
    return stats ? usageDetail(stats, m.info?.host === 'wsl') : null;
  });
  const tabs = $derived(tabsFor(m, { phone: isPhone, hasPower: hasPowerControl(m, power) }));
  const open = $derived(tabs.includes(tab) ? tab : tabs[0]);

  let strip = $state<HTMLElement | null>(null);
  // Each machine's own: unique however many details show.
  const tabId = (t: MachineTab): string => `machine-${m.id}-tab-${t}`;
  const panelId = $derived(`machine-${m.id}-panel`);
  const headingId = (t: MachineTab): string => `machine-${m.id}-heading-${t}`;

  const choose = (t: MachineTab): void => {
    tab = t;
    strip?.querySelector<HTMLElement>(`#${CSS.escape(tabId(t))}`)?.focus();
  };

  /** The parts were the stacked sections of a card: the first one needs no rule above it. */
  const partsClass = 'grid min-w-0 gap-2 [&>:first-child]:border-t-0 [&>:first-child]:pt-0';

  const onkeydown = (event: KeyboardEvent): void => {
    if (open === undefined) return;
    const at = tabs.indexOf(open);
    const last = tabs.length - 1;
    const to =
      event.key === 'ArrowRight'
        ? at === last
          ? 0
          : at + 1
        : event.key === 'ArrowLeft'
          ? at === 0
            ? last
            : at - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    if (to === null) return;
    event.preventDefault();
    choose(tabs[to]!);
  };
</script>

{#snippet part(t: MachineTab)}
  {#if t === 'connection'}
    <MachineConnection machine={m} {drafts} {onRemove} />
  {:else if t === 'power'}
    {#if isPhone}
      <PlugCard machine={m} />
    {:else}
      <PowerSettings machine={m} />
    {/if}
  {:else if t === 'memory'}
    <MemoryLimitSetting machine={m} />
  {:else if t === 'updates'}
    {#if m.version}
      <p class="text-muted-foreground text-xs break-words">
        <span>Threadgarden {m.version}{hostSuffix(m)}</span>
        {#if machineUpdates.behind(m) && machineUpdates.latest}
          <span>· {machineUpdates.latest} available</span>
        {/if}
      </p>
    {:else}
      <p class="text-muted-foreground text-xs">
        Not reached yet: its version shows once it connects.
      </p>
    {/if}
    <MachineUpdate machine={m} />
  {:else if t === 'chats'}
    <AutoResumeSetting machine={m} />
    <ThreadSettings machine={m} />
  {:else}
    <!-- The desktop listens for the phone: the phone itself has nothing to offer here. -->
    <PhoneAccess {onStartAtSignIn} {startOnLogin} />
  {/if}
{/snippet}

<div
  class={cn('grid min-w-0', stacked ? 'gap-4' : 'gap-3 rounded-md border p-3')}
  role="group"
  aria-label={name}
>
  <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
    <div class="flex min-w-0 items-baseline gap-2">
      <span class="min-w-0 truncate text-sm font-medium">{name}</span>
      <span
        class={cn(
          'shrink-0 text-xs',
          shown.tone === 'red' && 'text-danger-700 dark:text-danger-400',
        )}>{shown.label}</span
      >
      {#if shown.reason}<span class="text-muted-foreground min-w-0 text-xs">{shown.reason}</span
        >{/if}
    </div>
    {#if figures || !isPhone}
      <div class={cn('flex items-baseline gap-2', !isPhone && 'ml-auto')}>
        {#if figures}
          <span class="text-muted-foreground text-xs tabular-nums">{figures}</span>
        {/if}
        {#if !isPhone}
          <Button variant="outline" size="xs" onclick={() => interaction.openMachine(m.id)}>
            History
          </Button>
        {/if}
      </div>
    {/if}
  </div>

  {#if !machines.iconsDisabled}
    {@const selectedIcon = machines.iconFor(m.id)}
    <div class={stacked ? 'grid gap-1' : 'flex min-w-0 items-center gap-2'}>
      <span class="text-muted-foreground text-xs">Icon</span>
      <div
        role="radiogroup"
        aria-label="Machine icon"
        class={stacked ? 'grid grid-cols-6 gap-1' : 'flex flex-wrap gap-1'}
      >
        {#each machineIcons as { id, label, Icon } (id)}
          <label
            title={label}
            class={cn(
              'text-muted-foreground hover:bg-accent hover:text-foreground relative flex cursor-pointer items-center justify-center rounded-md border border-transparent',
              'has-[:checked]:border-primary has-[:checked]:bg-primary/10 has-[:checked]:text-primary has-[:focus-visible]:ring-ring/50 has-[:focus-visible]:ring-2',
              !stacked && 'size-7',
            )}
          >
            <input
              type="radio"
              name="machine-icon"
              class="sr-only"
              aria-label={label}
              value={id}
              checked={id === selectedIcon}
              onchange={() => machines.setIcon(m.id, id)}
            />
            <Icon class={stacked ? 'size-5' : 'size-4'} aria-hidden="true" />
          </label>
        {/each}
      </div>
    </div>
  {/if}

  {#if stacked}
    <!-- Each machine's parts are their own: nothing typed or loaded for one shows for another. -->
    {#key m.id}
      {#each tabs as t (t)}
        <section class="grid min-w-0 gap-2" aria-labelledby={headingId(t)}>
          <h4
            id={headingId(t)}
            class="text-muted-foreground text-[0.6875rem] font-medium tracking-wide uppercase"
          >
            {TAB_LABELS[t]}
          </h4>
          <div class={partsClass}>{@render part(t)}</div>
        </section>
      {/each}
    {/key}
  {:else if open}
    <div
      bind:this={strip}
      role="tablist"
      aria-label="{name} settings"
      class="flex gap-1 border-b text-xs"
    >
      {#each tabs as t (t)}
        <button
          type="button"
          role="tab"
          id={tabId(t)}
          aria-selected={open === t}
          aria-controls={panelId}
          tabindex={open === t ? 0 : -1}
          class={cn(
            '-mb-px border-b-2 px-2.5 py-1.5 outline-none',
            'focus-visible:ring-ring/50 focus-visible:ring-2',
            open === t
              ? 'border-primary text-foreground'
              : 'text-muted-foreground hover:text-foreground border-transparent',
          )}
          onclick={() => choose(t)}
          {onkeydown}>{TAB_LABELS[t]}</button
        >
      {/each}
    </div>

    <div id={panelId} role="tabpanel" aria-labelledby={tabId(open)} class={partsClass}>
      <!-- Each machine's parts are their own: nothing typed or loaded for one shows for another. -->
      {#key m.id}
        {@render part(open)}
      {/key}
    </div>
  {/if}
</div>
