<script lang="ts">
  import KeyboardIcon from '@lucide/svelte/icons/keyboard';
  import { isPhone } from '#lib/native.js';
  import { checkClass, panelHeadingClass } from '#lib/settings/classes.js';
  import { formatShortcut } from '#lib/shortcuts.js';

  /**
   * Settings → Editor: this device's own (`uiState`) file editor settings, not
   * the service's. The phone shows only format on save, under General.
   */
  let {
    formatOnSave = $bindable(),
    blameInline = $bindable(),
    onShowShortcuts,
  }: {
    formatOnSave: boolean;
    blameInline: boolean;
    onShowShortcuts?: () => void;
  } = $props();
</script>

<section class="grid gap-3" aria-labelledby="settings-editor">
  <h3 id="settings-editor" class={panelHeadingClass}>Editor</h3>
  <div class="grid gap-0.5">
    <label class={checkClass}>
      <input
        type="checkbox"
        bind:checked={formatOnSave}
        aria-describedby="settings-format-on-save-hint"
      /> Format files on save
    </label>
    <p id="settings-format-on-save-hint" class="text-muted-foreground pl-6 text-xs">
      Runs the project's own formatter (Prettier, Biome, dprint, Ruff, Black, rustfmt or gofmt),
      then ESLint's fixes if the project has ESLint.{isPhone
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
        Who last changed the line in the file editor, and when. The Blame button in a file tab shows
        it for every line.
      </p>
    </div>
    {#if onShowShortcuts}
      <div>
        <button
          type="button"
          class="text-primary inline-flex items-center gap-1.5 text-sm underline-offset-4 hover:underline"
          onclick={onShowShortcuts}
        >
          <KeyboardIcon class="size-4" aria-hidden="true" /> Keyboard shortcuts…
        </button>
      </div>
    {/if}
  {/if}
</section>
