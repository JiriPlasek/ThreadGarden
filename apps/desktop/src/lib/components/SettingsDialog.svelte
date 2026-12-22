<script lang="ts">
  import { sanitizeFontFamily, type Settings, type SettingsPatch } from '@threadgarden/protocol';
  import { tick } from 'svelte';
  import ChevronLeftIcon from '@lucide/svelte/icons/chevron-left';
  import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
  import KeyboardIcon from '@lucide/svelte/icons/keyboard';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { isPhone, setAutostart } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { shortcut } from '#lib/shortcuts.js';
  import { isOlderServiceRefusal } from '#lib/appearance.js';
  import {
    categoriesFor,
    dirtyCategories,
    formFromSettings,
    invalidCategory,
    parseIdleMinutes,
    type Form,
    type SettingsCategory,
  } from '#lib/settings/categories.js';
  import { cn } from '#lib/utils.js';
  import ShortcutHint from './ShortcutHint.svelte';
  import MachinesSettings from './MachinesSettings.svelte';
  import PhoneSettings from './phone/PhoneSettings.svelte';
  import UpdatesSettings from './UpdatesSettings.svelte';
  import AboutSettings from './settings/AboutSettings.svelte';
  import AgentsSettings from './settings/AgentsSettings.svelte';
  import AppearanceSettings from './settings/AppearanceSettings.svelte';
  import BottomBarSettings from './settings/BottomBarSettings.svelte';
  import EditorSettings from './settings/EditorSettings.svelte';
  import GeneralSettings from './settings/GeneralSettings.svelte';
  import NotificationSettings from './settings/NotificationSettings.svelte';
  import VoiceSettings from './settings/VoiceSettings.svelte';
  import { saveVoice, voice } from '#lib/voice.svelte.js';
  import SettingsNav, { CATEGORY_ICONS, panelId, tabLabelId } from './settings/SettingsNav.svelte';

  /**
   * Threadgarden's own settings (spec §6.5), stored by the service (the API key
   * excepted: it lives in the OS credential store, spec §5.5), plus read-only
   * facts: where Claude Code was found, whether external sessions are
   * available (spec §6.3) and the history indexing progress.
   *
   * The settings come in categories (`lib/settings/categories.ts`): a list on
   * the left and one category at a time on the right, with one Save and one
   * Cancel for them all. It opens on General, or on the category the opener
   * asks for (`interaction.settingsSection`).
   *
   * The phone (`isPhone`) shows what concerns it, as a list of pages:
   * General (the permission mode and format on save), notifications,
   * appearance, the machines and This phone. What only This PC has (Claude
   * Code, idle chats, external sessions, the API key, the System facts), Start
   * on login and the desktop's updates are not there. Back (the arrow, or
   * Android's Back) goes from a page to the list, and from the list closes
   * Settings.
   */
  const { settings, interaction, connection, machineUpdates } = useApp();

  const categories = categoriesFor(isPhone);

  let form = $state<Form>(formFromSettings(settings.value));
  /** "Format files on save": this device's (`uiState`), not the service's settings. */
  let formatOnSave = $state(settings.formatOnSave);
  /** "Show blame on the current line": this device's (`uiState`) too. */
  let blameInline = $state(settings.blameInline);
  /** "Copy replies as Markdown": this device's (`uiState`) too. */
  let copyMarkdown = $state(settings.copyMarkdown);
  let agentTeam = $state(settings.agentTeam);
  /** Dictation's microphone and language: this webview's own (`voice.svelte.ts`). */
  let microphone = $state(voice.microphone);
  let language = $state(voice.language);
  let saving = $state(false);
  let error = $state<string | null>(null);
  /** An API key typed but not stored yet (Save key stores it, not Save). */
  let keyInput = $state('');
  /** The category shown; on the phone, null is the list. */
  let selected = $state<SettingsCategory | null>(isPhone ? null : 'general');

  /** What has the focus in a category the opener asked for. */
  const SECTION_FOCUS = {
    machines: 'settings-machines',
    agents: 'settings-api-key',
    bottomBar: 'settings-bottom-bar',
  } as const;

  /** The category the opener asked for (e.g. "Open settings" on a machine that needs attention), focused. */
  const showSection = (): void => {
    const section = interaction.settingsSection;
    interaction.settingsSection = null;
    const shown = categories.some((c) => c.id === section) ? section : null;
    selected = shown ?? (isPhone ? null : 'general');
    if (!shown) return;
    // The dialog's content mounts after `open` flips.
    setTimeout(() => document.getElementById(SECTION_FOCUS[shown])?.focus(), 0);
  };

  let wasOpen = false;
  $effect(() => {
    const open = interaction.settingsOpen;
    if (open && !wasOpen) {
      form = formFromSettings(settings.value);
      formatOnSave = settings.formatOnSave;
      blameInline = settings.blameInline;
      copyMarkdown = settings.copyMarkdown;
      agentTeam = settings.agentTeam;
      microphone = voice.microphone;
      language = voice.language;
      error = null;
      keyInput = '';
      // The phone's core has no Claude Code and no API key to check.
      if (!isPhone) {
        interaction.loadStatus().catch(() => {});
        settings.checkApiKey().catch(() => {});
      }
      void machineUpdates.refresh();
      showSection();
    }
    // The Add machine dialog never outlives Settings, whichever way Settings closed.
    if (!open && interaction.addMachineOpen) interaction.addMachineOpen = false;
    // Closed without saving (Cancel, Escape, a click outside): the saved look again.
    if (!open && wasOpen) settings.preview = null;
    wasOpen = open;
  });

  // While open, the whole app shows the appearance being edited (not saved until Save).
  $effect(() => {
    if (!interaction.settingsOpen) return;
    settings.preview = {
      theme: form.theme,
      accent: form.accent,
      darkStyle: form.darkStyle,
      lightStyle: form.lightStyle,
      uiFont: form.uiFont,
      codeFont: sanitizeFontFamily(form.codeFont),
    };
  });
  $effect(() => () => {
    settings.preview = null;
  });

  /** The local service is an older version (the "older version" bar shows). */
  const serviceOlder = $derived(!isPhone && connection.restartNeeded && !connection.serviceNewer);

  /** The categories with unsaved changes (their dot), and the one with a field that blocks Save. */
  const dirty = $derived(
    dirtyCategories(
      form,
      formFromSettings(settings.value),
      {
        formatOnSave,
        blameInline,
        savedFormatOnSave: settings.formatOnSave,
        savedBlameInline: settings.blameInline,
        copyMarkdownChanged: copyMarkdown !== settings.copyMarkdown,
        teamChanged: agentTeam !== settings.agentTeam,
        voiceChanged: microphone !== voice.microphone || language !== voice.language,
        apiKeyTyped: keyInput.trim() !== '',
      },
      isPhone,
    ),
  );
  const invalid = $derived(invalidCategory(form));

  const close = (): void => {
    interaction.settingsOpen = false;
  };

  /** The shortcuts open on top: Settings stays, with its changes and the look being tried. */
  const showShortcuts = (): void => {
    interaction.shortcutsOpen = true;
  };

  /** The Machines page: on the phone, a machine's page there takes Back first. */
  let machinesPage = $state<ReturnType<typeof MachinesSettings> | null>(null);

  /** The phone's Back from a page: the list again, with the focus on the row just left. */
  const backToList = (): void => {
    const left = selected;
    selected = null;
    if (left) void tick().then(() => document.getElementById(rowId(left))?.focus());
  };
  const rowId = (id: SettingsCategory): string => `settings-row-${id}`;

  const save = async (): Promise<void> => {
    // A field that blocks Save, maybe in a category not shown: show it, never a silent no.
    const blocked = invalidCategory(form);
    if (blocked) {
      selected = blocked.category;
      await tick();
      document.getElementById(blocked.fieldId)?.focus();
      return;
    }
    const next: Settings = {
      ...form,
      claudePath: form.claudePath.trim() || null,
      codexPath: form.codexPath.trim() || null,
      codexHome: form.codexHome.trim() || null,
      idleReclaimMinutes: parseIdleMinutes(form.idleReclaimMinutes)!,
      codeFont: sanitizeFontFamily(form.codeFont),
    };
    if (!form.codexPath.trim() && settings.value.codexPath === undefined) delete next.codexPath;
    if (!form.codexHome.trim() && settings.value.codexHome === undefined) delete next.codexHome;
    const patch: SettingsPatch = {};
    for (const key of Object.keys(next) as (keyof Settings)[]) {
      if (next[key] !== settings.value[key]) Object.assign(patch, { [key]: next[key] });
    }
    saving = true;
    error = null;
    try {
      if (patch.startOnLogin !== undefined && !isPhone) await setAutostart(patch.startOnLogin);
      if (Object.keys(patch).length > 0) await settings.update(patch);
      settings.setFormatOnSave(formatOnSave);
      settings.setBlameInline(blameInline);
      settings.setCopyMarkdown(copyMarkdown);
      await settings.setAgentTeam(agentTeam);
      saveVoice({ microphone, language });
      // The service looks for Claude Code again at the new path.
      if ('claudePath' in patch || 'codexPath' in patch || 'codexHome' in patch)
        interaction.loadStatus().catch(() => {});
      close();
    } catch (err) {
      // An app update waiting for Restart service: the old service doesn't know a new look.
      if (isOlderServiceRefusal(err, patch))
        error = `The running service is older than the app and doesn't know this look yet. ${
          serviceOlder
            ? 'Restart it (Restart service, in the bar at the top of the window)'
            : 'Restart it (quit Threadgarden completely from the tray, then open it again)'
        } and save again.`;
      else error = err instanceof Error ? err.message : String(err);
    } finally {
      saving = false;
    }
  };

  const page = $derived(categories.find((c) => c.id === selected) ?? null);
