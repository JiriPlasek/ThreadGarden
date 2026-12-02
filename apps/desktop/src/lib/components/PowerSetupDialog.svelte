<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    POWER_ERRORS,
    type PowerConfig,
    type ProbeResult,
    type SwitchDevice,
  } from '@threadgarden/protocol';
  import { RequestError } from '#lib/service/client.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import PowerLineFields from '#lib/components/PowerLineFields.svelte';
  import {
    isZigbeeName,
    keptMeasured,
    offWattsFrom,
    plugNameFor,
    powerFailure,
    suggestedName,
    waitSecondsFrom,
    wattsText,
    type PowerFailure,
  } from '#lib/power-setup.js';
  import { useApp } from '#lib/state/context.js';
  import type { MachineEntry } from '#lib/state/machines.svelte.js';

  /**
   * Guided setup of a machine's power switch (Settings → Machines → Power →
   * Set up power control…): Connect (address and web password; the switch is
   * probed), Choose the plug (a Zigbee bridge only), Check (live watts, the
   * "off" line and the wait before switching on). Saving goes through
   * `power.configure`, which keeps the password in the keychain and hands the
   * configuration to the machine. Nothing here ever switches the plug off.
   *
   * Opened for a machine already set up (Change switch…) it is the same steps,
   * started from what is set up: the address, the plug in use, the line and the
   * wait. The password is never shown; left empty, the stored one is used. The
   * draws measured so far are kept only while the switch and the plug stay.
   *
   * The watts in Check are the plug's reading at the last probe; Refresh reads
   * again, and at most once every 5 seconds.
   */
  let { machine, open = $bindable(false) }: { machine: MachineEntry; open?: boolean } = $props();

  const { machines, power } = useApp();

  const PAIR_SECONDS = 60;
  const REFRESH_MS = 5_000;

  type Step = 'connect' | 'choose' | 'check';

  /** What was set up when the dialog opened: null for a first setup. */
  let current = $state<PowerConfig | null>(null);
  const changing = $derived(current !== null);
  let step = $state<Step>('connect');
  let address = $state('');
  let password = $state('');
  let busy = $state(false);
  let failure = $state<PowerFailure | null>(null);
  /** The switch as the last probe found it. */
  let probed = $state<ProbeResult | null>(null);
  /** What the probe was asked with: Refresh and Save use these, not whatever was typed since. */
  let used = $state<{ address: string; password: string } | null>(null);
  let devices = $state<SwitchDevice[]>([]);
  let chosen = $state<string | null>(null);
  let pairNotice = $state<string | null>(null);
  let pairLeft = $state<number | null>(null);
  /** Said to assistive technology once when pairing starts; the countdown itself is not announced. */
  let pairAnnounce = $state('');
  let offWatts = $state('5');
  let minOffSeconds = $state('90');
  let refreshLocked = $state(false);

  let heading = $state<HTMLElement | null>(null);
  let pairTimer: ReturnType<typeof setInterval> | undefined;
  let lockTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped on every reset, so an answer that arrives after the dialog closed is dropped. */
  let run = 0;

  const reset = (): void => {
    run++;
    clearInterval(pairTimer);
    clearTimeout(lockTimer);
    step = 'connect';
    address = current?.address ?? '';
    password = '';
    busy = false;
    failure = null;
    probed = null;
    used = null;
    devices = [];
    chosen = null;
    pairNotice = null;
    pairLeft = null;
    pairAnnounce = '';
    offWatts = String(current?.offWatts ?? 5);
    minOffSeconds = String(current?.minOffSeconds ?? 90);
    refreshLocked = false;
  };

  $effect(() => {
    // Every way the dialog closes ends up here; the password never outlives it.
    // Opening starts from what is set up now (kept as it was while it closes).
    if (open) untrack(() => (current = power.config(machine.id)));
    untrack(reset);
  });

  const goto = async (next: Step): Promise<void> => {
    step = next;
    failure = null;
    await tick();
    heading?.focus();
  };

  const metered = (list: SwitchDevice[]): SwitchDevice[] => list.filter((d) => d.metering);
  const label = (d: SwitchDevice): string => `${d.name ?? d.id} — ${wattsText(d.watts)}`;
  /** A plug can be used when the service accepts its name. */
  const usable = (d: SwitchDevice): boolean => isZigbeeName(d.name ?? d.id);
  const device = $derived(devices.find((d) => d.id === chosen && usable(d)) ?? null);
  const isPlug = $derived(probed?.kind === 'tasmota-plug');

  const probe = async (): Promise<ProbeResult | null> => {
    const local = machines.local;
    if (!local || !used) return null;
    const my = run;
    try {
      const r = await local.client.request('power.probe', used);
      return my === run ? r : null;
    } catch (e) {
      if (my === run) failure = powerFailure(e, used.address);
      return null;
    }
  };

  const connect = async (e: SubmitEvent): Promise<void> => {
    e.preventDefault();
    if (busy || !address.trim() || (!password && !changing)) return;
    busy = true;
    failure = null;
    const my = run;
    // Changing a switch already set up: an empty password means the stored one.
    const pw = password || ((await power.storedPassword(machine.id).catch(() => null)) ?? '');
    if (my !== run) return;
    if (!pw) {
      busy = false;
      failure = { text: "Enter the switch's password." };
      return;
    }
    used = { address: address.trim(), password: pw };
    const r = await probe();
    busy = false;
    if (!r) return;
    probed = r;
    devices = metered(r.devices);
    // The plug in use, when this switch still lists it; else the only one there is.
    const inUse = devices.find((d) => usable(d) && (d.name ?? d.id) === current?.device);
    chosen = inUse?.id ?? (devices.length === 1 ? devices[0]!.id : null);
    await goto(r.kind === 'tasmota-plug' ? 'check' : 'choose');
  };

  const pair = async (): Promise<void> => {
    const local = machines.local;
    if (!local || !used || busy) return;
    const my = run;
    busy = true;
    failure = null;
    pairNotice = null;
    pairLeft = PAIR_SECONDS;
    pairAnnounce = 'Waiting for a new plug, up to a minute.';
    pairTimer = setInterval(() => {
      if (pairLeft !== null && pairLeft > 0) pairLeft--;
    }, 1000);
    try {
      const found = await local.client.request('power.pairPlug', used);
      if (my !== run) return;
      if (!found) {
        pairNotice =
          'No new plug joined. Try again, and hold its button until the LED blinks fast.';
        return;
      }
      let named: SwitchDevice = found;
      try {
        const name = plugNameFor(machine.name);
        await local.client.request('power.rename', { ...used, id: found.id, name });
        named = { ...found, name };
      } catch {
        // It keeps its own id as its name: still usable.
      }
      if (my !== run) return;
      if (!named.metering) {
        failure = {
          text: "This plug can't measure power, so Threadgarden can't tell when the machine is off.",
        };
        return;
      }
      devices = [...devices.filter((d) => d.id !== named.id), named];
      chosen = named.id;
    } catch (e) {
      if (my === run) {
        // Pairing may still be open on the switch: its own message says so.
        failure =
          e instanceof RequestError && e.code === POWER_ERRORS.unreachable && e.message
            ? { text: e.message }
            : powerFailure(e, used.address);
      }
    } finally {
      if (my === run) {
        clearInterval(pairTimer);
        pairLeft = null;
        pairAnnounce = '';
        busy = false;
      }
    }
  };

  const lockRefresh = (): void => {
    refreshLocked = true;
    lockTimer = setTimeout(() => (refreshLocked = false), REFRESH_MS);
  };

  const refresh = async (): Promise<void> => {
    if (busy || refreshLocked) return;
    busy = true;
    failure = null;
    lockRefresh();
    const r = await probe();
    busy = false;
    if (!r) return;
    probed = r;
    devices = metered(r.devices);
    if (!isPlug && chosen && !devices.some((d) => d.id === chosen && usable(d))) chosen = null;
  };

  const off = $derived(offWattsFrom(offWatts));
  const wait = $derived(waitSecondsFrom(minOffSeconds));

  const live = $derived(isPlug ? (probed?.plug?.watts ?? null) : (device?.watts ?? null));

  const save = async (): Promise<void> => {
    if (busy || !probed || !used || off === null || wait === null) return;
    if (!isPlug && !device) return;
    busy = true;
    failure = null;
    const my = run;
    const plug = isPlug ? null : (device!.name ?? device!.id);
    try {
      await power.configure(
        machine.id,
        {
          kind: probed.kind,
          address: used.address,
          device: plug,
          offWatts: off,
          minOffSeconds: wait,
          measured: keptMeasured(power.config(machine.id), used.address, plug),
        },
        used.password,
      );
      open = false;
    } catch (e) {
      if (my === run) failure = powerFailure(e, used.address);
    } finally {
      if (my === run) busy = false;
    }
  };

  const fieldClass = 'bg-background h-8 w-full min-w-0 rounded-md border px-2 text-sm';
  const headingClass = 'text-sm font-medium outline-none';
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="gap-4 p-5 sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title class="text-base"
        >{changing ? 'Change power control' : 'Set up power control'}</Dialog.Title
      >
      <Dialog.Description class="text-xs"
        >Connect the Tasmota power switch {machine.name} is plugged into, so Threadgarden can turn it
        on and shut it down.</Dialog.Description
      >
    </Dialog.Header>

    {#if step === 'connect'}
      <form class="grid gap-3" onsubmit={(e) => void connect(e)}>
        <h4 bind:this={heading} tabindex="-1" class={headingClass}>Connect</h4>
        <div class="grid gap-1">
          <label for="power-address" class="text-muted-foreground text-xs">Address</label>
          <input
            id="power-address"
            class={fieldClass}
            placeholder="192.168.1.9"
            spellcheck="false"
            autocomplete="off"
            bind:value={address}
          />
        </div>
        <div class="grid gap-1">
          <label for="power-password" class="text-muted-foreground text-xs">Password</label>
          <input
            id="power-password"
            type="password"
            class={fieldClass}
            autocomplete="off"
            aria-describedby="power-user-note"
            placeholder={changing ? 'Stored — enter a new one to change it' : undefined}
            bind:value={password}
          />
          <p id="power-user-note" class="text-muted-foreground text-xs">
            User name is always admin
          </p>
        </div>
        {@render problem()}
        <Dialog.Footer>
          <Button type="button" variant="outline" size="sm" onclick={() => (open = false)}
            >Cancel</Button
          >
          <Button
            type="submit"
            size="sm"
            disabled={busy || !address.trim() || (!password && !changing)}
            >{busy ? 'Connecting…' : 'Connect'}</Button
          >
        </Dialog.Footer>
      </form>
    {:else if step === 'choose'}
      <div class="grid gap-3">
        <h4 bind:this={heading} tabindex="-1" class={headingClass}>Choose the plug</h4>
        <fieldset class="grid gap-1.5" disabled={busy}>
          <legend class="sr-only">Plugs that measure power</legend>
          {#each devices as d (d.id)}
            <div class="grid gap-0.5">
              <label class="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="power-plug"
                  value={d.id}
                  bind:group={chosen}
                  disabled={!usable(d)}
                  aria-describedby={usable(d) ? undefined : `power-name-${d.id}`}
                />
                {label(d)}
              </label>
              {#if !usable(d)}
                <p id="power-name-{d.id}" class="text-muted-foreground pl-6 text-xs">
                  Its name has characters Threadgarden can't use. Rename it on the switch's console
                  with ZbName {d.id},{suggestedName(d.name ?? d.id)}, then Refresh.
                </p>
              {/if}
            </div>
          {:else}
            <p class="text-muted-foreground text-xs">
              No plug that measures power is paired with this switch yet.
            </p>
          {/each}
        </fieldset>
        <div class="grid gap-1.5">
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onclick={() => void pair()}>Pair a new plug…</Button
            >
          </div>
          <p class="text-muted-foreground text-xs">
            Hold the plug's button for 5 seconds until its LED blinks fast. Threadgarden waits up to
            a minute, and pairing can't be cancelled, only waited out.
          </p>
          {#if pairLeft !== null}
            <p class="text-xs" aria-hidden="true">Waiting for a new plug… {pairLeft} s</p>
          {/if}
          <p class="sr-only" role="status">{pairAnnounce}</p>
          {#if pairNotice}<p class="text-xs" role="status">{pairNotice}</p>{/if}
        </div>
        {@render problem()}
        <Dialog.Footer>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onclick={() => void goto('connect')}>Back</Button
          >
          <Button
            type="button"
            size="sm"
            disabled={busy || !device}
            onclick={() => void goto('check')}>Next</Button
          >
        </Dialog.Footer>
      </div>
    {:else}
      <form
        class="grid gap-3"
        onsubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h4 bind:this={heading} tabindex="-1" class={headingClass}>Check</h4>
        {#if isPlug}
          <p class="text-xs">
            <span class="rounded border px-1 py-0.5 font-medium">Experimental</span>
            <span class="text-muted-foreground">A Wi-Fi plug running Tasmota.</span>
          </p>
        {/if}
        <div class="flex items-center justify-between gap-2 text-sm">
          <p aria-live="polite">Now drawing {wattsText(live)}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || refreshLocked}
            onclick={() => void refresh()}>Refresh</Button
          >
        </div>
        {#if !isPlug && !device}
          <p class="text-xs" role="status">
            The plug you chose isn't listed any more. Go back and choose it again.
          </p>
        {/if}
        <p class="text-muted-foreground text-xs">
          Turn the machine on and let it run, then off, and see that the number falls.
        </p>
        <PowerLineFields idPrefix="power" bind:offWatts bind:minOffSeconds />
        {@render problem()}
        <Dialog.Footer>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onclick={() => void goto(isPlug ? 'connect' : 'choose')}>Back</Button
          >
          <Button
            type="submit"
            size="sm"
            disabled={busy || off === null || wait === null || (!isPlug && !device)}>Save</Button
          >
        </Dialog.Footer>
      </form>
    {/if}
  </Dialog.Content>
</Dialog.Root>

{#snippet problem()}
  <div aria-live="polite">
    {#if failure}
      <div class="text-destructive text-xs" role="alert">
        {#if 'list' in failure}
          <ul class="list-disc pl-4">
            {#each failure.list as p (p)}<li>{p}</li>{/each}
          </ul>
        {:else}
          <p>{failure.text}</p>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}
