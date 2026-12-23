<script lang="ts">
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { useApp } from '#lib/state/context.js';
  import { machineNameOf, opensLocally } from '#lib/state/machines.svelte.js';
  import type { ShownRun } from './ProcessesList.svelte';
  import ProcessTab from './ProcessTab.svelte';

  /** The output of a run with no chat of its folder (`shown`; null: closed). It stays when the run ends. */
  let { shown = $bindable(null) }: { shown?: ShownRun | null } = $props();

  const { scopes, machines } = useApp();
  const scope = $derived(shown ? scopes.get(shown.machineId) : undefined);
</script>

<Dialog.Root
  open={shown !== null}
  onOpenChange={(o) => {
    if (!o) shown = null;
  }}
>
  <Dialog.Content class="flex h-[70vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
    {#if shown && scope}
      <Dialog.Header class="shrink-0 px-4 py-3 pr-12">
        <Dialog.Title class="truncate text-sm">{shown.run.name}</Dialog.Title>
        <Dialog.Description class="sr-only">The output of {shown.run.name}</Dialog.Description>
      </Dialog.Header>
      <div class="flex min-h-0 flex-1 border-t">
        <ProcessTab
          {scope}
          sessionId={null}
          tab={{
            kind: 'process',
            key: shown.run.key,
            name: shown.run.name,
            folder: '',
            entry: shown.run.entry,
          }}
          machineName={machineNameOf(machines, shown.machineId)}
          local={opensLocally(machines, shown.machineId)}
        />
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
