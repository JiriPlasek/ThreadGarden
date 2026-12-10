<script lang="ts">
  import { panelHeadingClass } from '#lib/settings/classes.js';
  import { tick } from 'svelte';
  import {
    MAX_MACHINE_ADDRESSES,
    MachineAddressSchema,
    MachinePortSchema,
  } from '@threadgarden/protocol';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import XIcon from '@lucide/svelte/icons/x';
  import AddMachineDialog from '#lib/components/AddMachineDialog.svelte';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import MachineUpdate from '#lib/components/MachineUpdate.svelte';
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import PhoneAccess from '#lib/components/PhoneAccess.svelte';
  import PowerSettings from '#lib/components/PowerSettings.svelte';
  import AutoResumeSetting from '#lib/components/AutoResumeSetting.svelte';
  import PlugCard from '#lib/components/phone/PlugCard.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { appVersion, isPhone } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { hostSuffix, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { THIS_PC } from '#lib/state/refs.js';
  import { cn } from '#lib/utils.js';

  /**
   * Settings → Machines: This PC and every paired machine. Edits here are
   * immediate (they are not part of the dialog's Save): a machine's name, its
   * address and port (the pin stays, so a different machine at the new address
   * is still refused), and Remove, which also asks the machine to forget this
   * PC when it can be reached. The phone has no This PC to list, and keeps
   * its own plug details (`PlugCard`): the desktop's power card, which hands
   * the plug's settings to the machine, isn't on the phone.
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

  const { machines, interaction, machineUpdates } = useApp();

  const paired = $derived(machines.list.filter((m) => !m.local));

  type Draft = { name: string; address: string; extra: string[]; port: string };
  /** What the owner typed per machine id; absent: the machine's own values. */
  let drafts = $state<Record<string, Partial<Draft>>>({});
  let busy = $state<Record<string, boolean>>({});
  let errors = $state<Record<string, string | null>>({});

  const valuesOf = (m: MachineEntry): Draft => ({
    name: m.name,
    address: m.address,
    extra: m.addresses?.slice(1) ?? [],
    port: String(m.port),
  });
  /** Equal as typed (the extra addresses are a list). */
  const same = (a: Draft[keyof Draft] | undefined, b: Draft[keyof Draft] | undefined): boolean =>
    JSON.stringify(a) === JSON.stringify(b);
  /** The extra addresses once the empty rows are dropped. */
  const filled = (extra: string[]): string[] => extra.map((x) => x.trim()).filter((x) => x !== '');
  const draftOf = (m: MachineEntry): Draft => ({ ...valuesOf(m), ...drafts[m.id] });
  const edit = (m: MachineEntry, patch: Partial<Draft>): void => {
    drafts[m.id] = { ...drafts[m.id], ...patch };
  };

  /** Once the rows are drawn: focus extra row `i`, or "Also reachable at…" when there's none. */
  const focusExtra = async (id: string, i: number): Promise<void> => {
    await tick();
    (
      document.getElementById(`machine-extra-${id}-${i}`) ??
      document.getElementById(`machine-also-${id}`)
    )?.focus();
  };
  const addExtra = (m: MachineEntry, d: Draft): void => {
    edit(m, { extra: [...d.extra, ''] });
    void focusExtra(m.id, d.extra.length);
  };
  /** The focus goes to the row that takes its place, the one before it, or "Also reachable at…". */
  const removeExtra = (m: MachineEntry, d: Draft, i: number): void => {
    const extra = d.extra.filter((_, j) => j !== i);
    edit(m, { extra });
    void focusExtra(m.id, Math.min(i, extra.length - 1));
  };

  /** The values each machine had when last seen, to tell a change from `machines.changed` from typing. */
  const seen = new Map<string, Draft>();
  $effect(() => {
    const focused = document.activeElement?.id ?? '';
    for (const m of paired) {
      const now = valuesOf(m);
      const before = seen.get(m.id);
      seen.set(m.id, now);
      const draft = drafts[m.id];
      if (!draft) continue;
      for (const key of Object.keys(draft) as (keyof Draft)[]) {
        const external = before !== undefined && !same(before[key], now[key]);
        // A field being edited keeps what is typed; the others follow the service.
        const editing =
          focused === `machine-${key}-${m.id}` || focused.startsWith(`machine-${key}-${m.id}-`);
        if ((external && !editing) || same(draft[key], now[key])) {
          delete draft[key];
        }
      }
      if (Object.keys(draft).length === 0) delete drafts[m.id];
    }
  });
  const dirty = (m: MachineEntry): boolean => {
    const d = draftOf(m);
    return (
      d.name !== m.name ||
      d.address !== m.address ||
      d.port !== String(m.port) ||
      !same(filled(d.extra), m.addresses?.slice(1) ?? [])
    );
  };

  const save = async (m: MachineEntry): Promise<void> => {
    const d = draftOf(m);
    const name = d.name.trim();
    if (!name || name.length > 40) {
      errors[m.id] = 'The name is 1 to 40 characters.';
      return;
    }
    const address = MachineAddressSchema.safeParse(d.address);
    if (!address.success) {
      errors[m.id] = 'The address is an IP address or a host name, such as ubuntu-pc.local.';
      return;
    }
    const port = MachinePortSchema.safeParse(Number(d.port.trim()));
    if (!port.success) {
      errors[m.id] = 'The port is a number from 1 to 65535.';
      return;
    }
    const extras: string[] = [];
    for (const row of filled(d.extra)) {
      const parsed = MachineAddressSchema.safeParse(row);
      if (!parsed.success) {
        errors[m.id] = 'The address is an IP address or a host name, such as ubuntu-pc.local.';
        return;
      }
      extras.push(parsed.data);
    }
    const addresses = [address.data, ...extras];
    const lower = addresses.map((a) => a.trim().toLowerCase());
    if (new Set(lower).size !== lower.length) {
      errors[m.id] = 'Each address only once.';
      return;
    }
    busy[m.id] = true;
    errors[m.id] = null;
    try {
      if (name !== m.name) await machines.rename(m.id, name);
      if (m.addresses === undefined) {
        // A service that does not list addresses keeps the one address.
        if (address.data !== m.address || port.data !== m.port) {
          await machines.setAddress(m.id, address.data, port.data);
        }
      } else if (!same(addresses, m.addresses) || port.data !== m.port) {
        await machines.setAddresses(m.id, addresses, port.data);
      }
      delete drafts[m.id];
    } catch (err) {
      errors[m.id] = err instanceof Error ? err.message : String(err);
    } finally {
      busy[m.id] = false;
    }
  };

  let removing = $state<MachineEntry | null>(null);
  let removeOpen = $state(false);
  /**
   * A machine removed here that did not confirm it forgot this PC (unreachable,
   * locked, or it had already revoked it: the cause is not known).
   */
  let unconfirmed = $state<string | null>(null);

  const remove = async (m: MachineEntry): Promise<void> => {
    const revoked = await machines.remove(m.id);
    delete drafts[m.id];
    unconfirmed = revoked ? null : m.name;
  };

  const fieldClass = 'bg-background h-8 w-full min-w-0 rounded-md border px-2 text-sm';
