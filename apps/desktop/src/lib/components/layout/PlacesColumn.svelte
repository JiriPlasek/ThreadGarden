<script lang="ts">
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import type { Project } from '@threadgarden/protocol';
  import ArchiveIcon from '@lucide/svelte/icons/archive';
  import MessageCircleIcon from '@lucide/svelte/icons/message-circle';
  import { CHATGPT_TAB } from '#lib/state/tabs.svelte.js';
  import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import EyeIcon from '@lucide/svelte/icons/eye';
  import EyeOffIcon from '@lucide/svelte/icons/eye-off';
  import FolderXIcon from '@lucide/svelte/icons/folder-x';
  import InboxIcon from '@lucide/svelte/icons/inbox';
  import PauseIcon from '@lucide/svelte/icons/pause';
  import PanelLeftCloseIcon from '@lucide/svelte/icons/panel-left-close';
  import PinIcon from '@lucide/svelte/icons/pin';
  import PinOffIcon from '@lucide/svelte/icons/pin-off';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import logo from '#lib/assets/logo.png';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import PhoneUsageRow from '#lib/components/phone/PhoneUsageRow.svelte';
  import * as ContextMenu from '#lib/components/ui/context-menu/index.js';
  import * as Tooltip from '#lib/components/ui/tooltip/index.js';
  import { isPhone } from '#lib/native.js';
  import { samePlace, type Place } from '#lib/state/places.svelte.js';
  import { useApp } from '#lib/state/context.js';
  import type { MachineEntry } from '#lib/state/machines.svelte.js';
  import { THIS_PC } from '#lib/state/refs.js';
  import type { MachineScope } from '#lib/state/scope.js';
  import { cn } from '#lib/utils.js';
  import IconButton from './IconButton.svelte';
  import MachineHeading from './MachineHeading.svelte';
  import ProjectIcon from './ProjectIcon.svelte';
  import StatusIcon from './StatusIcon.svelte';

  /**
   * Left column (spec §6.1): smart folders with counts (Needs you, Running,
   * and the buckets Active, On hold and Archived, v1.2 §3), then projects in
   * the service's order (pinned, then recent activity). Projects whose folder
   * is gone sit in a collapsed "Missing folders" group below them (v1.1 §4).
   * Each project shows its icon or a letter tile (v1.3 §5), a pinned one a pin.
   * Analytics (v1.3 §4), below Running, opens its view in the main pane.
   *
   * Machines (layout A): Needs you, Running, Analytics and the buckets stay on
   * top and cover every machine. Below them, one group per machine, in the
   * user's order: a `MachineHeading` with its name and state, which collapses
   * the group (remembered), then that machine's projects with their own
   * "Missing folders" and "Hidden projects"; pinning and hiding act on the
   * project's machine. With This PC alone there is no group: the projects sit
   * under a plain "This PC" heading, as they always sat under "Projects".
   *
   * The phone (`isPhone`) has no local machine: no This PC group, every paired
   * machine under its own heading, and no Analytics (This PC's history): a
   * Usage row (`PhoneUsageRow`) takes its place. With no machine paired yet,
   * Add machine is all there is.
   */
  let {
    onCollapse,
    onSelect,
  }: {
    onCollapse?: () => void;
    /** A place was chosen (the phone then shows its chats). */
    onSelect?: (place: Place) => void;
  } = $props();

  const { places, interaction, tabs, scopes, machines, power, machineUpdates } = useApp();
  const local = scopes.local();

  type Group = { machine: MachineEntry | undefined; scope: MachineScope };

  /** The machines in the user's order; This PC also before its service said who it is. */
  const groups = $derived.by((): Group[] => {
    const listed = machines.list.flatMap((machine): Group[] => {
      if (machine.local) return isPhone ? [] : [{ machine, scope: local }];
      const scope = scopes.get(machine.id);
      return scope && scope !== local ? [{ machine, scope }] : [];
    });
    return isPhone || machines.local ? listed : [{ machine: undefined, scope: local }, ...listed];
  });
  /** Grouped by machine: the same test as the machine chips (always on the phone, which has no This PC). */
  const multi = $derived(isPhone || machines.several);
  /** The phone with no machine paired: there are no places to show. */
  const noMachines = $derived(isPhone && groups.length === 0);

  /** Add machine lives in Settings → Machines. */
  const addMachine = (): void => {
    interaction.settingsSection = 'machines';
    interaction.settingsOpen = true;
    interaction.addMachineOpen = true;
  };

  /**
   * A machine's "Missing folders" group is expanded: This PC's as always
   * (`places.missingOpen`), another machine's in This PC's `uiState` by machine.
   */
  const missingOpen = (scope: MachineScope): boolean =>
    scope === local ? scope.places.missingOpen : machines.missingOpen.includes(scope.machineId);
  const setMissingOpen = (scope: MachineScope, open: boolean): void => {
    if (scope === local) scope.places.setMissingOpen(open);
    else machines.setMissingOpen(scope.machineId, open);
  };

  /** Machines whose "Hidden projects" are shown (by machine id). */
  let showHidden = $state<Record<string, boolean>>({});
  /** The machine whose missing folders "Hide all missing" asks about (v1.2 §4); raw: compared by identity. */
  let hidingIn = $state.raw<MachineScope>(local);
  let hidingMissing = $state(false);
  /** Where focus goes after "Hide all missing": its own button is gone by then (by machine id). */
  let hiddenToggles = $state<Record<string, HTMLButtonElement | null>>({});

  const MISSING_WHY = 'Claude Code still has these chats, but their folders were deleted.';

  /** `exists` is optional for a service without it: such folders count as present. */
  const isMissing = (p: Project): boolean => p.exists === false;

  const visibleIn = (scope: MachineScope): Project[] =>
    scope.places.projects.filter((p) => !p.hidden && !isMissing(p));
  const missingIn = (scope: MachineScope): Project[] =>
    scope.places.projects.filter((p) => !p.hidden && isMissing(p));
  const hiddenIn = (scope: MachineScope): Project[] =>
    scope.places.projects
      .filter((p) => p.hidden)
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  /** The missing folders "Hide all missing" asks about. */
  const missing = $derived(missingIn(hidingIn));

  /** A project place; another machine's names its machine (This PC's stays as it always was). */
  const projectPlace = (scope: MachineScope, projectId: string): Place =>
    scope === local
      ? { kind: 'project', projectId }
      : { kind: 'project', projectId, machineId: scope.machineId };

  /**
   * After hiding projects of another machine: its own places store moved its
   * own selection; the column's selection (This PC's) moves to Active here.
   */
  const leaveHidden = (scope: MachineScope, projectIds: readonly string[]): void => {
    if (scope === local) return;
    const sel = places.selected;
    if (
      sel.kind === 'project' &&
      sel.machineId === scope.machineId &&
      projectIds.includes(sel.projectId)
    ) {
      places.select({ kind: 'active' });
    }
  };
  const toggleHidden = (scope: MachineScope, project: Project): void => {
    const hide = !project.hidden;
    quiet(
      scope.places.hideProject(project.projectId, hide).then(() => {
        if (hide) leaveHidden(scope, [project.projectId]);
      }),
    );
  };
  const hideMissing = async (scope: MachineScope, projectIds: string[]): Promise<void> => {
    try {
      await scope.places.hideProjects(projectIds);
    } finally {
      // Those it hid before a failure stay hidden (it re-fetched its projects).
      const hidden = new Set(scope.places.projects.filter((p) => p.hidden).map((p) => p.projectId));
      leaveHidden(
        scope,
        projectIds.filter((id) => hidden.has(id)),
      );
    }
  };

  /** The bucket places (v1.2 §3); Active replaces "All chats" (`all` from an older service). */
  const BUCKETS = [
    {
      kind: 'active',
      label: 'Active',
      title: 'Active chats',
      icon: InboxIcon,
      count: () => places.counts.active ?? places.counts.all,
    },
    {
      kind: 'onHold',
      label: 'On hold',
      title: 'Chats on hold',
      icon: PauseIcon,
      count: () => places.counts.onHold ?? 0,
    },
    {
      kind: 'archived',
      label: 'Archived',
      title: 'Archived chats',
      icon: ArchiveIcon,
      count: () => places.counts.archived ?? 0,
    },
  ] as const;

  const isSelected = (place: Place): boolean =>
    samePlace(places.selected, place, scopes.local().machineId);
  const select = (place: Place): void => {
    places.select(place);
    onSelect?.(place);
  };
  const quiet = (p: Promise<unknown>): void => void p.catch(() => {});

  const itemClass = (selected: boolean): string =>
    cn(
      'flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-[0.8125rem] outline-none',
      'hover:bg-sidebar-accent/70 focus-visible:ring-ring/50 focus-visible:ring-2',
      selected && 'bg-sidebar-accent text-sidebar-accent-foreground font-medium',
    );
