<script lang="ts">
  import { MIN_MEMORY_LIMIT_BYTES, type MemoryLimit } from '@threadgarden/protocol';
  import { untrack } from 'svelte';
  import { bytesText } from '#lib/format/machine-usage.js';
  import type { MachineEntry } from '#lib/state/machines.svelte.js';

  /**
   * The Memory tab of a paired Linux machine in Settings → Machines: how much of
   * its memory Threadgarden and its agents may use together. The machine keeps
   * it, so it can be changed only while it is on, and applies at once.
   */
  let { machine }: { machine: MachineEntry } = $props();

  const isOn = $derived(machine.status === 'on');
  /** What the machine says; undefined until it has. */
  let limit = $state.raw<MemoryLimit | undefined>(undefined);
  /** The choice being saved. */
  let saving = $state<string | null>(null);
  let error = $state<string | null>(null);

  const textOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const NONE = 'none';
  const keyOf = (percent: number | null): string => (percent === null ? NONE : String(percent));

  /** Every 5 %, as far as the machine takes it, and what it has now (set in a terminal, say). */
  const choices = $derived.by(() => {
    if (!limit) return [];
    const { percent, totalBytes } = limit;
    const steps = Array.from({ length: 18 }, (_, i) => 95 - i * 5).filter(
      (p) => (totalBytes * p) / 100 >= MIN_MEMORY_LIMIT_BYTES,
    );
    if (percent !== null && !steps.includes(percent)) steps.push(percent);
    return steps
      .sort((a, b) => b - a)
      .map((p) => ({ key: keyOf(p), label: `${p}% (${bytesText((totalBytes * p) / 100)})` }));
  });

  $effect(() => {
    if (!isOn) return;
    const client = machine.client;
    let current = true;
    untrack(() => {
      error = null;
      client
        .request('machine.memoryLimit', {})
        .then((l) => {
          if (current) limit = l;
        })
        .catch((e: unknown) => {
          if (current) error = textOf(e);
        });
    });
    return () => {
      current = false;
    };
  });

  const set = async (key: string): Promise<void> => {
    saving = key;
    error = null;
    try {
      limit = await machine.client.request('machine.setMemoryLimit', {
        percent: key === NONE ? null : Number(key),
      });
    } catch (e) {
      error = textOf(e);
    } finally {
      saving = null;
    }
  };
</script>

<div class="grid gap-1 border-t pt-2">
  <label for="memory-limit-{machine.id}" class="text-muted-foreground text-xs">
    Most memory Threadgarden may use
  </label>
  <select
    id="memory-limit-{machine.id}"
    class="bg-background h-8 w-44 rounded-md border px-2 text-sm"
    disabled={!isOn || !limit || saving !== null}
    aria-describedby="memory-limit-hint-{machine.id}"
    bind:value={() => saving ?? (limit ? keyOf(limit.percent) : ''), (key: string) => void set(key)}
  >
    {#if !limit}<option value="" hidden></option>{/if}
    <option value={NONE}>No limit</option>
    {#each choices as c (c.key)}
      <option value={c.key}>{c.label}</option>
    {/each}
  </select>
  <div id="memory-limit-hint-{machine.id}" class="text-muted-foreground grid gap-1 text-xs">
    <p>
      {#if limit?.percent === null}
        Without a limit, agents that use too much memory can make the whole machine stop responding.
      {:else}
        For Threadgarden and its agents together. Past it, Linux ends the largest of their programs,
        so the rest of the machine keeps working.
      {/if}
    </p>
    {#if isOn && limit}
      <p>
        They use {bytesText(limit.usedBytes)} of the machine's {bytesText(limit.totalBytes)} now.
      </p>
    {:else if !isOn}
      <p>Changed while {machine.name} is on.</p>
    {/if}
  </div>
  {#if error}<p class="text-destructive text-xs" role="alert">{error}</p>{/if}
</div>
