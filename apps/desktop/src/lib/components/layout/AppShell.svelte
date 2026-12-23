<script lang="ts" module>
  /** Column geometry in px; widths are user-resizable within [min, max] and remembered. */
  export const COLUMNS = {
    places: { initial: 220, min: 160, max: 360 },
    list: { initial: 340, min: 240, max: 560 },
  } as const;
  type Column = keyof typeof COLUMNS;
</script>

<script lang="ts">
  import YapHost from '#lib/components/composer/YapHost.svelte';
  import PanelLeftOpenIcon from '@lucide/svelte/icons/panel-left-open';
  import BottomBar from '#lib/components/bar/BottomBar.svelte';
  import BucketDialogs from '#lib/components/BucketDialogs.svelte';
  import SettingsIcon from '@lucide/svelte/icons/settings';
  import KeyboardShortcutsDialog from '#lib/components/KeyboardShortcutsDialog.svelte';
  import MachinesWindow from '#lib/components/machines/MachinesWindow.svelte';
  import MoveChatDialog from '#lib/components/MoveChatDialog.svelte';
  import NewChatDialog from '#lib/components/NewChatDialog.svelte';
  import QuickSwitcher from '#lib/components/QuickSwitcher.svelte';
  import ReconnectingBar from '#lib/components/ReconnectingBar.svelte';
  import ServiceBanner from '#lib/components/ServiceBanner.svelte';
  import SettingsDialog from '#lib/components/SettingsDialog.svelte';
  import SetupScreen from '#lib/components/SetupScreen.svelte';
  import UsageDialog from '#lib/components/UsageDialog.svelte';
  import QuickOpen from '#lib/components/files/QuickOpen.svelte';
  import WorkspaceAsk from '#lib/components/files/WorkspaceAsk.svelte';
  import { scaleKeyAction } from '#lib/interface-scale.js';
  import { chatgpt, isPhone } from '#lib/native.js';
  import { CHATGPT_TAB } from '#lib/state/tabs.svelte.js';
  import PhoneShell from '#lib/components/phone/PhoneShell.svelte';
  import { useApp } from '#lib/state/context.js';
  import ChatList from './ChatList.svelte';
  import ChatPane from './ChatPane.svelte';
  import IconButton from './IconButton.svelte';
  import PlacesColumn from './PlacesColumn.svelte';
  import Resizable from './Resizable.svelte';

  /**
   * Main window (spec §6.1): places | chat list | open chat with tabs, and the
   * bar along the bottom. The first two columns resize and collapse.
   * Without a usable Claude Code the setup screen comes first (spec §6.4); the
   * user can still browse history without it. Ctrl/Cmd+K opens the quick
   * switcher from anywhere, Ctrl/Cmd+P quick open (a file of the chat in
   * front), Ctrl/Cmd+/ the keyboard shortcuts, and Ctrl/Cmd
   * with = + - 0 changes the interface size; an older service shows the
   * restart banner. The phone never runs Claude Code, so it never asks for it,
   * and shows one column at a time (`PhoneShell`) with the same dialogs.
   */
  const { tabs, settings, connection, places, interaction, power, machineUpdates } = useApp();
  /** Chats waiting for you, plus one per machine whose shutdown is paused by unpushed work. */
  const needsYouCount = $derived(power.needsYouCount(places.counts.needsYou));

  let checking = $state(false);
  const checkAgain = (): void => {
    checking = true;
    interaction
      .loadStatus()
      .catch(() => {})
      .finally(() => (checking = false));
  };

  /**
   * A file dropped anywhere but the composer must never navigate the webview
   * to that file (the chat would be lost). Composers handle their own drops.
   */
  const isFileDrag = (e: DragEvent): boolean =>
    [...(e.dataTransfer?.types ?? [])].includes('Files');
  const cancelFileDrag = (e: DragEvent): void => {
    if (isFileDrag(e)) e.preventDefault();
  };

  /** Interface size keys; the webview's own zoom must not react as well. */
  const onWindowKey = (e: KeyboardEvent): void => {
    const action = scaleKeyAction(e);
    if (!action) return;
    e.preventDefault();
    if (action === 'reset') settings.setScale(1);
    else settings.stepScale(action === 'up' ? 1 : -1);
  };

  const width = (c: Column): number => {
    const { initial, min, max } = COLUMNS[c];
    const w = settings.columnWidths[c] ?? initial;
    return Math.min(max, Math.max(min, w));
  };
  // Temporary layout changes must not overwrite desktop preferences.
  let windowWidth = $state(0);
  const utility = $derived(
    tabs.analyticsShown || (tabs.layout.active === CHATGPT_TAB && chatgpt.canEmbed()),
  );
  const narrow = $derived(
    (tabs.active !== null || utility) && windowWidth > 0 && windowWidth < 1160 * settings.scale,
  );
  const compactUtility = $derived(narrow && utility);
  let showPlaces = $derived(!narrow);
  let showList = $derived(!compactUtility);
  const collapsed = (c: Column): boolean =>
    settings.collapsed[c] === true || !(c === 'places' ? showPlaces : showList);
  const toggleColumn = (c: Column, hide: boolean): void => {
    if (c === 'places' && narrow) showPlaces = !hide;
    else if (c === 'list' && compactUtility) showList = !hide;
    else return settings.setCollapsed(c, hide);
    if (!hide && settings.collapsed[c]) settings.setCollapsed(c, false);
  };