</script>

{#snippet badge(count: number, tone: 'amber' | 'green' | 'muted', label: string)}
  {#if count > 0}
    <span
      class={cn(
        'ml-auto shrink-0 rounded-full px-1.5 text-[0.6875rem] leading-4 font-medium tabular-nums',
        tone === 'amber' && 'bg-needs-you-500/20 text-needs-you-800 dark:text-needs-you-300',
        tone === 'green' && 'bg-working-500/15 text-working-700 dark:text-working-300',
        tone === 'muted' && 'text-muted-foreground font-normal',
      )}
      title={label}>{count}</span
    >
  {/if}
{/snippet}

{#snippet projectItem(scope: MachineScope, project: Project)}
  {@const place = projectPlace(scope, project.projectId)}
  <li>
    <ContextMenu.Root>
      <ContextMenu.Trigger>
        {#snippet child({ props })}
          <button
            {...props}
            type="button"
            class={itemClass(isSelected(place))}
            aria-current={isSelected(place) ? 'true' : undefined}
            title={isMissing(project) ? `${project.path} (folder not found)` : project.path}
            onclick={() => select(place)}
          >
            {#if isMissing(project)}
              <FolderXIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            {:else}
              <ProjectIcon
                projectId={project.projectId}
                name={project.displayName}
                icons={scope.places.icons}
              />
            {/if}
            <span class="min-w-0 truncate">{project.displayName}</span>
            {#if project.pinned}
              <PinIcon class="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
            {/if}
            {#if project.counts.needsYou > 0}
              <!-- The service counts unread chats ("Your turn") here too. -->
              {@render badge(project.counts.needsYou, 'amber', 'Needs you or your turn')}
            {:else}
              {@render badge(project.counts.running, 'green', 'Working')}
            {/if}
          </button>
        {/snippet}
      </ContextMenu.Trigger>
      <ContextMenu.Content class="min-w-40">
        <ContextMenu.Item
          class="py-1 text-xs"
          onSelect={() => quiet(scope.places.pinProject(project.projectId, !project.pinned))}
        >
          {#if project.pinned}<PinOffIcon /> Unpin project{:else}<PinIcon /> Pin project{/if}
        </ContextMenu.Item>
        <ContextMenu.Item class="py-1 text-xs" onSelect={() => toggleHidden(scope, project)}>
          {#if project.hidden}<EyeIcon /> Show project{:else}<EyeOffIcon /> Hide project{/if}
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Root>
  </li>
{/snippet}

<nav class="flex h-full min-w-0 flex-col" aria-label="Places">
  <header class="flex h-9 shrink-0 items-center gap-1 pr-1.5 pl-3">
    <img src={logo} alt="" class="size-4 shrink-0" />
    <span class="flex-1 text-sm font-semibold tracking-tight">Threadgarden</span>
    <IconButton
      label={machineUpdates.anyBehind ? 'Settings (a machine update is available)' : 'Settings'}
      class="relative"
      onclick={() => (interaction.settingsOpen = true)}
    >
      <SettingsIcon />
      {#if machineUpdates.anyBehind}<span
          aria-hidden="true"
          class="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-amber-500"
        ></span>{/if}
    </IconButton>
    {#if onCollapse}
      <IconButton label="Hide places" onclick={onCollapse}><PanelLeftCloseIcon /></IconButton>
    {/if}
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto px-2 pb-3 [scrollbar-width:thin]">
    {#if noMachines && machines.listed}
      <button type="button" class={itemClass(false)} onclick={addMachine}>
        <PlusIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        <span class="truncate">Add machine…</span>
      </button>
    {/if}
    <ul class="space-y-px" hidden={noMachines}>
      <li>
        <button
          type="button"
          class={itemClass(isSelected({ kind: 'needsYou' }))}
          aria-current={isSelected({ kind: 'needsYou' }) ? 'true' : undefined}
          onclick={() => select({ kind: 'needsYou' })}
        >
          <StatusIcon status="needsYou" decorative class="mx-px" />
          <span class="truncate">Needs you</span>
          {@render badge(power.needsYouCount(places.counts.needsYou), 'amber', 'Waiting for you')}
        </button>
      </li>
      <li>
        <button
          type="button"
          class={itemClass(isSelected({ kind: 'running' }))}
          aria-current={isSelected({ kind: 'running' }) ? 'true' : undefined}
          onclick={() => select({ kind: 'running' })}
        >
          <StatusIcon status="working" decorative class="mx-px" />
          <span class="truncate">Running</span>
          {@render badge(places.counts.running, 'green', 'Working agents')}
        </button>
      </li>
      <!-- This PC's history: the phone has none, it has Usage there. -->
      {#if !isPhone}
        <li>
          <!-- v1.3: opens the Analytics view in the main pane (not a list place). -->
          <button
            type="button"
            class={itemClass(tabs.analyticsShown)}
            aria-current={tabs.analyticsShown ? 'page' : undefined}
            onclick={tabs.showAnalytics}
          >
            <ChartColumnIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <span class="truncate">Analytics</span>
          </button>
        </li>
        <li>
          <button
            type="button"
            class={itemClass(tabs.layout.active === CHATGPT_TAB)}
            aria-current={tabs.layout.active === CHATGPT_TAB ? 'page' : undefined}
            onclick={() => tabs.openTab(CHATGPT_TAB)}
          >
            <MessageCircleIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <span class="truncate">ChatGPT</span>
          </button>
        </li>
      {:else}
        <li>
          <!-- In Analytics' place: the plan usage of the paired machines' accounts. -->
          <PhoneUsageRow class={itemClass(false)} />
        </li>
      {/if}
      {#each BUCKETS as b (b.kind)}
        {@const place = { kind: b.kind }}
        <li>
          <button
            type="button"
            class={itemClass(isSelected(place))}
            aria-current={isSelected(place) ? 'true' : undefined}
            onclick={() => select(place)}
          >
            <b.icon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
            <span class="truncate">{b.label}</span>
            {@render badge(b.count(), 'muted', b.title)}
          </button>
        </li>
      {/each}
    </ul>

    {#each groups as group (group.scope.machineId)}
      {@const id = group.scope.machineId}
      {@const collapsed = machines.collapsed.includes(id)}
      {#if multi && group.machine}
        <div role="group" aria-label={group.machine.local ? THIS_PC : group.machine.name}>
          <MachineHeading
            machine={group.machine}
            {collapsed}
            onToggle={() => machines.setCollapsed(id, !collapsed)}
          />
          {#if !collapsed}
            {#if machines.shown(group.machine) === 'off' && !group.scope.copy?.has}
              <!-- Never seen by this device: there is no copy of its chats to show. -->
              <p class="text-muted-foreground px-2 text-xs">Its chats appear once it's on.</p>
            {:else}
              {@render projects(group.scope)}
            {/if}
          {/if}
        </div>
      {:else}
        <h3
          class="text-muted-foreground flex items-center gap-1 px-2 pt-4 pb-1 text-[0.6875rem] font-medium tracking-wide uppercase"
          id="places-projects"
        >
          <MachineIcon decorative machineId={id} />
          {THIS_PC}
        </h3>
        {@render projects(group.scope)}
      {/if}
    {/each}
  </div>
</nav>

<!-- A machine's projects, its missing folders and its hidden projects. -->
{#snippet projects(scope: MachineScope)}
  {@const id = scope.machineId}
  {@const visible = visibleIn(scope)}
  {@const missingHere = missingIn(scope)}
  {@const hidden = hiddenIn(scope)}
  {@const hiddenShown = showHidden[id] ?? false}
  {@const whyId = scope === local ? 'places-missing-why' : `places-missing-why-${id}`}
  {#if visible.length === 0}
    <p class="text-muted-foreground px-2 text-xs">No projects yet.</p>
  {/if}
  <ul
    class="space-y-px"
    aria-labelledby={multi ? undefined : 'places-projects'}
    aria-label={multi ? 'Projects' : undefined}
  >
    {#each visible as project (project.projectId)}
      {@render projectItem(scope, project)}
    {/each}
  </ul>

  {#if missingHere.length > 0}
    <div class="mt-3 flex items-center gap-1 pr-1">
      <Tooltip.Provider delayDuration={400}>
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <button
                {...props}
                type="button"
                class="text-muted-foreground hover:text-foreground flex h-6 min-w-0 flex-1 items-center gap-1 px-2 text-left text-[0.6875rem]"
                aria-expanded={missingOpen(scope)}
                aria-describedby={whyId}
                onclick={() => setMissingOpen(scope, !missingOpen(scope))}
              >
                <ChevronRightIcon
                  class={cn(
                    'size-3.5 shrink-0 transition-transform',
                    missingOpen(scope) && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
                <span class="truncate">Missing folders ({missingHere.length})</span>
              </button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content side="right" class="max-w-60 px-2 py-1">{MISSING_WHY}</Tooltip.Content>
        </Tooltip.Root>
      </Tooltip.Provider>
      <span id={whyId} hidden>{MISSING_WHY}</span>
      <IconButton
        label="Hide all missing"
        side="right"
        onclick={() => {
          hidingIn = scope;
          hidingMissing = true;
        }}
      >
        <EyeOffIcon />
      </IconButton>
    </div>
    {#if missingOpen(scope)}
      <ul class="space-y-px opacity-80" aria-label="Missing folders">
        {#each missingHere as project (project.projectId)}
          {@render projectItem(scope, project)}
        {/each}
      </ul>
    {/if}
  {/if}

  {#if hidden.length > 0}
    <button
      bind:this={hiddenToggles[id]}
      type="button"
      class="text-muted-foreground hover:text-foreground mt-3 flex h-6 items-center gap-1 px-2 text-[0.6875rem]"
      aria-expanded={hiddenShown}
      onclick={() => (showHidden[id] = !hiddenShown)}
    >
      <ChevronRightIcon
        class={cn('size-3.5 transition-transform', hiddenShown && 'rotate-90')}
        aria-hidden="true"
      />
      Hidden projects ({hidden.length})
    </button>
    {#if hiddenShown}
      <ul class="space-y-px opacity-80">
        {#each hidden as project (project.projectId)}
          {@render projectItem(scope, project)}
        {/each}
      </ul>
    {/if}
  {/if}
{/snippet}

<ConfirmDialog
  bind:open={hidingMissing}
  title="Hide all missing folders?"
  description="{missing.length === 1
    ? '1 project'
    : `${missing.length} projects`} whose folder was deleted will move to Hidden projects. Their chats stay in Claude Code, and you can show the projects again from there."
  confirmLabel={missing.length === 1 ? 'Hide 1 project' : `Hide ${missing.length} projects`}
  onConfirm={() =>
    hideMissing(
      hidingIn,
      missing.map((p) => p.projectId),
    )}
  focusAfterConfirm={() => hiddenToggles[hidingIn.machineId] ?? null}
/>
