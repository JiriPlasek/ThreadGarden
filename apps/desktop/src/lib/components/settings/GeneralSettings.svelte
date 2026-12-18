<script lang="ts">
  import { PERMISSION_MODE_OPTIONS, type Settings } from '@threadgarden/protocol';
  import { isPhone } from '#lib/native.js';
  import { checkClass, fieldClass, panelHeadingClass } from '#lib/settings/classes.js';
  import { parseIdleMinutes, type Form } from '#lib/settings/categories.js';
  import { IDLE_MINUTES_MAX } from '#lib/state/settings.svelte.js';
  import BypassPermissionsDialog from '../BypassPermissionsDialog.svelte';

  /**
   * Settings → General: how new chats start and how chats behave on this PC.
   * The phone shows only the permission mode and copying as Markdown.
   * `copyMarkdown` is this device's (`uiState`), not the service's settings.
   */
  let { form = $bindable(), copyMarkdown = $bindable() }: { form: Form; copyMarkdown: boolean } =
    $props();

  let confirmBypass = $state(false);
  const choosePermissionDefault = (event: Event & { currentTarget: HTMLSelectElement }): void => {
    const value = event.currentTarget.value as Settings['defaultPermissionMode'];
    event.currentTarget.value = form.defaultPermissionMode;
    if (value === 'bypassPermissions' && value !== form.defaultPermissionMode) confirmBypass = true;
    else form.defaultPermissionMode = value;
  };

  const idleInvalid = $derived(parseIdleMinutes(form.idleReclaimMinutes) === null);
</script>

<section class="grid gap-3" aria-labelledby="settings-general">
  <h3 id="settings-general" class={panelHeadingClass}>General</h3>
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
      Chats you start in this app begin in this mode, whichever machine runs them. A chat keeps its
      own mode when continued, even after a restart; one this PC has no mode for (from an older
      version, or begun in the terminal) continues in this one.
    </p>
  </div>

  <div class="grid gap-0.5">
    <label class={checkClass}>
      <input
        type="checkbox"
        bind:checked={copyMarkdown}
        aria-describedby="settings-copy-markdown-hint"
      /> Copy replies as Markdown
    </label>
    <p id="settings-copy-markdown-hint" class="text-muted-foreground pl-6 text-xs">
      Copying part of a reply copies its Markdown, without the code blocks' labels and Copy buttons;
      rich editors still paste the formatting. When off, the browser copies the text as the chat
      shows it.
    </p>
  </div>

  {#if !isPhone}
    <!-- A hardware keyboard's setting: on the phone it keeps its value, and the composer's button sends. -->
    <label class={checkClass}>
      <input type="checkbox" bind:checked={form.enterToSend} /> Enter sends the message (Shift+Enter for
      a new line)
    </label>
    <label class={checkClass}>
      <input type="checkbox" bind:checked={form.startOnLogin} /> Start on login
    </label>
    <div class="grid gap-1">
      <label for="settings-idle" class="text-muted-foreground text-xs"
        >Close idle chats after (minutes; 0 keeps them open)</label
      >
      <input
        id="settings-idle"
        class="{fieldClass} w-28"
        inputmode="numeric"
        aria-invalid={idleInvalid}
        aria-describedby={idleInvalid ? 'settings-idle-error' : undefined}
        bind:value={form.idleReclaimMinutes}
      />
      {#if idleInvalid}
        <p id="settings-idle-error" class="text-destructive text-xs">
          Enter a whole number from 0 to {IDLE_MINUTES_MAX}.
        </p>
      {/if}
    </div>
    <label class={checkClass}>
      <input type="checkbox" bind:checked={form.externalPolling} /> Show sessions running outside Threadgarden
    </label>
  {/if}
</section>

<BypassPermissionsDialog
  bind:open={confirmBypass}
  onConfirm={() => {
    form.defaultPermissionMode = 'bypassPermissions';
  }}
/>
