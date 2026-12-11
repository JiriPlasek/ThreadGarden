<script lang="ts">
  import AutoResumeSetting from '#lib/components/AutoResumeSetting.svelte';
  import MachineUpdate from '#lib/components/MachineUpdate.svelte';
  import PhoneAccess from '#lib/components/PhoneAccess.svelte';
  import PowerSettings from '#lib/components/PowerSettings.svelte';
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import MachineConnection, {
    type ConnectionDrafts,
  } from '#lib/components/machines/MachineConnection.svelte';
  import {
    TAB_LABELS,
    hasPowerControl,
    tabsFor,
    type MachineTab,
  } from '#lib/components/machines/tabs.js';
  import PlugCard from '#lib/components/phone/PlugCard.svelte';
  import { usageDetail } from '#lib/format/machine-usage.js';
  import { isPhone } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { hostSuffix, machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';

  /**
   * The selected machine in Settings → Machines: its name, state and exact
   * figures on top, then its tabs (`tabsFor`). A paired machine has
   * Connection, Power (the phone's own plug details on the phone), Updates
   * and Chats; This PC has Phone. When the open tab isn't there for this
   * machine, its first one shows. ← and → move along the tabs.
   */
  let {
    machine: m,
    drafts,
    tab = $bindable(),
    onRemove,
    onStartAtSignIn,
    startOnLogin,
  }: {
    machine: MachineEntry;
    drafts: ConnectionDrafts;
    /** The tab last chosen; this machine may not have it. */
    tab: MachineTab;
    onRemove: (m: MachineEntry) => void;
    onStartAtSignIn?: () => void;
    startOnLogin: boolean;
  } = $props();

  const { machines, machineStats, machineUpdates, power } = useApp();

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
  const tabId = (t: MachineTab): string => `machine-tab-${t}`;

  const choose = (t: MachineTab): void => {
    tab = t;
    strip?.querySelector<HTMLElement>(`#${tabId(t)}`)?.focus();
  };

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

<div class="grid min-w-0 gap-3 rounded-md border p-3" role="group" aria-label={name}>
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
    {#if figures}
      <span class="text-muted-foreground text-xs tabular-nums">{figures}</span>
    {/if}
  </div>

  {#if open}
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
          aria-controls="machine-panel"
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

    <!-- The parts were the stacked sections of a card: the first one needs no rule above it. -->
    <div
      id="machine-panel"
      role="tabpanel"
      aria-labelledby={tabId(open)}
      class="grid min-w-0 gap-2 [&>:first-child]:border-t-0 [&>:first-child]:pt-0"
    >
      <!-- Each machine's parts are their own: nothing typed or loaded for one shows for another. -->
      {#key m.id}
        {#if open === 'connection'}
          <MachineConnection machine={m} {drafts} {onRemove} />
        {:else if open === 'power'}
          {#if isPhone}
            <PlugCard machine={m} />
          {:else}
            <PowerSettings machine={m} />
          {/if}
        {:else if open === 'updates'}
          {#if m.version}
            <p class="text-muted-foreground text-xs break-words">
              <span>Threadgarden {m.version}{hostSuffix(m)}</span>
              {#if machineUpdates.behind(m) && machineUpdates.latest}
                <span>· {machineUpdates.latest} available</span>
              {/if}
            </p>
          {/if}
          <MachineUpdate machine={m} />
        {:else if open === 'chats'}
          <AutoResumeSetting machine={m} />
        {:else}
          <!-- The desktop listens for the phone: the phone itself has nothing to offer here. -->
          <PhoneAccess {onStartAtSignIn} {startOnLogin} />
        {/if}
      {/key}
    </div>
  {/if}
</div>
