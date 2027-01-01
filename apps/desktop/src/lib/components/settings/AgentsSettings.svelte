<script lang="ts">
  import FileSearchIcon from '@lucide/svelte/icons/file-search';
  import { buildFlags } from '#lib/build-flags.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { isTauri, pickFile } from '#lib/native.js';
  import ThreadFields from '#lib/components/ThreadFields.svelte';
  import { supportsAutoResume, supportsChatThreads, supportsTodoTools } from '#lib/projects.js';
  import { checkClass, fieldClass, panelHeadingClass } from '#lib/settings/classes.js';
  import type { Form } from '#lib/settings/categories.js';
  import { useApp } from '#lib/state/context.js';

  /**
   * Settings → Agents: where Claude Code and Codex are, what Threadgarden asks
   * of them besides the chat, and the Anthropic API key (stored in the OS
   * credential store at once, apart from Save; spec §5.5). Desktop only.
   * A key typed but not stored yet is the dialog's (`keyInput`): it marks
   * Agents as unsaved, and the dialog's Save leaves it alone.
   */
  let { form = $bindable(), keyInput = $bindable() }: { form: Form; keyInput: string } = $props();

  const { settings, machines } = useApp();

  let keyBusy = $state(false);
  let keyError = $state<string | null>(null);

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
</script>

<section class="grid gap-3" aria-labelledby="settings-agents">
  <h3 id="settings-agents" class={panelHeadingClass}>Agents</h3>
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
      Uses a small model from the chat’s provider. Names you set stay unchanged. Claude titles are
      skipped when your settings route requests elsewhere.
    </p>
    <details class="text-muted-foreground pl-6 text-xs">
      <summary class="cursor-pointer">Which settings affect titles?</summary>
      These include apiKeyHelper, cloud credentials and environment variables about the provider, sign-in,
      proxy or telemetry. Other variables don’t matter.
    </details>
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
      An extra model call after every turn, in every chat on this PC: it counts toward your plan's
      limits, or costs money with an API key. Applies to chats started after the change.
    </p>
  </div>

  {#if supportsTodoTools(machines.local)}
    <div class="grid gap-0.5">
      <label class={checkClass}>
        <input
          type="checkbox"
          bind:checked={form.claudeTodoTools}
          aria-describedby="settings-todo-tools-hint"
        /> Let Claude keep a to-do list
      </label>
      <p id="settings-todo-tools-hint" class="text-muted-foreground pl-6 text-xs">
        Turns on Claude Code's task tools in the chats Threadgarden starts on this PC, so the Tasks
        panel can follow the plan. Your terminal sessions and Claude Code's own settings stay as
        they are. Applies to chats started after the change; Codex always has its plan tool.
      </p>
    </div>
  {/if}

  {#if supportsChatThreads(machines.local)}
    <ThreadFields value={form} onChange={(patch) => (form = { ...form, ...patch })} />
  {/if}

  {#if supportsAutoResume(machines.local)}
    <div class="grid gap-0.5">
      <label class={checkClass}>
        <input
          type="checkbox"
          bind:checked={form.autoResume}
          aria-describedby="settings-auto-resume-hint"
        /> Continue chats after a usage limit
      </label>
      <p id="settings-auto-resume-hint" class="text-muted-foreground pl-6 text-xs">
        A chat the limit cut off goes on by itself once it resets, unless you stop it or write to it
        first. For chats on this PC; other machines have their own in Machines.
      </p>
    </div>
  {/if}

  <h4 class="border-t pt-3 font-medium">Provider setup</h4>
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
        title={isTauri ? 'Choose the claude executable' : 'The file picker needs the desktop app'}
        onclick={async () => {
          const path = await pickFile();
          if (path) form.claudePath = path;
        }}
      >
        <FileSearchIcon aria-hidden="true" /> Browse…
      </Button>
    </div>
  </div>

  <div class="grid gap-1">
    <label for="settings-codex-path" class="text-muted-foreground text-xs">Codex executable</label>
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
    <label for="settings-codex-home" class="text-muted-foreground text-xs">Codex data folder</label>
    <input
      id="settings-codex-home"
      class="{fieldClass} font-mono text-xs"
      placeholder="CODEX_HOME or ~/.codex"
      spellcheck="false"
      autocomplete="off"
      bind:value={form.codexHome}
    />
    <p class="text-muted-foreground text-xs">
      Codex uses its own configuration and login. Save path changes before signing in under
      Accounts. Path changes apply to new or resumed chats.
    </p>
  </div>

  <div class="grid gap-1 border-t pt-3" role="group" aria-label="Authentication">
    <label for="settings-api-key" class="text-muted-foreground text-xs">Anthropic API key</label>
    <div class="flex gap-1.5">
      <input
        id="settings-api-key"
        type="password"
        class="{fieldClass} font-mono text-xs"
        autocomplete="off"
        spellcheck="false"
        placeholder={settings.hasApiKey ? 'Stored — enter a new key to replace it' : 'sk-ant-…'}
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
        This build of Threadgarden runs chats only on an Anthropic API key (API billing). Add your
        key to start or continue chats; history stays browsable without one.
      {:else}
        No key: chats use the sign-in of your Claude Code installation.
      {/if}
    </p>
    {#if keyError}
      <p class="text-destructive text-xs" role="alert">{keyError}</p>
    {/if}
  </div>
</section>
