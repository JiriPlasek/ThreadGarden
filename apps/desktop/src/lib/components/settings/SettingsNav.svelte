<script lang="ts" module>
  import BellIcon from '@lucide/svelte/icons/bell';
  import BotIcon from '@lucide/svelte/icons/bot';
  import InfoIcon from '@lucide/svelte/icons/info';
  import MicIcon from '@lucide/svelte/icons/mic';
  import PaletteIcon from '@lucide/svelte/icons/palette';
  import PanelBottomIcon from '@lucide/svelte/icons/panel-bottom';
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import ServerIcon from '@lucide/svelte/icons/server';
  import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
  import SmartphoneIcon from '@lucide/svelte/icons/smartphone';
  import SquareCodeIcon from '@lucide/svelte/icons/square-code';
  import type { SettingsCategory } from '#lib/settings/categories.js';

  /** One flat icon per category, drawn in the text colour. */
  export const CATEGORY_ICONS: Record<SettingsCategory, typeof SlidersHorizontalIcon> = {
    general: SlidersHorizontalIcon,
    agents: BotIcon,
    editor: SquareCodeIcon,
    voice: MicIcon,
    notifications: BellIcon,
    appearance: PaletteIcon,
    bottomBar: PanelBottomIcon,
    machines: ServerIcon,
    updates: RefreshCwIcon,
    about: InfoIcon,
    phone: SmartphoneIcon,
  };

  export const tabId = (id: SettingsCategory): string => `settings-tab-${id}`;
  export const tabLabelId = (id: SettingsCategory): string => `settings-tab-${id}-label`;
  export const panelId = (id: SettingsCategory): string => `settings-panel-${id}`;
</script>

<script lang="ts">
  import { cn } from '#lib/utils.js';

  /**
   * Settings' categories as a vertical tab list: ↑ and ↓ move and select,
   * Home and End go to the ends, Tab moves on into the panel. A dot marks
   * unsaved changes; the danger colour, a field that blocks Save. In a narrow
   * window only the icons show; the names stay as tooltips and for screen
   * readers.
   */
  let {
    categories,
    selected = $bindable(),
    dirty,
    invalid,
  }: {
    categories: { id: SettingsCategory; label: string }[];
    selected: SettingsCategory;
    dirty: Set<SettingsCategory>;
    invalid: SettingsCategory | null;
  } = $props();

  let list = $state<HTMLElement | null>(null);

  const select = (id: SettingsCategory): void => {
    selected = id;
    list?.querySelector<HTMLElement>(`#${tabId(id)}`)?.focus();
  };

  const onkeydown = (event: KeyboardEvent): void => {
    const at = categories.findIndex((c) => c.id === selected);
    const last = categories.length - 1;
    const to =
      event.key === 'ArrowDown'
        ? at === last
          ? 0
          : at + 1
        : event.key === 'ArrowUp'
          ? at === 0
            ? last
            : at - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    if (to === null) return;
    event.preventDefault();
    select(categories[to]!.id);
  };
</script>

<div
  bind:this={list}
  role="tablist"
  aria-orientation="vertical"
  aria-label="Settings categories"
  class="flex shrink-0 flex-col gap-0.5 overflow-y-auto border-r p-1.5 sm:w-44 sm:p-2"
>
  {#each categories as c (c.id)}
    {@const Icon = CATEGORY_ICONS[c.id]}
    {@const isSelected = selected === c.id}
    {@const mark = invalid === c.id ? 'invalid' : dirty.has(c.id) ? 'dirty' : null}
    <button
      type="button"
      role="tab"
      id={tabId(c.id)}
      aria-selected={isSelected}
      aria-controls={panelId(c.id)}
      aria-labelledby={tabLabelId(c.id)}
      aria-describedby={mark ? `${tabId(c.id)}-mark` : undefined}
      tabindex={isSelected ? 0 : -1}
      title={c.label}
      class={cn(
        'relative flex h-8 w-full min-w-0 shrink-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none max-sm:justify-center',
        'focus-visible:ring-ring/50 focus-visible:ring-2',
        isSelected
          ? 'bg-primary/10 text-primary font-medium'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground',
        mark === 'invalid' && 'text-destructive hover:text-destructive',
      )}
      onclick={() => select(c.id)}
      {onkeydown}
    >
      <Icon class="size-4 shrink-0" aria-hidden="true" />
      <span id={tabLabelId(c.id)} class="min-w-0 flex-1 truncate max-sm:sr-only">{c.label}</span>
      {#if mark}
        <span
          id="{tabId(c.id)}-mark"
          class={cn(
            'size-1.5 shrink-0 rounded-full max-sm:absolute max-sm:top-1 max-sm:right-1',
            mark === 'invalid' ? 'bg-destructive' : 'bg-primary',
          )}
          ><span class="sr-only">{mark === 'invalid' ? 'Has an error' : 'Unsaved changes'}</span
          ></span
        >
      {/if}
    </button>
  {/each}
</div>
