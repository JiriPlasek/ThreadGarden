<script lang="ts">
  import { panelHeadingClass } from '#lib/settings/classes.js';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import AddMachineDialog from '#lib/components/AddMachineDialog.svelte';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { ConnectionDrafts } from '#lib/components/machines/MachineConnection.svelte';
  import MachineDetail from '#lib/components/machines/MachineDetail.svelte';
  import MachineList from '#lib/components/machines/MachineList.svelte';
  import type { MachineTab } from '#lib/components/machines/tabs.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { isPhone } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import type { MachineEntry } from '#lib/state/machines.svelte.js';

  /**
   * Settings → Machines: This PC and every paired machine as a list (each
   * with its state and, while it is on, its RAM, CPU and disk), and the
   * selected machine's tabs under it (`MachineDetail`). This PC is selected
   * first; when the selected machine is removed, This PC is again. Edits here
   * are immediate (they are not part of the dialog's Save), and Remove, which
   * asks first, also asks the machine to forget this PC when it can be
   * reached. The phone has no This PC to list, and keeps its own plug details
   * (`PlugCard`): the desktop's power card, which hands the plug's settings to
   * the machine, isn't on the phone.
   */
  let {
    onStartAtSignIn,
    startOnLogin = false,
  }: {
    /** Start at sign-in was turned on from Let my phone connect (the dialog's form follows). */
    onStartAtSignIn?: () => void;
    /** The dialog's form has Start on login ticked, saved or not (Let my phone connect's offer). */
    startOnLogin?: boolean;
  } = $props();

  const { machines, interaction } = useApp();

  const paired = $derived(machines.list.filter((m) => !m.local));
  /** The phone's own entry is its core: not a machine to list. */
  const listed = $derived(isPhone ? paired : machines.list);

  /** The machine chosen in the list; one that is gone falls back to the first (This PC). */
  let chosen = $state<string | null>(null);
  const selected = $derived(listed.find((m) => m.id === chosen) ?? listed[0] ?? null);
  let tab = $state<MachineTab>('connection');

  // Asked for by the opener ("Open settings" on a machine that needs attention):
  // that machine on its Connection tab. One that is not listed leaves the selection alone.
  $effect(() => {
    const id = interaction.settingsMachine;
    if (id === null) return;
    interaction.settingsMachine = null;
    if (listed.some((m) => m.id === id)) {
      chosen = id;
      tab = 'connection';
    }
  });

  const drafts = new ConnectionDrafts(() => paired);

  let removing = $state<MachineEntry | null>(null);
  let removeOpen = $state(false);
  /**
   * A machine removed here that did not confirm it forgot this PC (unreachable,
   * locked, or it had already revoked it: the cause is not known).
   */
  let unconfirmed = $state<string | null>(null);

  const remove = async (m: MachineEntry): Promise<void> => {
    const revoked = await machines.remove(m.id);
    drafts.forget(m.id);
    if (chosen === m.id) chosen = null;
    unconfirmed = revoked ? null : m.name;
  };
</script>

<section class="grid gap-3" aria-labelledby="settings-machines">
  <div class="flex items-center justify-between gap-2">
    <h3 id="settings-machines" class={panelHeadingClass} tabindex="-1">Machines</h3>
    <Button variant="outline" size="sm" onclick={() => (interaction.addMachineOpen = true)}>
      <PlusIcon aria-hidden="true" /> Add machine…
    </Button>
  </div>

  {#if listed.length > 0}
    <MachineList items={listed} bind:selected={() => selected?.id ?? null, (id) => (chosen = id)} />
  {/if}

  {#if unconfirmed}
    <p class="text-muted-foreground text-xs" role="status">
      {unconfirmed} was removed here. It may still list this PC: on {unconfirmed}, run
      <code class="font-mono">threadgarden devices</code> and
      <code class="font-mono">threadgarden revoke &lt;id&gt;</code>.
    </p>
  {/if}

  {#if selected}
    <MachineDetail
      machine={selected}
      {drafts}
      bind:tab
      onRemove={(m) => {
        removing = m;
        removeOpen = true;
      }}
      {onStartAtSignIn}
      {startOnLogin}
    />
  {/if}
</section>

<AddMachineDialog />

<ConfirmDialog
  bind:open={removeOpen}
  title={`Remove ${removing?.name ?? ''}?`}
  description={`This PC forgets it, and ${removing?.name ?? ''} forgets this PC if it can be reached.`}
  confirmLabel="Remove"
  destructive
  onConfirm={() => (removing ? remove(removing) : undefined)}
  focusAfterConfirm={() => document.getElementById('settings-machines')}
/>
