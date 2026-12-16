<script lang="ts">
  import {
    ACCENTS,
    CODE_FONT_MAX,
    DARK_STYLES,
    LIGHT_STYLES,
    type Settings,
  } from '@threadgarden/protocol';
  import { DARK_STYLE_NAMES, LIGHT_STYLE_NAMES, isNamedStyle } from '#lib/appearance.js';
  import { SCALES } from '#lib/interface-scale.js';
  import { isPhone } from '#lib/native.js';
  import { fieldClass, panelHeadingClass } from '#lib/settings/classes.js';
  import type { Form } from '#lib/settings/categories.js';
  import { formatShortcut, shortcut } from '#lib/shortcuts.js';
  import { useApp } from '#lib/state/context.js';
  import { MediaQuery } from 'svelte/reactivity';
  import ThemeGallery from '../ThemeGallery.svelte';

  /**
   * Settings → Appearance: the theme, its light and dark looks, the accent,
   * the fonts and the interface size. The app shows the look being edited at
   * once (the dialog's preview); Save keeps it, Cancel goes back. The
   * interface size is this device's and applies at once.
   */
  let {
    form = $bindable(),
    serviceOlder = false,
  }: {
    form: Form;
    /** The local service is an older version, which may not know the newest looks. */
    serviceOlder?: boolean;
  } = $props();

  const { settings } = useApp();
  const systemDark = new MediaQuery('(prefers-color-scheme: dark)');
  const darkFirst = $derived(
    form.theme === 'dark' || (form.theme === 'system' && systemDark.current),
  );

  const ACCENT_NAMES: Record<Settings['accent'], string> = {
    graphite: 'Graphite (default)',
    blue: 'Blue',
    teal: 'Teal',
    green: 'Green',
    violet: 'Violet',
    rose: 'Rose',
    amber: 'Amber',
  };

  const scaleUp = formatShortcut(shortcut('scale-up').combos[0]!);
  const scaleDown = formatShortcut(shortcut('scale-down').combos[0]!);
  const scaleReset = formatShortcut(shortcut('scale-reset').combos[0]!);
</script>

<section class="grid gap-3" aria-labelledby="settings-appearance">
  <h3 id="settings-appearance" class={panelHeadingClass}>Appearance</h3>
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
          <option value={String(s)}>{Math.round(s * 100)} %{s === 1 ? ' (default)' : ''}</option>
        {/each}
      </select>
    </div>

    <div class="grid gap-1">
      <label for="settings-ui-font" class="text-muted-foreground text-xs">Interface font</label>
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
  <div class="flex gap-3" class:flex-col-reverse={darkFirst} class:flex-col={!darkFirst}>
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
  </div>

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
