<script lang="ts">
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import CircleStopIcon from '@lucide/svelte/icons/circle-stop';
  import SquareTerminalIcon from '@lucide/svelte/icons/square-terminal';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { useApp } from '#lib/state/context.js';
  import { stopAllDescription } from '#lib/state/lifecycle.svelte.js';
  import { machineAway, machineNameOf, onMachineNames } from '#lib/state/machines.svelte.js';
  import { chatKey } from '#lib/state/refs.js';
  import type { MachineScope } from '#lib/state/scope.js';
  import { cn } from '#lib/utils.js';
  import { dragScroll } from '#lib/actions/drag-scroll.js';
  import { baseName, externalLabel, previewLine, rawStatus } from './chat-info';
  import RunningBadge from './RunningBadge.svelte';
  import StatusIcon, { statusLabel } from './StatusIcon.svelte';
  import UsageMeter from './UsageMeter.svelte';
  import UpdateNotice from '#lib/components/UpdateNotice.svelte';
  import ProcessesIndicator from '#lib/components/processes/ProcessesIndicator.svelte';

  /**
   * Bottom strip (spec §6.1, Ruling R21): every live Threadgarden chat and every active
   * external session from every project, needs-you → working → idle. Clicking one
   * opens (or focuses) its tab; a chat with running background tasks shows its
   * "N running" pill (Ruling R29). "Stop all work" (enabled while any Threadgarden chat is
   * live; it closes idle ones too) sits behind a confirmation. v1.3 B: the
   * usage meter sits before it (hidden while nothing is known). With paired
   * machines, every connected machine's agents are listed (each opens on its
   * machine), and "Stop all work" stops the work of every connected machine.
   * The list scrolls sideways by dragging its empty space or the mouse wheel
   * (`dragScroll`). A drag on a chip moves it; from then on the user's order
   * wins and new chips join at the end (`AgentsState.moveBefore`).
   * Each chip clips its own content: its title gives way, the machine and
   * project names keep capped widths, the badges and icons always fit.
   * "▶ N processes" (`ProcessesIndicator`) sits before the usage meter.
   */
  const { agents, tabs, scopes, machines } = useApp();
  const local = scopes.local();

  let confirming = $state(false);

  const scopeOf = (machineId: string): MachineScope => scopes.get(machineId) ?? local;
  /** Project names by machine. */
  const namesOn = $derived(
    new Map(
      scopes
        .all()
        .map((s) => [
          s.machineId,
          new Map(s.places.projects.map((p) => [p.projectId, p.displayName])),
        ]),
    ),
  );
  const canStop = $derived(agents.items.some((a) => a.live));
  /** Agents carry their machine's name while more than one machine is paired. */
  const multi = $derived(machines.several);
</script>

<footer class="bar flex h-8 shrink-0 items-center gap-2 border-t pr-1 pl-2 text-xs">
  {#if agents.items.length === 0}
    <span class="text-muted-foreground flex-1 truncate">No agents running</span>
  {:else}
    <ul
      class="scroll-fade flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
      aria-label="Running agents"
      use:dragScroll={{ onMove: agents.moveBefore, onDrop: agents.saveOrder }}
    >
      {#each agents.items as agent (chatKey(agent))}
        {@const project = namesOn.get(agent.machineId)?.get(agent.projectId) ?? baseName(agent.cwd)}
        {@const detail = previewLine(agent)}
        {@const running = machineAway(machines, agent.machineId)
          ? 0
          : (scopeOf(agent.machineId).chats.get(agent.sessionId)?.running ??
            agent.runningTasks ??
            0)}
        <li class="shrink-0" data-reorder-key={chatKey(agent)}>
          <button
            type="button"
            class={cn(
              'hover:bg-accent focus-visible:ring-ring/50 flex h-6 max-w-72 items-center gap-1.5 overflow-hidden rounded px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset',
              chatKey(agent) === tabs.active && 'bg-accent text-accent-foreground',
            )}
            title={[
              agent.title,
              ...(multi ? [machineNameOf(machines, agent.machineId)] : []),
              project,
              statusLabel(agent.status, rawStatus(agent), agent.unread),
              ...(detail ? [detail] : []),
            ].join(' · ')}
            onclick={() => tabs.openTab({ machineId: agent.machineId, sessionId: agent.sessionId })}
          >
            <StatusIcon status={agent.status} raw={rawStatus(agent)} unread={agent.unread} />
            <!-- The title gives way first; the names keep their capped widths. -->
            <span class="min-w-0 truncate">{agent.title}</span>
            {#if multi}
              <MachineIcon
                machineId={agent.machineId}
                badgeClass="bg-muted max-w-20 shrink-0 truncate rounded px-1 text-[0.6875rem]"
              />
            {/if}
            <span class="text-muted-foreground max-w-24 shrink-0 truncate">{project}</span>
            {#if running > 0}
              <RunningBadge count={running} compact />
            {/if}
            {#if agent.external}
              <span
                role="img"
                aria-label={externalLabel(agent)}
                class="text-muted-foreground shrink-0"
              >
                <SquareTerminalIcon class="size-3.5" aria-hidden="true" />
              </span>
            {/if}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  <UpdateNotice />
  <ProcessesIndicator />
  <UsageMeter />
  <Button
    variant="ghost"
    size="xs"
    class="text-muted-foreground hover:text-destructive shrink-0"
    aria-label="Stop all work"
    disabled={!canStop}
    onclick={() => (confirming = true)}
  >
    <CircleStopIcon aria-hidden="true" />
    {#if canStop}Stop all work{/if}
  </Button>
</footer>

<ConfirmDialog
  bind:open={confirming}
  title="Stop all work?"
  description={stopAllDescription(onMachineNames(machines))}
  confirmLabel="Stop all work"
  destructive
  onConfirm={async () => {
    await agents.stopAll();
  }}
/>
