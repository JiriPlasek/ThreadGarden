<script lang="ts">
  import GripVerticalIcon from '@lucide/svelte/icons/grip-vertical';
  import SquareTerminalIcon from '@lucide/svelte/icons/square-terminal';
  import { dragScroll } from '#lib/actions/drag-scroll.js';
  import {
    baseName,
    externalLabel,
    previewLine,
    rawStatus,
  } from '#lib/components/layout/chat-info.js';
  import RunningBadge from '#lib/components/layout/RunningBadge.svelte';
  import StatusIcon, { statusLabel } from '#lib/components/layout/StatusIcon.svelte';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import { useApp } from '#lib/state/context.js';
  import { machineAway, machineNameOf } from '#lib/state/machines.svelte.js';
  import { chatKey } from '#lib/state/refs.js';
  import type { MachineScope } from '#lib/state/scope.js';
  import { cn } from '#lib/utils.js';

  /**
   * Running agents (spec §6.1, Ruling R21): every live Threadgarden chat and
   * every active external session from every project, needs-you → working →
   * idle. Clicking one opens (or focuses) its tab; a chat with running
   * background tasks shows its "N running" pill (Ruling R29). With paired
   * machines, every connected machine's agents are listed (each opens on its
   * machine).
   *
   * It takes the room the bottom bar's other items leave, and scrolls sideways
   * by dragging its empty space or the mouse wheel (`dragScroll`). A drag on a
   * chip moves it; from then on the user's order wins and new chips join at
   * the end (`AgentsState.moveBefore`). So the item itself is moved by a grip
   * (`data-bar-grip`, the bar does it), and its list keeps its own drags
   * (`data-own-drag`). Each chip clips its own content: its title gives way, the
   * machine and project names keep capped widths, the badges and icons always
   * fit.
   */
  const { agents, tabs, scopes, machines } = useApp();
  const local = scopes.local();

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
  /** Agents carry their machine's name while more than one machine is paired. */
  const multi = $derived(machines.several);
</script>

<!-- Its room is always kept: nothing moves when it shows. -->
<button
  type="button"
  class="text-muted-foreground focus-visible:ring-ring/50 -mr-0.5 flex h-6 w-3 shrink-0 cursor-grab items-center justify-center rounded opacity-0 outline-none group-hover/bar-item:opacity-100 focus-visible:opacity-100 focus-visible:ring-2"
  aria-label="Move Running agents"
  title="Drag to move Running agents, or press ← or →"
  data-bar-grip
>
  <GripVerticalIcon class="size-3" aria-hidden="true" />
</button>
{#if agents.items.length === 0}
  <span class="text-muted-foreground truncate pr-1.5">No agents running</span>
{:else}
  <ul
    class="scroll-fade flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
    aria-label="Running agents"
    data-own-drag
    use:dragScroll={{ onMove: agents.moveBefore, onDrop: agents.saveOrder }}
  >
    {#each agents.items as agent (chatKey(agent))}
      {@const project = namesOn.get(agent.machineId)?.get(agent.projectId) ?? baseName(agent.cwd)}
      {@const detail = previewLine(agent)}
      {@const running = machineAway(machines, agent.machineId)
        ? 0
        : (scopeOf(agent.machineId).chats.get(agent.sessionId)?.running ?? agent.runningTasks ?? 0)}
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