</script>

<Dialog.Root
  open={interaction.settingsOpen}
  onOpenChange={(open) => {
    if (!open) close();
  }}
>
  <!--
    The title and the buttons stay put, and so does the height: switching category never makes
    the dialog jump. Only the category shown scrolls. A lighter overlay than other dialogs, so the
    app behind shows the look being tried.
  -->
  <Dialog.Content
    class={cn(
      'flex flex-col gap-0 overflow-clip p-0 shadow-xl sm:max-w-4xl',
      // The phone's list fits its rows, and a page grows up to the screen.
      isPhone ? 'max-h-[90vh]' : 'h-[min(720px,90vh)]',
    )}
    overlayClass="bg-black/10"
    onEscapeKeydown={(event) => {
      // The phone's Back (sent as Escape) goes from a page to the list first
      // (from a machine's page to the machines first).
      if (isPhone && selected !== null) {
        event.preventDefault();
        if (selected === 'machines' && machinesPage?.back()) return;
        backToList();
      }
    }}
  >
    <Dialog.Header class="border-b px-5 pt-5 pr-12 pb-3">
      {#if isPhone && page}
        <div class="-my-2 -ml-3 flex min-w-0 items-center gap-1">
          <button
            type="button"
            class="hover:bg-accent flex h-9 shrink-0 items-center gap-0.5 rounded-md pr-2 pl-1 text-sm"
            aria-label="Back to settings"
            onclick={backToList}
          >
            <ChevronLeftIcon class="size-5" aria-hidden="true" />
            Settings
          </button>
          <span class="min-w-0 truncate text-base font-semibold">{page.label}</span>
        </div>
      {/if}
      <Dialog.Title class={cn('text-base', isPhone && page && 'sr-only')}>Settings</Dialog.Title>
      <Dialog.Description class={cn('text-xs', isPhone && page && 'sr-only')}
        >Threadgarden's own settings for Claude Code and Codex.</Dialog.Description
      >
    </Dialog.Header>

    <div class="flex min-h-0 flex-1">
      {#if !isPhone}
        <SettingsNav
          {categories}
          bind:selected={() => selected ?? 'general', (id) => (selected = id)}
          {dirty}
          invalid={invalid?.category ?? null}
        />
      {:else if selected === null}
        <ul class="min-h-0 flex-1 overflow-y-auto" aria-label="Settings categories">
          {#each categories as c (c.id)}
            {@const Icon = CATEGORY_ICONS[c.id]}
            <li class="border-b">
              <button
                type="button"
                id={rowId(c.id)}
                class="hover:bg-accent flex h-12 w-full min-w-0 items-center gap-3 px-5 text-left text-sm"
                onclick={() => (selected = c.id)}
              >
                <Icon class="text-muted-foreground size-5 shrink-0" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{c.label}</span>
                {#if dirty.has(c.id)}
                  <span class="bg-primary size-1.5 shrink-0 rounded-full"
                    ><span class="sr-only">Unsaved changes</span></span
                  >
                {/if}
                <ChevronRightIcon
                  class="text-muted-foreground size-4 shrink-0"
                  aria-hidden="true"
                />
              </button>
            </li>
          {/each}
        </ul>
      {/if}

      <!--
        Every category stays mounted, the ones not shown hidden: what was typed in one survives a
        look at another, and Save can focus a field in any of them. Each column never grows past
        the dialog, so no row can make it scroll sideways.
      -->
      {#each categories as c (c.id)}
        <!-- The tabindex is only ever set on a tabpanel with nothing to focus (About), as the ARIA tabs pattern asks. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div
          id={panelId(c.id)}
          role={isPhone ? undefined : 'tabpanel'}
          aria-labelledby={isPhone ? undefined : tabLabelId(c.id)}
          tabindex={!isPhone && c.id === 'about' ? 0 : undefined}
          hidden={selected !== c.id}
          class="focus-visible:ring-ring/50 relative min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          {#if c.id === (isPhone ? 'phone' : 'agents')}
            <div class="mb-4 grid gap-1 border-b pb-4 text-sm">
              <label class="flex items-center gap-2">
                <input
                  type="checkbox"
                  bind:checked={agentTeam}
                  aria-describedby="agent-team-hint"
                />
                Claude and Codex together (experimental)
              </label>
              <p class="text-muted-foreground pl-6 text-xs" id="agent-team-hint">
                On this device, show team controls in chats that support both agents. They can share
                context and split work across files. Both accounts may incur usage.
              </p>
            </div>
          {/if}
          {#if c.id === 'general'}
            <GeneralSettings bind:form bind:copyMarkdown />
            {#if isPhone}
              <div class="mt-3">
                <EditorSettings bind:formatOnSave bind:blameInline />
              </div>
            {/if}
          {:else if c.id === 'agents'}
            <AgentsSettings bind:form bind:keyInput />
          {:else if c.id === 'editor'}
            <EditorSettings bind:formatOnSave bind:blameInline onShowShortcuts={showShortcuts} />
          {:else if c.id === 'voice'}
            <VoiceSettings
              bind:microphone
              bind:language
              active={interaction.settingsOpen && selected === 'voice'}
            />
          {:else if c.id === 'notifications'}
            <NotificationSettings bind:form />
          {:else if c.id === 'appearance'}
            <AppearanceSettings bind:form {serviceOlder} />
          {:else if c.id === 'bottomBar'}
            <BottomBarSettings />
          {:else if c.id === 'machines'}
            <MachinesSettings
              bind:this={machinesPage}
              active={interaction.settingsOpen && selected === 'machines'}
              onStartAtSignIn={() => (form.startOnLogin = true)}
              startOnLogin={form.startOnLogin}
            />
          {:else if c.id === 'updates'}
            <UpdatesSettings />
          {:else if c.id === 'about'}
            <AboutSettings />
          {:else if c.id === 'phone'}
            <PhoneSettings />
          {/if}
        </div>
      {/each}
    </div>

    <div class="grid gap-2 border-t px-5 py-3">
      {#if error}
        <p class="text-destructive text-xs" role="alert">{error}</p>
      {/if}

      <Dialog.Footer class="sm:justify-between">
        {#if isPhone}
          <span></span>
        {:else}
          <Button variant="ghost" size="sm" class="text-muted-foreground" onclick={showShortcuts}>
            <KeyboardIcon aria-hidden="true" /> Keyboard shortcuts…
            <ShortcutHint combos={shortcut('shortcuts').combos} />
          </Button>
        {/if}
        <div class="flex flex-col-reverse gap-2 sm:flex-row">
          <Button variant="outline" size="sm" onclick={close}>Cancel</Button>
          <Button size="sm" disabled={saving} onclick={() => void save()}>Save</Button>
        </div>
      </Dialog.Footer>
    </div>
  </Dialog.Content>
</Dialog.Root>
