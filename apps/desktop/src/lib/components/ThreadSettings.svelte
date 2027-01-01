<script lang="ts">
  import type { Settings } from '@threadgarden/protocol';
  import { supportsChatThreads } from '#lib/projects.js';
  import type { MachineEntry } from '#lib/state/machines.svelte.js';
  import ThreadFields from './ThreadFields.svelte';

  /** A paired machine stores its own choices. Local changes use Agents' Save instead. */
  let { machine }: { machine: MachineEntry } = $props();
  type Values = Pick<Settings, 'chatThreads' | 'chatThreadsAtOnce'>;
  let current = $state.raw<Values>();
  let saving = $state(false);
  let error = $state('');
  let generation = 0;
  let retry = $state(0);
  const online = $derived(machine.status === 'on');

  const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  $effect(() => {
    void retry;
    const token = ++generation;
    current = undefined;
    saving = false;
    error = '';
    if (!online || !supportsChatThreads(machine)) return;
    machine.client.request('settings.get', {}).then(
      (settings) => {
        if (token === generation) current = settings;
      },
      (err: unknown) => {
        if (token === generation) error = message(err);
      },
    );
    return () => {
      generation++;
    };
  });

  const set = async (patch: Partial<Values>): Promise<void> => {
    if (!current || !online || saving) return;
    const token = generation;
    const before = current;
    current = { ...before, ...patch };
    saving = true;
    error = '';
    try {
      const updated = await machine.client.request('settings.set', patch);
      if (token === generation) current = updated;
    } catch (e) {
      if (token !== generation) return;
      current = before;
      error = message(e);
    } finally {
      if (token === generation) saving = false;
    }
  };
</script>

{#if supportsChatThreads(machine)}
  <div class="grid gap-1 border-t pt-2">
    {#if current}
      <ThreadFields
        value={current}
        disabled={!online || saving}
        onChange={(patch) => void set(patch)}
      />
    {:else if !online}
      <p class="text-muted-foreground text-xs">Connect to {machine.name} to change Threads.</p>
    {:else if error}
      <button type="button" class="justify-self-start text-xs underline" onclick={() => retry++}
        >Retry loading Threads</button
      >
    {:else}
      <p class="text-muted-foreground text-xs">Loading thread settings…</p>
    {/if}
    {#if error}<p class="text-destructive text-xs" role="alert">{error}</p>{/if}
  </div>
{/if}
