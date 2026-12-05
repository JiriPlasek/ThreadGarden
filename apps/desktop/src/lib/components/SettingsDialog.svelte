<script lang="ts">
  import {
    ACCENTS,
    CODE_FONT_MAX,
    DARK_STYLES,
    LIGHT_STYLES,
    PERMISSION_MODE_OPTIONS,
    sanitizeFontFamily,
    type Settings,
    type SettingsPatch,
  } from '@threadgarden/protocol';
  import FileSearchIcon from '@lucide/svelte/icons/file-search';
  import KeyboardIcon from '@lucide/svelte/icons/keyboard';
  import { buildFlags } from '#lib/build-flags.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { isPhone, isTauri, pickFile, setAutostart } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import { SCALES } from '#lib/interface-scale.js';
  import { formatShortcut, shortcut } from '#lib/shortcuts.js';
  import ShortcutHint from './ShortcutHint.svelte';
  import { IDLE_MINUTES_MAX } from '#lib/state/settings.svelte.js';
  import {
    DARK_STYLE_NAMES,
    LIGHT_STYLE_NAMES,
    isNamedStyle,
    isOlderServiceRefusal,
  } from '#lib/appearance.js';
  import ThemeGallery from './ThemeGallery.svelte';
  import BypassPermissionsDialog from './BypassPermissionsDialog.svelte';
  import MachinesSettings from './MachinesSettings.svelte';
  import PhoneSettings from './phone/PhoneSettings.svelte';
  import UpdatesSettings from './UpdatesSettings.svelte';

  type Accent = Settings['accent'];

  /**
   * Threadgarden's own settings (spec §6.5), stored by the service (the API key
   * excepted: it lives in the OS credential store, spec §5.5), plus read-only
   * facts: where Claude Code was found, whether external sessions are
   * available (spec §6.3) and the history indexing progress.
   *
   * The phone (`isPhone`) shows what concerns it: notifications, Enter to send,
   * appearance and the machines. What only This PC has (Claude Code, idle
   * chats, external sessions, the API key, the System facts), Start on login
   * and the desktop's updates are not there.
   */
  const { settings, interaction, connection, machineUpdates } = useApp();

  type Form = Omit<
    Settings,
    'claudePath' | 'codexPath' | 'codexHome' | 'idleReclaimMinutes' | 'codeFont'
  > & {
    claudePath: string;
    codexPath: string;
    codexHome: string;
    idleReclaimMinutes: string;
    codeFont: string;
  };

  const fromSettings = (s: Settings): Form => ({
    ...s,
    claudePath: s.claudePath ?? '',
    codexPath: s.codexPath ?? '',
    codexHome: s.codexHome ?? '',
    idleReclaimMinutes: String(s.idleReclaimMinutes),
    codeFont: s.codeFont ?? '',
  });

  const ACCENT_NAMES: Record<Accent, string> = {
    graphite: 'Graphite (default)',
    blue: 'Blue',
    teal: 'Teal',
    green: 'Green',
    violet: 'Violet',
    rose: 'Rose',
    amber: 'Amber',
  };

  let form = $state<Form>(fromSettings(settings.value));
  /** "Format files on save": this device's (`uiState`), not the service's settings. */
  let formatOnSave = $state(settings.formatOnSave);
  /** "Show blame on the current line": this device's (`uiState`) too. */
  let blameInline = $state(settings.blameInline);
  let saving = $state(false);
  let error = $state<string | null>(null);
  let keyInput = $state('');
  let keyBusy = $state(false);
  let keyError = $state<string | null>(null);
  let confirmBypass = $state(false);
  const choosePermissionDefault = (event: Event & { currentTarget: HTMLSelectElement }): void => {
    const value = event.currentTarget.value as Settings['defaultPermissionMode'];
    event.currentTarget.value = form.defaultPermissionMode;
    if (value === 'bypassPermissions' && value !== form.defaultPermissionMode) confirmBypass = true;
    else form.defaultPermissionMode = value;
  };

  /** Scrolls to and focuses the section the opener asked for (e.g. "Open settings" on a machine that needs attention). */
  const showSection = (): void => {
    const section = interaction.settingsSection;
    interaction.settingsSection = null;
    if (section !== 'machines') return;
    // The dialog's content mounts after `open` flips.
    setTimeout(() => {
      const heading = document.getElementById('settings-machines');
      heading?.scrollIntoView?.({ block: 'start' });
      heading?.focus();
    }, 0);
  };

  let wasOpen = false;
  $effect(() => {
    const open = interaction.settingsOpen;
    if (open && !wasOpen) {
      form = fromSettings(settings.value);
      formatOnSave = settings.formatOnSave;
      blameInline = settings.blameInline;
      error = null;
      keyInput = '';
      keyError = null;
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
    if (!open) confirmBypass = false;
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

  const idle = $derived.by(() => {
    const text = form.idleReclaimMinutes.trim();
    const n = Number(text);
    return /^\d+$/.test(text) && n <= IDLE_MINUTES_MAX ? n : null;
  });

  const close = (): void => {
    interaction.settingsOpen = false;
  };

  /** The shortcuts dialog replaces this one (one modal at a time). */
  const showShortcuts = (): void => {
    close();
    interaction.shortcutsOpen = true;
  };

  const scaleUp = formatShortcut(shortcut('scale-up').combos[0]!);
  const scaleDown = formatShortcut(shortcut('scale-down').combos[0]!);
  const scaleReset = formatShortcut(shortcut('scale-reset').combos[0]!);

  const save = async (): Promise<void> => {
    if (idle === null) return;
    const next: Settings = {
      ...form,
      claudePath: form.claudePath.trim() || null,
      codexPath: form.codexPath.trim() || null,
      codexHome: form.codexHome.trim() || null,
      idleReclaimMinutes: idle,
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

  const browse = async (): Promise<void> => {
    const path = await pickFile();
    if (path) form.claudePath = path;
  };

  const keyAction = async (action: () => Promise<void>): Promise<void> => {
    keyBusy = true;
    keyError = null;
    try {
      await action();
      keyInput = '';
    } catch (err) {
      keyError = err instanceof Error ? err.message : String(err);
    } finally {
      keyBusy = false;
    }
  };

  const status = $derived(interaction.status);
  const indexing = $derived(connection.indexing ?? status?.indexing ?? null);

  const fieldClass = 'bg-background h-8 w-full min-w-0 rounded-md border px-2 text-sm';
  const checkClass = 'flex items-center gap-2 text-sm';
</script>

<Dialog.Root
  open={interaction.settingsOpen}
  onOpenChange={(open) => {
    if (!open) close();
  }}
>
  <!--
    The title and the buttons stay put; only the middle scrolls. A lighter overlay than other
    dialogs, so the app behind shows the look being tried.
  -->
  <Dialog.Content
    class="flex max-h-[90vh] flex-col gap-0 overflow-clip p-0 shadow-xl sm:max-w-4xl"
    overlayClass="bg-black/10"
  >
    <Dialog.Header class="border-b px-5 pt-5 pr-12 pb-3">
      <Dialog.Title class="text-base">Settings</Dialog.Title>
      <Dialog.Description class="text-xs"
        >Threadgarden's own settings for Claude Code and Codex.</Dialog.Description
      >
    </Dialog.Header>

    <!--
      One column that never grows past the dialog: no row can make it scroll sideways.
      The dialog clips rather than hides its overflow (a hidden overflow can still be
      scrolled, by focusing something below it), and the cards' and chips' hidden radios
      sit inside their own `relative` labels, inside this scroller.
    -->
    <div
      class="relative grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] content-start gap-4 overflow-y-auto overscroll-contain px-5 py-4"
      data-testid="settings-body"
    >
      <section class="grid gap-3" aria-label="General">
        <div class="grid gap-1">
          <label for="settings-permission-mode" class="text-muted-foreground text-xs"
            >Default permission mode for new chats</label
          >
          <select
            id="settings-permission-mode"
            class={fieldClass}
            value={form.defaultPermissionMode}
            onchange={choosePermissionDefault}
            aria-describedby="settings-permission-hint"
          >
            {#each PERMISSION_MODE_OPTIONS as mode (mode.value)}
              <option value={mode.value}>{mode.label}</option>
            {/each}
          </select>
          <p id="settings-permission-hint" class="text-muted-foreground text-xs">
            Chats you start in this app begin in this mode, whichever machine runs them. A chat
            keeps its own mode when continued, even after a restart; one this PC has no mode for
            (from an older version, or begun in the terminal) continues in this one.
          </p>
        </div>
        {#if !isPhone}
          <div class="grid gap-1">
            <label for="settings-claude-path" class="text-muted-foreground text-xs"
              >Claude Code executable</label
            >
            <div class="flex gap-1.5">
              <input
                id="settings-claude-path"
                class="{fieldClass} font-mono text-xs"
                placeholder="Found automatically"
                spellcheck="false"
                autocomplete="off"
                bind:value={form.claudePath}
              />
              <Button
                variant="outline"
                size="sm"
                disabled={!isTauri}
                title={isTauri
                  ? 'Choose the claude executable'
                  : 'The file picker needs the desktop app'}
                onclick={() => void browse()}
              >
                <FileSearchIcon aria-hidden="true" /> Browse…
              </Button>
            </div>
          </div>

          <div class="grid gap-1">
            <label for="settings-codex-path" class="text-muted-foreground text-xs"
              >Codex executable</label
            >
            <div class="flex gap-1.5">
              <input
                id="settings-codex-path"
                class="{fieldClass} font-mono text-xs"
                placeholder="Found automatically"
                spellcheck="false"
                autocomplete="off"
                bind:value={form.codexPath}
              />
              <Button
                variant="outline"
                size="sm"
                disabled={!isTauri}
                onclick={async () => {
                  const path = await pickFile();
                  if (path) form.codexPath = path;
                }}><FileSearchIcon aria-hidden="true" /> Browse…</Button
              >
            </div>
            <label for="settings-codex-home" class="text-muted-foreground text-xs"
              >Codex data folder</label
            >
            <input
              id="settings-codex-home"
              class="{fieldClass} font-mono text-xs"
              placeholder="CODEX_HOME or ~/.codex"
              spellcheck="false"
              autocomplete="off"
              bind:value={form.codexHome}
            />
            <p class="text-muted-foreground text-xs">
              Codex uses its own configuration and login. Run <code>codex login</code> to sign in. Path
              changes apply to new or resumed chats.
            </p>
          </div>
          <div class="grid gap-1">
            <label for="settings-idle" class="text-muted-foreground text-xs"
              >Close idle chats after (minutes; 0 keeps them open)</label
            >
            <input
              id="settings-idle"
              class="{fieldClass} w-28"
              inputmode="numeric"
              aria-invalid={idle === null}
              aria-describedby={idle === null ? 'settings-idle-error' : undefined}
              bind:value={form.idleReclaimMinutes}
            />
            {#if idle === null}
              <p id="settings-idle-error" class="text-destructive text-xs">
                Enter a whole number from 0 to {IDLE_MINUTES_MAX}.
              </p>
            {/if}
          </div>
        {/if}

        <label class={checkClass}>
          <input type="checkbox" bind:checked={form.notifications} /> Notifications when a chat needs
          you
        </label>
        <label class={checkClass}>
          <input type="checkbox" bind:checked={form.notifyOnFinish} /> Notify when a chat finishes
        </label>
        <div class="grid gap-0.5">
          <label class={checkClass}>
            <input
              type="checkbox"
              bind:checked={formatOnSave}
              aria-describedby="settings-format-on-save-hint"
            /> Format files on save
          </label>
          <p id="settings-format-on-save-hint" class="text-muted-foreground pl-6 text-xs">
            Runs the project's own formatter (Prettier, Biome, dprint, Ruff, Black, rustfmt or
            gofmt), then ESLint's fixes if the project has ESLint.{isPhone
              ? ''
              : ` ${formatShortcut(['Mod', 'K'])} S saves once without formatting.`}
          </p>
        </div>
        {#if !isPhone}
          <div class="grid gap-0.5">
            <label class={checkClass}>
              <input
                type="checkbox"
                bind:checked={blameInline}
                aria-describedby="settings-blame-inline-hint"
              /> Show blame on the current line
            </label>
            <p id="settings-blame-inline-hint" class="text-muted-foreground pl-6 text-xs">
              Who last changed the line in the file editor, and when. The Blame button in a file tab
              shows it for every line.
            </p>
          </div>
        {/if}
        {#if !isPhone}
          <div class="grid gap-0.5">
            <label class={checkClass}>
              <input
                type="checkbox"
                bind:checked={form.autoTitles}
                aria-describedby="settings-auto-titles-hint"
              /> Name chats automatically
            </label>
            <!-- Ruling R33: titles never go around the provider the user's settings choose. -->
            <p id="settings-auto-titles-hint" class="text-muted-foreground pl-6 text-xs">
              Names chats from conversation context and occasionally refreshes automatic names.
              Names you set are left alone. Uses a small, fast model of the chat's own provider
              (Claude or Codex). Claude titles are skipped when your settings route requests
              elsewhere (env, apiKeyHelper, cloud credentials).
            </p>
          </div>
          <div class="grid gap-0.5">
            <label class={checkClass}>
              <input
                type="checkbox"
                bind:checked={form.promptSuggestions}
                aria-describedby="settings-prompt-suggestions-hint"
              /> Suggest my next reply
            </label>
            <p id="settings-prompt-suggestions-hint" class="text-muted-foreground pl-6 text-xs">
              An extra model call after every turn, in every chat on this PC: it counts toward your
              plan's limits, or costs money with an API key. Applies to chats started after the
              change.
            </p>
          </div>
        {/if}
        {#if !isPhone}
          <!-- A hardware keyboard's setting: on the phone it keeps its value, and the composer's button sends. -->
          <label class={checkClass}>
            <input type="checkbox" bind:checked={form.enterToSend} /> Enter sends the message (Shift+Enter
            for a new line)
          </label>
          <label class={checkClass}>
            <input type="checkbox" bind:checked={form.externalPolling} /> Show sessions running outside
            Threadgarden
          </label>
          <label class={checkClass}>
            <input type="checkbox" bind:checked={form.startOnLogin} /> Start on login
          </label>
        {/if}
      </section>

      <section class="grid gap-3 border-t pt-3" aria-labelledby="settings-appearance">
        <h3 id="settings-appearance" class="text-muted-foreground text-xs font-medium">
          Appearance
        </h3>
        <div class="grid grid-cols-2 gap-3">
          <div class="grid gap-1">
            <label for="settings-theme" class="text-muted-foreground text-xs">Theme</label>
            <select id="settings-theme" class={fieldClass} bind:value={form.theme}>
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </div>

          <div class="grid gap-1">
            <label for="settings-scale" class="text-muted-foreground text-xs"
              >{isPhone ? 'Interface size' : `Interface size (${scaleUp} / ${scaleDown})`}</label
            >
            <select
              id="settings-scale"
              class={fieldClass}
              title="Applies at once · {scaleUp} / {scaleDown} · {scaleReset} resets to default"
              value={String(settings.scale)}
              onchange={(e) => settings.setScale(Number(e.currentTarget.value))}
            >
              {#each SCALES as s (s)}
                <option value={String(s)}
                  >{Math.round(s * 100)} %{s === 1 ? ' (default)' : ''}</option
                >
              {/each}
            </select>
          </div>

          <div class="grid gap-1">
            <label for="settings-ui-font" class="text-muted-foreground text-xs"
              >Interface font</label
            >
            <select id="settings-ui-font" class={fieldClass} bind:value={form.uiFont}>
              <option value="inter">Inter (default)</option>
              <option value="system">System font</option>
            </select>
          </div>

          <div class="grid gap-1">
            <label for="settings-code-font" class="text-muted-foreground text-xs">Code font</label>
            <input
              id="settings-code-font"
              class="{fieldClass} font-mono text-xs"
              placeholder="Default monospace"
              title="A font installed on this computer, such as JetBrains Mono; empty uses the default"
              spellcheck="false"
              autocomplete="off"
              maxlength={CODE_FONT_MAX}
              bind:value={form.codeFont}
            />
          </div>
        </div>

        <p class="text-muted-foreground text-xs">
          The app shows your choice at once. Save keeps it; Cancel goes back.
        </p>
        {#if serviceOlder}
          <p class="text-warning text-xs">
            The running service is an older version, so it may not save the newest looks. Restart it
            first.
          </p>
        {/if}

        <!-- System switches between the chosen light look and the chosen dark look. -->
        <ThemeGallery
          theme="light"
          label="Light looks"
          styles={LIGHT_STYLES}
          names={LIGHT_STYLE_NAMES}
          accent={form.accent}
          bind:value={form.lightStyle}
        />
        <ThemeGallery
          theme="dark"
          label="Dark looks"
          styles={DARK_STYLES}
          names={DARK_STYLE_NAMES}
          accent={form.accent}
          bind:value={form.darkStyle}
        />

        <fieldset class="grid gap-1">
          <legend class="text-muted-foreground mb-1 text-xs">Accent colour</legend>
          <div class="flex flex-wrap gap-1.5">
            {#each ACCENTS as accent (accent)}
              <label
                class="has-[:focus-visible]:ring-ring/50 has-[:checked]:border-foreground/60 relative flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs has-[:focus-visible]:ring-2"
              >
                <input
                  type="radio"
                  name="settings-accent"
                  class="sr-only"
                  value={accent}
                  bind:group={form.accent}
                />
                <!-- The swatch takes its colour from the stylesheet's own tokens for that accent. -->
                <span
                  data-theme="light"
                  data-accent={accent}
                  class="bg-primary size-3 rounded-full"
                  aria-hidden="true"
                ></span>
                {ACCENT_NAMES[accent]}
              </label>
            {/each}
          </div>
          {#if isNamedStyle(form.darkStyle) || isNamedStyle(form.lightStyle)}
            <p class="text-muted-foreground text-xs">
              Graphite keeps a theme's own colour. Another accent replaces it.
            </p>
          {/if}
        </fieldset>
      </section>

      <MachinesSettings
        onStartAtSignIn={() => (form.startOnLogin = true)}
        startOnLogin={form.startOnLogin}
      />

      {#if isPhone}
        <PhoneSettings />
      {/if}

      {#if !isPhone}
        <section class="grid gap-1 border-t pt-3" aria-label="Authentication">
          <label for="settings-api-key" class="text-muted-foreground text-xs"
            >Anthropic API key</label
          >
          <div class="flex gap-1.5">
            <input
              id="settings-api-key"
              type="password"
              class="{fieldClass} font-mono text-xs"
              autocomplete="off"
              spellcheck="false"
              placeholder={settings.hasApiKey
                ? 'Stored — enter a new key to replace it'
                : 'sk-ant-…'}
              bind:value={keyInput}
            />
            <Button
              size="sm"
              disabled={keyBusy || !keyInput.trim()}
              onclick={() => void keyAction(() => settings.saveApiKey(keyInput))}>Save key</Button
            >
            {#if settings.hasApiKey}
              <Button
                variant="outline"
                size="sm"
                disabled={keyBusy}
                onclick={() => void keyAction(settings.removeApiKey)}>Remove key</Button
              >
            {/if}
          </div>
          <p class="text-muted-foreground text-xs">
            {#if settings.hasApiKey}
              A key is stored in the OS credential store; chats Threadgarden starts use API billing.
            {:else if buildFlags.apiKeyOnly}
              This build of Threadgarden runs chats only on an Anthropic API key (API billing). Add
              your key to start or continue chats; history stays browsable without one.
            {:else}
              No key: chats use the sign-in of your Claude Code installation.
            {/if}
          </p>
          {#if keyError}
            <p class="text-destructive text-xs" role="alert">{keyError}</p>
          {/if}
        </section>

        <section class="grid gap-1 border-t pt-3 text-xs" aria-label="System">
          <h3 class="text-muted-foreground font-medium">System</h3>
          {#if !status}
            <p class="text-muted-foreground">Checking…</p>
          {:else}
            {#if status.claude.found}
              <p>
                Claude Code: <span class="font-mono">{status.claude.path ?? 'found'}</span>
                {#if status.claude.version}<span class="text-muted-foreground"
                    >version {status.claude.version}</span
                  >{/if}
              </p>
            {:else}
              <p class="text-destructive">
                Claude Code was not found{status.claude.problem
                  ? `: ${status.claude.problem}`
                  : '.'}
              </p>
            {/if}
            {#if status.codex}
              <p class={status.codex.found ? '' : 'text-muted-foreground'}>
                Codex: {status.codex.found
                  ? (status.codex.path ?? 'found')
                  : (status.codex.problem ?? 'not found')}
              </p>
              {#if status.codex.historyProblem}<p class="text-warning">
                  Codex history refresh failed: {status.codex.historyProblem}. Previously imported
                  chats remain available.
                </p>{/if}
              {#if status.codex.home}<p class="text-muted-foreground">
                  Codex history: <span class="font-mono">{status.codex.home}</span>
                </p>{/if}
              <p class="text-muted-foreground">
                {status.codex.externalAvailable
                  ? 'Codex sessions in the shared runtime are shown.'
                  : 'Shared Codex live status is unavailable. Saved history still imports; continuing a session requires confirming it is not running elsewhere.'}
              </p>
            {/if}
            <p class={status.externalAvailable ? '' : 'text-muted-foreground'}>
              {status.externalAvailable
                ? 'External sessions (terminal, background) are shown.'
                : 'External sessions are unavailable or disabled. Saved history is still indexed.'}
            </p>
            <p class="text-muted-foreground">
              {#if indexing && indexing.done < indexing.total}
                Indexing history: {indexing.done} of {indexing.total} sessions
              {:else}
                History index is up to date.
              {/if}
            </p>
          {/if}
        </section>

        <UpdatesSettings />
      {/if}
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
          <Button size="sm" disabled={saving || idle === null} onclick={() => void save()}
            >Save</Button
          >
        </div>
      </Dialog.Footer>
    </div>
  </Dialog.Content>
</Dialog.Root>

<BypassPermissionsDialog
  bind:open={confirmBypass}
  onConfirm={() => {
    form.defaultPermissionMode = 'bypassPermissions';
  }}
/>