</script>

<section class="grid gap-3" aria-labelledby="settings-machines">
  <h3 id="settings-machines" class={panelHeadingClass} tabindex="-1">Machines</h3>

  {#if !isPhone}
    <p class="text-sm">{THIS_PC} · Threadgarden {appVersion}</p>
    <!-- The desktop listens for the phone: the phone itself has nothing to offer here. -->
    <PhoneAccess {onStartAtSignIn} {startOnLogin} />
  {/if}

  {#each paired as m (m.id)}
    {@const shown = machineState({ name: m.name, status: machines.shown(m) })}
    {@const d = draftOf(m)}
    <div class="grid min-w-0 gap-2 rounded-md border p-2" role="group" aria-label={m.name}>
      <div class="flex items-center justify-between gap-2 text-xs">
        <span
          class={cn('font-medium', shown.tone === 'red' && 'text-danger-700 dark:text-danger-400')}
          >{shown.label}</span
        >
        {#if shown.reason}<span class="text-muted-foreground">{shown.reason}</span>{/if}
      </div>
      {#if m.version}
        <p class="text-muted-foreground text-xs break-words">
          <span>Threadgarden {m.version}{hostSuffix(m)}</span>
          {#if machineUpdates.behind(m) && machineUpdates.latest}
            <span>· {machineUpdates.latest} available</span>
          {/if}
        </p>
      {/if}
      <div class="grid gap-1">
        <label for="machine-name-{m.id}" class="text-muted-foreground text-xs">Name</label>
        <input
          id="machine-name-{m.id}"
          class={fieldClass}
          maxlength={40}
          autocomplete="off"
          value={d.name}
          oninput={(e) => edit(m, { name: e.currentTarget.value })}
        />
      </div>
      <div class="grid grid-cols-[1fr_6rem] gap-2">
        <div class="grid gap-1">
          <label for="machine-address-{m.id}" class="text-muted-foreground text-xs">Address</label>
          <input
            id="machine-address-{m.id}"
            class={fieldClass}
            spellcheck="false"
            autocomplete="off"
            value={d.address}
            oninput={(e) => edit(m, { address: e.currentTarget.value })}
          />
        </div>
        <div class="grid gap-1">
          <label for="machine-port-{m.id}" class="text-muted-foreground text-xs">Port</label>
          <input
            id="machine-port-{m.id}"
            class={fieldClass}
            inputmode="numeric"
            value={d.port}
            oninput={(e) => edit(m, { port: e.currentTarget.value })}
          />
        </div>
      </div>
      {#if m.addresses !== undefined}
        {#each d.extra as row, i (i)}
          <div class="grid grid-cols-[1fr_auto] gap-2">
            <input
              id="machine-extra-{m.id}-{i}"
              class={fieldClass}
              aria-label="Address {i + 2}"
              spellcheck="false"
              autocomplete="off"
              value={row}
              oninput={(e) =>
                edit(m, {
                  extra: d.extra.map((x, j) => (j === i ? e.currentTarget.value : x)),
                })}
            />
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Remove address {i + 2}"
              onclick={() => removeExtra(m, d, i)}><XIcon aria-hidden="true" /></Button
            >
          </div>
        {/each}
        {#if d.extra.length > 0}
          <p class="text-muted-foreground text-xs">
            Tried after the first one: a Tailscale address, say.
          </p>
        {/if}
        {#if d.extra.length + 1 < MAX_MACHINE_ADDRESSES}
          <div>
            <Button
              id="machine-also-{m.id}"
              variant="ghost"
              size="sm"
              onclick={() => addExtra(m, d)}
            >
              Also reachable at…
            </Button>
          </div>
        {/if}
      {/if}
      <div aria-live="polite">
        {#if errors[m.id]}
          <p class="text-destructive text-xs" role="alert">{errors[m.id]}</p>
        {/if}
      </div>
      <!-- The group names the machine; the buttons say so to assistive technology only, so a long name never widens Settings. -->
      <div class="flex flex-wrap justify-end gap-1.5">
        <Button
          variant="outline"
          size="sm"
          aria-label="Save {m.name}"
          disabled={!dirty(m) || busy[m.id]}
          onclick={() => void save(m)}>Save</Button
        >
        <Button
          variant="ghost"
          size="sm"
          class="text-destructive"
          aria-label="Remove {m.name}"
          onclick={() => {
            removing = m;
            removeOpen = true;
          }}>Remove</Button
        >
      </div>
      <MachineUpdate machine={m} />
      <AutoResumeSetting machine={m} />
      {#if isPhone}
        <PlugCard machine={m} />
      {:else}
        <PowerSettings machine={m} />
      {/if}
    </div>
  {/each}

  {#if unconfirmed}
    <p class="text-muted-foreground text-xs" role="status">
      {unconfirmed} was removed here. It may still list this PC: on {unconfirmed}, run
      <code class="font-mono">threadgarden devices</code> and
      <code class="font-mono">threadgarden revoke &lt;id&gt;</code>.
    </p>
  {/if}

  <div>
    <Button variant="outline" size="sm" onclick={() => (interaction.addMachineOpen = true)}>
      <PlusIcon aria-hidden="true" /> Add machine…
    </Button>
  </div>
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
