<script lang="ts">
  import YapHost from '#lib/components/composer/YapHost.svelte';
  import { tick, untrack } from 'svelte';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import ChatList from '#lib/components/layout/ChatList.svelte';
  import ChatPane from '#lib/components/layout/ChatPane.svelte';
  import PlacesColumn from '#lib/components/layout/PlacesColumn.svelte';
  import ProcessesIndicator from '#lib/components/processes/ProcessesIndicator.svelte';
  import ReconnectingBar from '#lib/components/ReconnectingBar.svelte';
  import { onOpenChat as nativeOnOpenChat } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import MachineIcon from '#lib/components/machines/MachineIcon.svelte';
  import { chatKey, parseChatKey, type ChatRef } from '#lib/state/refs.js';
  import { CHAT_TAB } from '#lib/state/workspaces.svelte.js';
  import { phoneNav, type PhoneNavState } from '#lib/state/phone-nav.svelte.js';
  import { chatTitle } from './chat-title';
  import PhoneNav from './PhoneNav.svelte';
  import PhoneThreads from './PhoneThreads.svelte';
  import PhoneUpdateNotice from './PhoneUpdateNotice.svelte';
  import PlugDetails from './PlugDetails.svelte';
  import RecentChats from './RecentChats.svelte';

  /**
   * The phone's layout (spec "The screens"): one column at a time, from the
   * machines and places to a place's chats to a chat, each a level of
   * `PhoneNavState` (Back, the on-screen one or the gesture, goes up one).
   * Tabs become Recent chats. The desktop's columns, bottom bar and tabs
   * aren't used; the stores and dialogs are the same. The bar's "▶ N
   * processes" is a row under the places, opening their list as a sheet.
   *
   * The software keyboard resizes the page (`interactive-widget`, and the
   * visual viewport's height where a webview ignores it), so the composer
   * stays above it. Interactive elements are at least 44 px, except a chat's
   * one-line rows (`data-phone`, layout.css).
   */
  /**
   * Clear of Android's status bar, gesture bar and a cutout (the app draws
   * edge to edge). MainActivity pads the webview by the system's insets, so
   * these read 0 there; a webview drawn under the bars says their size in
   * `safe-area-inset-*`, and `--sat`, `--sar`, `--sab` and `--sal` can be
   * set from outside for one that doesn't.
   */
  const SAFE_PADDING = (['top', 'right', 'bottom', 'left'] as const)
    .map((side) => `max(env(safe-area-inset-${side}, 0px), var(--sa${side[0]}, 0px))`)
    .join(' ');

  let {
    nav = phoneNav,
    onOpenChat = nativeOnOpenChat,
  }: {
    nav?: PhoneNavState;
    /** Where an opened alert asks for its chat (the core's event). */
    onOpenChat?: typeof nativeOnOpenChat;
  } = $props();

  const { connection, tabs, places, scopes, interaction, machines, workspaces } = useApp();

  /** New chat in the selected project, on its machine (as the desktop's "+"). */
  const newChat = (): void => {
    const sel = places.selected;
    const scope = sel.kind === 'project' && sel.machineId ? scopes.get(sel.machineId) : undefined;
    const project =
      sel.kind === 'project'
        ? scope?.places.projects.find((p) => p.projectId === sel.projectId)
        : null;
    interaction.openNewChat(project?.path ?? null, scope?.machineId ?? null);
  };

  /** The chat on screen's title, in the phone bar (the chat's own header has no room for it). */
  const title = $derived(tabs.active ? chatTitle(scopes, tabs.active) : '');

  // The list can move while a group is open. Find its coordinator again by
  // machine and chat id after showing and measuring the original list.
  let list = $state<ReturnType<typeof ChatList>>();
  let origin: ChatRef | undefined;
  $effect(() => {
    const previous = origin;
    origin = nav.coordinator;
    if (!previous || nav.level !== 'list') return;
    void tick().then(() => list?.scrollToChat(previous));
  });

  /**
   * An alert opened: its chat, at the chat level, also when it is already the
   * active tab (the tabs don't change, so nothing else would show it).
   */
  const OPEN = '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';
  let seen: string | null | undefined;
  let returnTo = $state<string | null>(null);
  const showChat = (ref: ChatRef, coordinator?: ChatRef): void => {
    tabs.openTab(ref);
    workspaces.of(chatKey(ref)).activate(CHAT_TAB);
    // This explicit open already picked its history path. Keep the tab watcher
    // from immediately replacing it with a direct route.
    seen = tabs.active;
    returnTo = coordinator ? ref.sessionId : null;
    nav.go('chat', coordinator);
  };
  $effect(() => {
    let off: (() => void) | undefined;
    let stopped = false;
    void onOpenChat((ref) => {
      // An alert can arrive over a dialog or a thread's review.
      for (const dialog of [...document.querySelectorAll<HTMLElement>(OPEN)].reverse()) {
        dialog.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      }
      showChat(ref);
    }).then((f) => (stopped ? f() : (off = f)));
    return () => {
      stopped = true;
      off?.();
    };
  });

  /**
   * An open dialog (New chat, Recent chats, Settings, Move to…, a
   * confirmation) has a history entry: Back closes it, as Escape does, and the
   * level stays. Closed by itself, its entry goes.
   */
  $effect(() => {
    let open = false;
    const check = (): void => {
      const now = document.querySelector(OPEN) !== null;
      if (now === open) return;
      open = now;
      if (now) nav.dialogOpened();
      else nav.dialogClosed();
    };
    nav.onCloseDialogs(() => {
      const top = [...document.querySelectorAll<HTMLElement>(OPEN)].at(-1);
      top?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      // Still a dialog open (one under it, or one that took Back for itself, as Settings
      // going from a page to its list): it has an entry again, so the next Back reaches it.
      void tick().then(() => {
        if (document.querySelector(OPEN) !== null) nav.dialogOpened();
      });
    });
    const observer = new MutationObserver(check);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-state'],
    });
    check();
    return () => observer.disconnect();
  });

  /**
   * A chat opened from anywhere (New chat, Recent chats, a list) is shown; the
   * last one closed goes back to the list. The tabs restored at start don't
   * count: the app opens on the places.
   */
  $effect(() => {
    const active = tabs.active;
    if (!tabs.restored) return;
    untrack(() => {
      if (seen === undefined || active === seen) {
        seen = active;
        return;
      }
      seen = active;
      if (active) nav.go('chat');
      else if (nav.level === 'chat') nav.go('list');
    });
  });

  // Phone-only styles (touch targets), the keyboard resizing the page, and its height.
  $effect(() => {
    const root = document.documentElement;
    root.dataset.phone = '';
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const before = meta?.content;
    // `viewport-fit=cover`: a webview drawn under the system bars reports their size.
    if (meta) {
      meta.content =
        'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content';
    }
    const vv = window.visualViewport;
    const fit = (): void => {
      if (vv) root.style.setProperty('--phone-vh', `${vv.height}px`);
    };
    fit();
    vv?.addEventListener('resize', fit);
    return () => {
      vv?.removeEventListener('resize', fit);
      delete root.dataset.phone;
      root.style.removeProperty('--phone-vh');
      if (meta && before !== undefined) meta.content = before;
    };
  });
