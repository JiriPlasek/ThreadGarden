<script lang="ts">
  import { untrack } from 'svelte';
  import { supportsAutoResume } from '#lib/projects.js';
  import { checkClass } from '#lib/settings/classes.js';
  import type { MachineEntry } from '#lib/state/machines.svelte.js';

  /**
   * "Continue chats after a usage limit" on a paired machine's card in
   * Settings → Machines. The machine keeps it, so it can be changed only while
   * it is on, and applies at once (This PC's is in Agents).
   */
  let { machine }: { machine: MachineEntry } = $props();

  const isOn = $derived(machine.status === 'on');
  /** The machine's value; undefined until it has said. */
  let on = $state<boolean | undefined>(undefined);
  let saving = $state(false);
  let error = $state<string | null>(null);

  const textOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  $effect(() => {
    if (!isOn || !supportsAutoResume(machine)) return;
    const client = machine.client;
    let current = true;
    untrack(() => {
      error = null;
      client
        .request('settings.get', {})
        .then((s) => {
          if (current) on = s.autoResume;
        })
        .catch((e: unknown) => {
          if (current) error = textOf(e);
        });
    });
    return () => {
      current = false;
    };
  });

  const set = async (value: boolean): Promise<void> => {
    const before = on;
    on = value;
    saving = true;
    error = null;
    try {
      on = (await machine.client.request('settings.set', { autoResume: value })).autoResume;
    } catch (e) {
      on = before;
      error = textOf(e);
    } finally {
      saving = false;
    }
  };
</script>

{#if supportsAutoResume(machine)}
  <div class="grid gap-0.5 border-t pt-2">
    <label class={checkClass}>
      <input
        type="checkbox"
        disabled={!isOn || on === undefined || saving}
        aria-describedby="auto-resume-hint-{machine.id}"
        bind:checked={() => on ?? false, (value) => void set(value)}
      /> Continue chats after a usage limit
    </label>
    <p id="auto-resume-hint-{machine.id}" class="text-muted-foreground pl-6 text-xs">
      {isOn
        ? 'A chat the limit cut off goes on by itself once it resets.'
        : `Changed while ${machine.name} is on.`}
    </p>
    {#if error}<p class="text-destructive pl-6 text-xs" role="alert">{error}</p>{/if}
  </div>
{/if}