</script>

<svelte:window
  bind:innerWidth={windowWidth}
  ondragover={cancelFileDrag}
  ondrop={cancelFileDrag}
  onkeydown={onWindowKey}
/>

{#if isPhone}
  <PhoneShell />
{:else}
  <!-- `relative`: absolute content (`sr-only` text in a scrolled list, say) is clipped here
       instead of stretching the page. `overflow-clip`: nor can it scroll the shell. -->
  <div class="bg-background text-foreground relative flex h-screen flex-col overflow-clip">
    {#if connection.status === 'reconnecting'}
      <ReconnectingBar />
    {:else}
      <ServiceBanner />
    {/if}

    <YapHost />
    {#if interaction.claudeMissing && !interaction.setupDismissed}
      <main class="flex min-h-0 flex-1 items-center justify-center overflow-y-auto">
        <SetupScreen
          kind="missing"
          problem={interaction.status?.claude.problem}
          {checking}
          onRetry={checkAgain}
          onDismiss={() => (interaction.setupDismissed = true)}
        />
      </main>
    {:else}
      <div class="flex min-h-0 flex-1">
        {#if collapsed('places')}
          <div class="bg-sidebar flex w-9 shrink-0 flex-col items-center gap-1 border-r py-1.5">
            <IconButton
              label="Show places"
              side="right"
              onclick={() => toggleColumn('places', false)}
            >
              <PanelLeftOpenIcon />
            </IconButton>
            <IconButton
              label={machineUpdates.anyBehind
                ? 'Settings (a machine update is available)'
                : 'Settings'}
              side="right"
              class="relative"
              onclick={() => (interaction.settingsOpen = true)}
            >
              <SettingsIcon />
              {#if machineUpdates.anyBehind}<span
                  aria-hidden="true"
                  class="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-amber-500"
                ></span>{/if}
            </IconButton>
            {#if needsYouCount > 0}
              <button
                type="button"
                class="bg-needs-you-500/20 text-needs-you-800 dark:text-needs-you-300 rounded-full px-1.5 text-[0.6875rem] leading-4 font-medium tabular-nums"
                title="Needs you"
                aria-label="Needs you: {needsYouCount}"
                onclick={() => places.select({ kind: 'needsYou' })}>{needsYouCount}</button
              >
            {/if}
          </div>
        {:else}
          <aside
            class="bg-sidebar text-sidebar-foreground shrink-0"
            style:width="{width('places')}px"
          >
            <PlacesColumn onCollapse={() => toggleColumn('places', true)} />
          </aside>
          <Resizable
            label="Resize places"
            width={width('places')}
            {...COLUMNS.places}
            onChange={(w) => settings.setColumnWidth('places', w)}
          />
        {/if}

        {#if collapsed('list')}
          <div class="bg-list flex w-9 shrink-0 flex-col items-center border-r py-1.5">
            <IconButton
              label="Show chat list"
              side="right"
              onclick={() => toggleColumn('list', false)}
            >
              <PanelLeftOpenIcon />
            </IconButton>
          </div>
        {:else}
          <div class="shrink-0" style:width="{width('list')}px">
            <ChatList onCollapse={() => toggleColumn('list', true)} />
          </div>
          <Resizable
            label="Resize chat list"
            width={width('list')}
            {...COLUMNS.list}
            onChange={(w) => settings.setColumnWidth('list', w)}
          />
        {/if}

        <main class="flex min-w-0 flex-1 flex-col">
          <ChatPane />
        </main>
      </div>

      <BottomBar />
    {/if}
  </div>
{/if}

<NewChatDialog />
<MoveChatDialog />
<QuickSwitcher />
{#if !isPhone}
  <QuickOpen />
  <MachinesWindow />
{/if}
<SettingsDialog />
<KeyboardShortcutsDialog />
<BucketDialogs />
<UsageDialog />
<WorkspaceAsk />
