<script lang="ts">
  import { Popover } from 'bits-ui';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { useApp } from '#lib/state/context.js';
  import { machineAway, machineNameOf, opensLocally } from '#lib/state/machines.svelte.js';
  import { cn } from '#lib/utils.js';
  import ProcessesList, { type ShownRun } from './ProcessesList.svelte';
  import ProcessTab from './ProcessTab.svelte';

  /**
   * "▶ N processes" (spec "The bottom-strip indicator"): the processes
   * running on the connected machines, and the crashed ones waiting to be
   * dismissed (then it's red); hidden with neither. It opens their list
   * (`ProcessesList`): a popover over the bottom strip, or on the phone
   * (`phone`, a row of the home screen) a sheet. A run with no chat of its
   * folder shows its output in a dialog of its own.
   */
  let {
    phone = false,
    class: className,
    onOpened,
  }: {
    phone?: boolean;
    class?: string;
    /** A row opened its chat. */
    onOpened?: () => void;
  } = $props();

  const { scopes, machines } = useApp();

  const connected = $derived(scopes.all().filter((s) => !machineAway(machines, s.machineId)));
  const running = $derived(connected.reduce((n, s) => n + s.processes.running.length, 0));
  const failed = $derived(connected.reduce((n, s) => n + s.processes.failed.length, 0));
  const count = $derived(running + failed);
  const label = $derived(`▶ ${count} ${count === 1 ? 'process' : 'processes'}`);

  let open = $state(false);
  let shown = $state.raw<ShownRun | null>(null);
  const shownScope = $derived(shown ? scopes.get(shown.machineId) : undefined);

  const opened = (): void => {
    open = false;
    onOpened?.();
  };
  const showOutput = (s: ShownRun): void => {
    open = false;
    shown = s;
  };
</script>

{#if count > 0}
  {#if phone}
    <button
      type="button"
      class={cn(className, failed > 0 && 'text-destructive')}
      data-failed={failed > 0 || undefined}
      onclick={() => (open = true)}>{label}</button
    >
    <Dialog.Root bind:open>
      <Dialog.Content class="grid-cols-[minmax(0,1fr)] gap-2 p-3">
        <Dialog.Header>
          <Dialog.Title class="text-base">Processes</Dialog.Title>
          <Dialog.Description class="sr-only">The processes on your machines</Dialog.Description>
        </Dialog.Header>
        <ProcessesList onOpened={opened} onShowOutput={showOutput} />
      </Dialog.Content>
    </Dialog.Root>
  {:else}
    <Popover.Root bind:open>
      <Popover.Trigger
        class={cn(
          'hover:bg-accent focus-visible:ring-ring/50 flex h-6 shrink-0 items-center rounded px-2 tabular-nums outline-none focus-visible:ring-2',
          failed > 0 ? 'text-destructive' : 'text-muted-foreground hover:text-foreground',
          className,
        )}
        data-failed={failed > 0 || undefined}>{label}</Popover.Trigger
      >
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="end"
          sideOffset={6}
          class="bg-popover text-popover-foreground ring-foreground/10 z-50 max-h-[60vh] w-[28rem] max-w-[calc(100vw_-_1rem)] overflow-y-auto rounded-md p-1 shadow-md ring-1 outline-none"
        >
          <ProcessesList onOpened={opened} onShowOutput={showOutput} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  {/if}
{/if}

<Dialog.Root
  open={shown !== null}
  onOpenChange={(o) => {
    if (!o) shown = null;
  }}
>
  <Dialog.Content class="flex h-[70vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
    {#if shown && shownScope}
      <Dialog.Header class="shrink-0 px-4 py-3 pr-12">
        <Dialog.Title class="truncate text-sm">{shown.run.name}</Dialog.Title>
        <Dialog.Description class="sr-only">The output of {shown.run.name}</Dialog.Description>
      </Dialog.Header>
      <div class="flex min-h-0 flex-1 border-t">
        <ProcessTab
          scope={shownScope}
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
