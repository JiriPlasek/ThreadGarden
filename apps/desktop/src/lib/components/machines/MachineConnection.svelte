<script lang="ts" module>
  import type { MachineEntry } from '#lib/state/machines.svelte.js';

  type Draft = { name: string; address: string; extra: string[]; port: string };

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

  /**
   * What the owner typed in each paired machine's Connection tab, by machine
   * id, with each one's error and whether its Save is running. Made once by
   * the Machines page, so switching machines or tabs keeps what was typed;
   * a change from `machines.changed` replaces what was typed, except in the
   * field being typed in. Made during a component's set-up (it has an effect).
   */
  export class ConnectionDrafts {
    /** Absent: the machine's own values. */
    drafts = $state<Record<string, Partial<Draft>>>({});
    busy = $state<Record<string, boolean>>({});
    errors = $state<Record<string, string | null>>({});
    /** The values each machine had when last seen, to tell a change from `machines.changed` from typing. */
    private seen = new Map<string, Draft>();

    constructor(paired: () => MachineEntry[]) {
      $effect(() => {
        const focused = document.activeElement?.id ?? '';
        for (const m of paired()) {
          const now = valuesOf(m);
          const before = this.seen.get(m.id);
          this.seen.set(m.id, now);
          const draft = this.drafts[m.id];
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
          if (Object.keys(draft).length === 0) delete this.drafts[m.id];
        }
      });
    }

    draftOf = (m: MachineEntry): Draft => ({ ...valuesOf(m), ...this.drafts[m.id] });

    edit = (m: MachineEntry, patch: Partial<Draft>): void => {
      this.drafts[m.id] = { ...this.drafts[m.id], ...patch };
    };

    /** A removed machine's typing goes with it. */
    forget = (id: string): void => {
      delete this.drafts[id];
    };

    dirty = (m: MachineEntry): boolean => {
      const d = this.draftOf(m);
      return (
        d.name !== m.name ||
        d.address !== m.address ||
        d.port !== String(m.port) ||
        !same(filled(d.extra), m.addresses?.slice(1) ?? [])
      );
    };
  }
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import {
    MAX_MACHINE_ADDRESSES,
    MachineAddressSchema,
    MachinePortSchema,
  } from '@threadgarden/protocol';
  import XIcon from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import { useApp } from '#lib/state/context.js';

  /**
   * A paired machine's Connection tab in Settings → Machines: its name, its
   * address and port, the addresses also tried ("Also reachable at…"), Save
   * and Remove. Edits are immediate (not part of the dialog's Save); the pin
   * stays, so a different machine at a new address is still refused. Remove
   * asks first (`onRemove`: the page's confirmation).
   */
  let {
    machine: m,
    drafts,
    onRemove,
  }: {
    machine: MachineEntry;
    drafts: ConnectionDrafts;
    onRemove: (m: MachineEntry) => void;
  } = $props();

  const { machines } = useApp();

  const d = $derived(drafts.draftOf(m));

  /** Once the rows are drawn: focus extra row `i`, or "Also reachable at…" when there's none. */
  const focusExtra = async (id: string, i: number): Promise<void> => {
    await tick();
    (
      document.getElementById(`machine-extra-${id}-${i}`) ??
      document.getElementById(`machine-also-${id}`)
    )?.focus();
  };
  const addExtra = (): void => {
    const at = d.extra.length;
    drafts.edit(m, { extra: [...d.extra, ''] });
    void focusExtra(m.id, at);
  };
  /** The focus goes to the row that takes its place, the one before it, or "Also reachable at…". */
  const removeExtra = (i: number): void => {
    const extra = d.extra.filter((_, j) => j !== i);
    drafts.edit(m, { extra });
    void focusExtra(m.id, Math.min(i, extra.length - 1));
  };

  const save = async (m: MachineEntry): Promise<void> => {
    const { errors, busy } = drafts;
    const d = drafts.draftOf(m);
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
      drafts.forget(m.id);
    } catch (err) {
      errors[m.id] = err instanceof Error ? err.message : String(err);
    } finally {
      busy[m.id] = false;
    }
  };

  const fieldClass = 'bg-background h-8 w-full min-w-0 rounded-md border px-2 text-sm';
</script>

<div class="grid gap-2">
  <div class="grid gap-1">
    <label for="machine-name-{m.id}" class="text-muted-foreground text-xs">Name</label>
    <input
      id="machine-name-{m.id}"
      class={fieldClass}
      maxlength={40}
      autocomplete="off"
      value={d.name}
      oninput={(e) => drafts.edit(m, { name: e.currentTarget.value })}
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
        oninput={(e) => drafts.edit(m, { address: e.currentTarget.value })}
      />
    </div>
    <div class="grid gap-1">
      <label for="machine-port-{m.id}" class="text-muted-foreground text-xs">Port</label>
      <input
        id="machine-port-{m.id}"
        class={fieldClass}
        inputmode="numeric"
        value={d.port}
        oninput={(e) => drafts.edit(m, { port: e.currentTarget.value })}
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
            drafts.edit(m, {
              extra: d.extra.map((x, j) => (j === i ? e.currentTarget.value : x)),
            })}
        />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Remove address {i + 2}"
          onclick={() => removeExtra(i)}><XIcon aria-hidden="true" /></Button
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
        <Button id="machine-also-{m.id}" variant="ghost" size="sm" onclick={addExtra}>
          Also reachable at…
        </Button>
      </div>
    {/if}
  {/if}
  <div aria-live="polite">
    {#if drafts.errors[m.id]}
      <p class="text-destructive text-xs" role="alert">{drafts.errors[m.id]}</p>
    {/if}
  </div>
  <!-- The group names the machine; the buttons say so to assistive technology only, so a long name never widens Settings. -->
  <div class="flex flex-wrap justify-end gap-1.5">
    <Button
      variant="outline"
      size="sm"
      aria-label="Save {m.name}"
      disabled={!drafts.dirty(m) || drafts.busy[m.id]}
      onclick={() => void save(m)}>Save</Button
    >
    <Button
      variant="ghost"
      size="sm"
      class="text-destructive"
      aria-label="Remove {m.name}"
      onclick={() => onRemove(m)}>Remove</Button
    >
  </div>
</div>
