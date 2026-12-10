<script lang="ts">
  import WandIcon from '@lucide/svelte/icons/wand-sparkles';
  import SearchIcon from '@lucide/svelte/icons/search';
  import { Popover } from 'bits-ui';
  import { tick } from 'svelte';
  import ActionTooltip from '#lib/components/ActionTooltip.svelte';
  import PickerKeyHints from '#lib/components/PickerKeyHints.svelte';
  import { isPhone } from '#lib/native.js';
  import { cn } from '#lib/utils.js';
  import { bestMatch, bySource, findSkills, type Skill } from './skills';

  /**
   * The composer's Skills button: a searchable list of the chat's skills, each
   * with its description, under the plugin its name gives. Picking one hands
   * its name to the composer (`onPick`), which puts it in the message. The
   * search field keeps the focus and drives the list (arrows, Enter or Tab);
   * Esc closes it and goes back to the message (`onReturn`).
   */
  let {
    skills,
    anchor,
    disabled = false,
    onOpen,
    onPick,
    onReturn,
  }: {
    skills: readonly Skill[];
    /** The composer: the list opens above it, as wide, so the message stays in view. */
    anchor: HTMLElement | null;
    disabled?: boolean;
    /** The list opened: the moment to ask for a fresh one. */
    onOpen?: () => void;
    onPick: (name: string) => void;
    onReturn: () => void;
  } = $props();

  const uid = $props.id();
  const listId = `${uid}-skills`;

  let open = $state(false);
  let query = $state('');
  /** The skill selected by hand; until then (or once it's filtered out) the best match is. */
  let chosen = $state<string | null>(null);
  let input = $state<HTMLInputElement | null>(null);
  let panel = $state<HTMLElement | null>(null);
  /** The whole list's height, kept while filtering: the search field stays put. */
  let height = $state<number | null>(null);

  const found = $derived(findSkills(skills, query));
  const groups = $derived(bySource(found));
  const active = $derived(found.some((s) => s.name === chosen) ? chosen! : bestMatch(found, query));
  const optionId = (name: string): string =>
    `${listId}-${skills.findIndex((s) => s.name === name)}`;

  const onOpenChange = (now: boolean): void => {
    if (!now) return;
    query = '';
    chosen = null;
    height = null;
    onOpen?.();
  };

  /** Closes it first: an open popover would take the focus back from the message. */
  const closeThen = async (next: () => void): Promise<void> => {
    open = false;
    await tick();
    next();
  };
  const pick = (name: string | undefined): void => {
    if (name !== undefined) void closeThen(() => onPick(name));
  };

  const showActive = async (): Promise<void> => {
    await tick();
    if (active === undefined) return;
    // The first one shows its group's heading too.
    const option = document.getElementById(optionId(active));
    const target = active === found[0]?.name ? option?.closest('ul[role="listbox"]') : option;
    if (target === option) option?.scrollIntoView?.({ block: 'nearest' });
    else if (target) target.scrollTop = 0;
  };

  const move = (step: 1 | -1): void => {
    if (found.length === 0) return;
    const at = found.findIndex((s) => s.name === active);
    chosen = found[(at + step + found.length) % found.length]!.name;
    void showActive();
  };

  const oninput = (e: Event & { currentTarget: HTMLInputElement }): void => {
    // Not filtered yet: the list on screen is still the one before this key.
    if (!e.currentTarget.value.trim()) height = null;
    else height ??= panel?.offsetHeight || null;
    query = e.currentTarget.value;
    chosen = null;
    void showActive();
  };

  const onkeydown = (e: KeyboardEvent): void => {
    if (e.isComposing || e.keyCode === 229) return;
    const plain = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (e.key === 'Escape') void closeThen(onReturn);
    else if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if ((e.key === 'Enter' || e.key === 'Tab') && plain) pick(active);
    else return;
    // Not the chat's or a dialog's: Esc there stops the turn or closes the dialog.
    e.preventDefault();
    e.stopPropagation();
  };
