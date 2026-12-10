<script lang="ts">
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openExternal } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import type { MachineEntry } from '#lib/state/machines.svelte.js';

  /**
   * The update part of a paired machine's card in Settings → Machines: the
   * button (or why there is none), how far a running update is, how the last
   * one ended and the question when chats would stop. The version line itself
   * is the card's.
   */
  let { machine }: { machine: MachineEntry } = $props();

  const { machineUpdates, machines, updates } = useApp();

  const windows = $derived(machine.info?.platform === 'win32');
  const guide = $derived(
    windows
      ? 'https://github.com/JiriPlasek/ThreadGarden/blob/main/docs/windows-machines.md#updating'
      : 'https://github.com/JiriPlasek/ThreadGarden/blob/main/docs/remote-machines.md#upgrading',
  );
  const arm64 = $derived(machine.info?.arch === 'arm64');
  const ARM64_GUIDE =
    'https://github.com/JiriPlasek/ThreadGarden/blob/main/docs/remote-machines.md#an-arm64-machine';
  // This PC's own update, named here too: its Restart to update (or Download) is the notice's.
  const pcUpdate = $derived.by((): string | null => {
    const v = updates.available?.version;
    if (!v) return null;
    if (updates.dismissed || updates.phase !== 'available') return `This PC has ${v} too.`;
    return updates.canSelfUpdate
      ? `This PC has ${v} too. Restart to update in the bar at the bottom.`
      : `This PC has ${v} too. Download it from the bar at the bottom.`;
  });
  const SCRIPT = '~/.local/share/threadgarden-headless/current/install.sh';

  const latest = $derived(machineUpdates.latest);
  const stage = $derived(machineUpdates.stage(machine.id));
  const outcome = $derived(machineUpdates.outcome(machine.id));
  const behind = $derived(machineUpdates.behind(machine));
  const canStart = $derived(machineUpdates.canStart(machine));
  // Why a disabled Update can't be pressed, where the owner can do something about it.
  const blocked = $derived.by((): string | null => {
    switch (machines.shown(machine)) {
      // Only a machine that can't answer is helped by turning it on.
      case 'unreachable':
        return 'Turn it on to update';
      case 'locked':
      case 'refused':
        return 'Pair it again to update';
      case 'mismatch':
        return 'Check its address to update';
      default:
        return null;
    }
  });

  const stageText = $derived.by((): string | null => {
    switch (stage) {
      case 'starting':
        return 'Starting…';
      case 'turningOn':
        return 'Turning on…';
      case 'downloading':
        return `Downloading ${machineUpdates.target(machine.id)}…`;
      case 'installing':
        return 'Installing…';
      // The install runs until the service goes down for its restart.
      case 'restarting':
        return machineUpdates.wentDown(machine.id) ? 'Restarting…' : 'Installing…';
      default:
        return null;
    }
  });

  const failureText = $derived.by((): string | null => {
    if (outcome?.state !== 'failed') return null;
    const { version, from, reason, detail } = outcome;
    // A start failure with a detail is the desktop's own finding (the machine hasn't come back):
    // "back on <from>" would not be true of it.
    if (reason === 'start' && detail) return detail;
    switch (reason) {
      case 'download':
        return `Couldn't download ${version} from GitHub`;
      case 'checksum':
        return "The download's checksum didn't match";
      case 'unpack':
        return 'The download was damaged';
      case 'install':
        return `Installing ${version} failed; ${machine.name} is back on ${from}`;
      case 'start':
        return `${version} didn't start; ${machine.name} is back on ${from}`;
    }
  });

  const skipNotes = $derived(
    outcome?.state === 'done'
      ? outcome.skipped.map((step) =>
          step === 'polkit'
            ? `Updated. Idle shutdown can't power ${machine.name} off until you run ${SCRIPT} once over SSH.`
            : `Updated. Threadgarden won't start at boot on ${machine.name} until you run ${SCRIPT} once over SSH.`,
        )
      : [],
  );

  let askOpen = $state(false);
  /**
   * The chats the update would stop, and how many of them hold a /loop: only an
   * older service names those, as its loops end with it.
   */
  let stopping = $state({ busy: 0, loops: 0, processes: 0 });

  /** Chats holding a /loop are named as loops, the rest as chats Claude is working in; processes come last. */
  const askText = $derived.by(() => {
    const { busy, loops, processes } = stopping;
    // `busy` counts the processes too.
    const working = busy - loops - processes;
    const loopText = `${loops} ${loops === 1 ? '/loop' : '/loops'} will stop`;
    const processText = `${processes} ${processes === 1 ? 'process' : 'processes'} will stop too.`;
    let text: string;
    if (working > 0) {
      text = `Claude is working in ${working} ${working === 1 ? 'chat' : 'chats'} on ${machine.name}. Updating restarts Threadgarden there and stops them.`;
      if (loops > 0) text += ` ${loopText} too.`;
    } else if (loops > 0) {
      text = `Updating restarts Threadgarden on ${machine.name}. ${loopText}.`;
    } else {
      text = `Updating restarts Threadgarden on ${machine.name}.`;
    }
    return processes > 0 ? `${text} ${processText}` : text;
  });

  const press = async (): Promise<void> => {
    const answer = await machineUpdates.prepare(machine.id);
    if (!answer) return;
    stopping = answer;
    askOpen = true;
  };
</script>

<div class="grid min-w-0 gap-1 text-xs">
  {#if stageText}
    <p class="break-words" role="status">{stageText}</p>
  {:else}
    {#if outcome?.state === 'done'}
      <p class="break-words" role="status">Threadgarden {outcome.version} ✓</p>
      {#each skipNotes as note (note)}
        <p class="text-muted-foreground break-words">{note}</p>
      {/each}
    {:else if failureText}
      <p class="text-destructive break-words" role="alert">{failureText}</p>
    {/if}
    {#if behind && latest}
      <!-- The group names the machine; the label says so to assistive technology only. -->
      <div class="flex flex-wrap items-center justify-end gap-1.5">
        {#if !canStart && blocked}
          <span class="text-muted-foreground">{blocked}</span>
        {/if}
        <Button
          variant="outline"
          size="sm"
          aria-label="Update to {latest} on {machine.name}"
          disabled={!canStart}
          onclick={() => void press()}>Update to {latest}</Button
        >
      </div>
      {#if pcUpdate}
        <p class="text-muted-foreground break-words">{pcUpdate}</p>
      {/if}
    {:else if machineUpdates.tooOld(machine) && arm64}
      <p class="text-muted-foreground break-words">
        Releases have no arm64 build, so Settings can't update this machine.
      </p>
      <a
        href={ARM64_GUIDE}
        class="underline underline-offset-2"
        onclick={(e) => {
          e.preventDefault();
          openExternal(ARM64_GUIDE).catch(() => {});
        }}>How to build it for arm64</a
      >
    {:else if machineUpdates.tooOld(machine)}
      <a
        href={guide}
        class="underline underline-offset-2"
        onclick={(e) => {
          e.preventDefault();
          openExternal(guide).catch(() => {});
        }}>Update it {windows ? 'on the Windows PC' : 'over SSH'} this once</a
      >
    {/if}
  {/if}
</div>

<ConfirmDialog
  bind:open={askOpen}
  title={`Update ${machine.name} now?`}
  description={askText}
  confirmLabel="Update anyway"
  onConfirm={() => machineUpdates.update(machine.id)}
>
  {#if updates.available}
    <p class="text-sm break-words">
      This PC has an update too; install it as well so they keep talking.
    </p>
  {/if}
</ConfirmDialog>