</script>

<!-- `relative overflow-clip`: as in `AppShell`, nothing inside stretches or scrolls the page. -->
<div
  class="bg-background text-foreground relative flex flex-col overflow-clip"
  style:height="var(--phone-vh, 100dvh)"
  style:padding={SAFE_PADDING}
  data-phone-shell
  data-level={nav.level}
>
  {#if connection.status === 'reconnecting'}
    <ReconnectingBar />
  {/if}
  <YapHost />
  <PhoneUpdateNotice />

  {#if nav.level === 'places'}
    <div class="bg-sidebar text-sidebar-foreground min-h-0 flex-1">
      <PlacesColumn onSelect={() => nav.go('list')} />
    </div>
    <ProcessesIndicator
      phone
      class="bg-sidebar hover:bg-accent flex min-h-11 shrink-0 items-center border-t px-4 text-left text-sm tabular-nums"
      onOpened={() => nav.go('chat')}
    />
  {:else if nav.level === 'list' || nav.coordinator}
    <!-- Keep the originating list and search in place while browsing a group. -->
    <div
      hidden={nav.level !== 'list'}
      class="min-h-0 flex-1"
      class:flex={nav.level === 'list'}
      class:flex-col={nav.level === 'list'}
    >
      <PhoneNav back="Places" onBack={nav.up}>
        {#snippet actions()}
          <button
            type="button"
            class="hover:bg-accent text-muted-foreground flex size-11 shrink-0 items-center justify-center rounded-md"
            aria-label="New chat"
            onclick={newChat}
          >
            <PlusIcon class="size-5" aria-hidden="true" />
          </button>
        {/snippet}
      </PhoneNav>
      <div class="min-h-0 flex-1">
        <ChatList
          bind:this={list}
          onOpen={(chat) => {
            // A file tab can still be in front of the conversation and its request.
            if (chat.status === 'needsYou') workspaces.of(chatKey(chat)).activate(CHAT_TAB);
            nav.go('chat');
          }}
          onThreads={(ref) => {
            returnTo = null;
            nav.go('threads', { machineId: ref.machineId, sessionId: ref.sessionId });
          }}
        />
      </div>
    </div>
  {/if}
  {#if nav.level === 'threads' && nav.coordinator}
    {@const coordinator = nav.coordinator}
    {#key chatKey(coordinator)}
      <PhoneThreads
        {coordinator}
        {returnTo}
        onOpen={(ref) => showChat(ref, coordinator)}
        onBack={nav.up}
      />
    {/key}
  {:else if nav.level === 'chat'}
    <PhoneNav back={nav.coordinator ? 'Threads' : 'Chats'} onBack={nav.up} {title}>
      {#snippet actions()}
        {@const ref = tabs.active ? parseChatKey(tabs.active) : null}
        {#if ref && machines.several && !machines.iconsDisabled}
          <MachineIcon machineId={ref.machineId} class="text-muted-foreground size-4" />
        {/if}
        <RecentChats />
      {/snippet}
    </PhoneNav>
    <main class="flex min-h-0 flex-1 flex-col">
      <ChatPane />
    </main>
  {/if}
</div>

<PlugDetails />
