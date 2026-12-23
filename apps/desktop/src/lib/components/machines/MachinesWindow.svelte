<script lang="ts">
  import { untrack } from 'svelte';
  import MachineLoad from '#lib/components/machines/MachineLoad.svelte';
  import MachineRows from '#lib/components/machines/MachineRows.svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import type { Range } from '#lib/machines/graph.js';
  import { useApp } from '#lib/state/context.js';
  import { cn } from '#lib/utils.js';

  /**
   * The Machines window (bottom bar design, part 2): every machine beside the
   * one on show, with its last hour or day. The bottom bar opens it on the
   * machine clicked, Ctrl/Cmd+K on the one it was last on, "History" in
   * Settings on that machine. It and Settings take each other's place.
   */
  const { interaction, machineHistory, machines, pings } = useApp();

  const RANGES: readonly { value: Range; label: string }[] = [
    { value: 'hour', label: 'Last hour' },
    { value: 'day', label: 'Last 24 hours' },
  ];

  const machine = $derived(
    (interaction.machinesShown === null ? undefined : machines.get(interaction.machinesShown)) ??
      machines.local ??
      machines.list[0],
  );

  let content = $state<HTMLElement | null>(null);

  // The pings are measured while it is open.
  $effect(() => {
    if (interaction.machinesOpen) return untrack(() => pings.watch());
  });
</script>

<Dialog.Root bind:open={interaction.machinesOpen}>
  <Dialog.Content
    bind:ref={content}
    class="flex h-[min(36rem,90vh)] flex-col gap-0 overflow-clip p-0 sm:max-w-4xl"
    onOpenAutoFocus={(e) => {
      e.preventDefault();
      content?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.focus();
    }}
  >
    <Dialog.Header
      class="min-h-16 flex-row flex-wrap items-center gap-x-4 gap-y-2 border-b px-5 py-2 pr-14"
    >
      <Dialog.Title class="text-base">Machines</Dialog.Title>
      <Dialog.Description class="sr-only">
        How loaded each machine is, now and over the last hour or day.
      </Dialog.Description>
      <fieldset class="bg-muted/60 flex rounded-md border p-0.5">
        <legend class="sr-only">Range</legend>
        {#each RANGES as { value, label } (value)}
          {@const chosen = machineHistory.range === value}
          <label
            class={cn(
              'has-[:focus-visible]:ring-ring/50 relative rounded px-2.5 py-1 text-xs has-[:focus-visible]:ring-2',
              chosen
                ? 'bg-background text-foreground font-medium shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <input
              type="radio"
              class="sr-only"
              name="machines-range"
              {value}
              checked={chosen}
              onchange={() => (machineHistory.range = value)}
            />
            {label}
          </label>
        {/each}
      </fieldset>
    </Dialog.Header>
    <!-- Beside each other where there is room for it, by the size of the text. Else on top of
         each other in one scroller: the smallest window at 150 % has a few lines for both. Only
         a list longer than its part scrolls by itself in there. -->
    <div class="@container min-h-0 flex-1">
      <div
        class="flex h-full flex-col overflow-y-auto [scrollbar-width:thin] @xl:flex-row @xl:overflow-visible"
      >
        <MachineRows
          selected={machine?.id}
          onSelect={(id) => (interaction.machinesShown = id)}
          class="max-h-[45%] shrink-0 overflow-y-auto border-b [scrollbar-width:thin] @xl:max-h-none @xl:w-72 @xl:border-r @xl:border-b-0"
        />
        <div
          class="flex shrink-0 grow flex-col px-5 py-3 [scrollbar-width:thin] @xl:min-w-0 @xl:flex-1 @xl:overflow-y-auto"
        >
          {#if machine}
            {#key machine.id}<MachineLoad {machine} />{/key}
          {/if}
        </div>
      </div>
    </div>
  </Dialog.Content>
</Dialog.Root>