</script>

<Popover.Root bind:open {onOpenChange}>
  <ActionTooltip label="Skills">
    {#snippet children({ props })}
      <Popover.Trigger
        {...props}
        type="button"
        class="text-muted-foreground hover:text-foreground hover:bg-muted data-[state=open]:bg-muted data-[state=open]:text-foreground flex size-7 shrink-0 items-center justify-center rounded-md disabled:pointer-events-none disabled:opacity-40"
        aria-label="Skills"
        {disabled}
      >
        <WandIcon class="size-4" aria-hidden="true" />
      </Popover.Trigger>
    {/snippet}
  </ActionTooltip>
  <Popover.Portal>
    <Popover.Content
      bind:ref={panel}
      customAnchor={anchor}
      role="dialog"
      side="top"
      align="start"
      sideOffset={6}
      collisionPadding={8}
      aria-label="Skills"
      class="bg-popover text-popover-foreground ring-foreground/10 z-50 flex max-h-[min(26rem,var(--bits-popover-content-available-height,26rem))] w-(--bits-popover-anchor-width) flex-col overflow-hidden rounded-md shadow-md ring-1 outline-none"
      style={height === null ? undefined : `height: ${height}px`}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        input?.focus();
      }}
      onCloseAutoFocus={(e) => e.preventDefault()}
      {onkeydown}
    >
      <div class="flex shrink-0 items-center gap-2 border-b px-3">
        <SearchIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        <input
          bind:this={input}
          value={query}
          role="combobox"
          aria-label="Search skills"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={active === undefined ? undefined : optionId(active)}
          class="placeholder:text-muted-foreground h-9 min-w-0 flex-1 bg-transparent text-sm outline-none"
          placeholder="Search skills"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          {oninput}
        />
      </div>
      <ul
        id={listId}
        role="listbox"
        aria-label="Skills"
        class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 [scrollbar-width:thin]"
      >
        {#each groups as g (g.source)}
          {#if g.source === null}
            {@render options(g.skills)}
          {:else}
            <li role="group" aria-label={g.source}>
              <div
                aria-hidden="true"
                class="text-muted-foreground truncate px-2 pt-2 pb-1 text-xs font-medium"
              >
                {g.source}
              </div>
              <ul role="presentation">
                {@render options(g.skills)}
              </ul>
            </li>
          {/if}
        {:else}
          <li class="text-muted-foreground px-2 py-1.5 text-xs" role="presentation">
            No matching skills
          </li>
        {/each}
      </ul>
      <!-- Keyboard hints; the phone has no keys to name. -->
      {#if !isPhone}<div class="shrink-0"><PickerKeyHints /></div>{/if}
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

{#snippet options(list: readonly Skill[])}
  {#each list as s (s.name)}
    <!-- The search field drives the options from the keyboard (aria-activedescendant). -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <li
      id={optionId(s.name)}
      role="option"
      aria-selected={s.name === active}
      data-skill={s.name}
      title={s.summary}
      class={cn(
        'cursor-pointer rounded-sm px-2 py-1.5 text-xs',
        s.name === active && 'bg-accent text-accent-foreground',
      )}
      onmousedown={(e) => e.preventDefault()}
      onmousemove={() => (chosen = s.name)}
      onclick={() => pick(s.name)}
    >
      <div class="flex min-w-0 items-baseline gap-2">
        <span class="min-w-0 truncate font-mono font-medium">{s.label}</span>
        {#if s.argumentHint}
          <span class="text-muted-foreground min-w-0 flex-1 truncate font-mono"
            >{s.argumentHint}</span
          >
        {/if}
      </div>
      {#if s.summary}
        <p class="text-muted-foreground mt-0.5 line-clamp-2 wrap-anywhere">{s.summary}</p>
      {/if}
    </li>
  {/each}
{/snippet}
