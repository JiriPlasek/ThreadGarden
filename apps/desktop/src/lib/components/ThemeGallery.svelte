<script lang="ts" generics="Style extends string">
  import type { Settings } from '@threadgarden/protocol';
  import { STYLE_HINTS } from '#lib/appearance.js';

  /**
   * One theme's looks as a gallery of small cards (Settings → Appearance), a
   * group of radio buttons: arrow keys move between them. Each card is a tiny
   * window painted by the look itself: it carries the look's attributes, so
   * the stylesheet gives it that look's tokens (the bars, the sidebar and
   * chat list, the chat area, the primary colour).
   */
  let {
    theme,
    label,
    styles,
    names,
    accent,
    value = $bindable(),
  }: {
    theme: 'light' | 'dark';
    label: string;
    styles: readonly Style[];
    names: Record<Style, string>;
    accent: Settings['accent'];
    value: Style;
  } = $props();

  const id = $props.id();
</script>

<div class="grid gap-1">
  <span id="{id}-label" class="text-muted-foreground text-xs">{label}</span>
  <span class="text-xs font-medium">{names[value]}</span>
  <div
    role="radiogroup"
    aria-labelledby="{id}-label"
    class="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-2"
  >
    {#each styles as style (style)}
      <label
        class="hover:bg-accent/60 has-[:checked]:bg-accent relative has-[:checked]:ring-primary grid min-w-0 gap-1 rounded-md p-1 has-[:checked]:ring-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2"
        title={STYLE_HINTS[style as keyof typeof STYLE_HINTS]}
      >
        <input
          type="radio"
          name="settings-{theme}-look"
          class="sr-only"
          value={style}
          bind:group={value}
        />
        <span
          data-theme={theme}
          data-light-style={theme === 'light' ? style : undefined}
          data-dark-style={theme === 'dark' ? style : undefined}
          data-accent={accent}
          style:color-scheme={theme}
          class="bg-background pointer-events-none flex h-16 flex-col overflow-hidden rounded-md border"
          aria-hidden="true"
        >
          <span class="bar flex h-2.5 shrink-0 items-stretch border-b">
            <span class="w-3 border-r"></span>
            <span
              class="bg-background after:bg-primary relative w-6 border-r after:absolute after:inset-x-0 after:top-0 after:h-px"
            ></span>
          </span>
          <span class="flex min-h-0 flex-1">
            <span class="bg-sidebar flex w-4 shrink-0 flex-col gap-0.5 border-r p-0.5">
              <span class="bg-sidebar-accent h-1 rounded-[1px]"></span>
              <span class="bg-sidebar-foreground/40 h-0.5 w-2 rounded-full"></span>
              <span class="bg-sidebar-foreground/40 h-0.5 w-2.5 rounded-full"></span>
            </span>
            <span class="bg-list flex w-5 shrink-0 flex-col gap-0.5 border-r p-0.5">
              <span class="bg-foreground/45 h-0.5 w-3 rounded-full"></span>
              <span class="bg-muted-foreground/45 h-0.5 w-2 rounded-full"></span>
              <span class="bg-foreground/45 mt-0.5 h-0.5 w-3.5 rounded-full"></span>
            </span>
            <span class="flex min-w-0 flex-1 flex-col gap-0.5 p-1">
              <span class="bg-foreground/60 h-0.5 w-4/5 rounded-full"></span>
              <span
                class="bg-muted/60 flex h-3 flex-col justify-center gap-px rounded-[2px] border px-0.5"
              >
                <span class="bg-needs-you-500 h-px w-1/2"></span>
                <span class="bg-success-500 h-px w-2/3"></span>
              </span>
              <span class="mt-auto flex items-center justify-end">
                <span class="bg-primary size-1.5 rounded-full"></span>
              </span>
            </span>
          </span>
          <span class="bar flex h-2 shrink-0 items-center gap-0.5 border-t px-0.5">
            <span class="bg-working-500 size-1 rounded-full"></span>
            <span class="bg-bar-foreground/50 h-0.5 w-3 rounded-full"></span>
          </span>
        </span>
        <span class="truncate text-center text-xs">{names[style]}</span>
      </label>
    {/each}
  </div>
</div>
