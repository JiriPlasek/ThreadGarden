<script lang="ts">
  import InScope from '#lib/components/InScope.svelte';
  import ThreadsPanel from '#lib/components/chat/ThreadsPanel.svelte';
  import { useApp } from '#lib/state/context.js';
  import { chatKey, type ChatRef } from '#lib/state/refs.js';
  import { knownChatTitle } from './chat-title';
  import PhoneNav from './PhoneNav.svelte';

  let {
    coordinator,
    onBack,
    onOpen,
    returnTo,
  }: {
    coordinator: ChatRef;
    onBack: () => void;
    onOpen: (ref: ChatRef) => void;
    returnTo: string | null;
  } = $props();

  const { scopes, machines } = useApp();
  const scope = $derived(scopes.get(coordinator.machineId));
  const machine = $derived(machines.get(coordinator.machineId));
  let title = $state<string | null | undefined>();
  const known = $derived(knownChatTitle(scopes, chatKey(coordinator)));
  let body: HTMLElement;

  // A merged list's coordinator need not be open or in its machine's project list.
  // Read only the summary, so entering a group never opens a chat or marks it seen.
  $effect(() => {
    if (!scope || machine?.status !== 'on') return;
    const { api } = scope;
    const { sessionId } = coordinator;
    let generation = 0;
    const refresh = async () => {
      const current = ++generation;
      try {
        const { items } = await api.request('sessions.summaries', { sessionIds: [sessionId] });
        if (generation === current)
          title = items.find((s) => s.sessionId === sessionId)?.title ?? null;
      } catch {
        // The panel handles connection and retry. Keep the last known title.
      }
    };
    const off = api.on('sessions.changed', ({ sessionIds }) => {
      if (sessionIds.includes(sessionId)) void refresh();
    });
    void refresh();
    return () => {
      ++generation;
      off();
    };
  });

  // The list can reorder while reading a thread. Return to that thread by id.
  $effect(() => {
    const id = returnTo;
    if (!id || !body) return;
    const restore = () => {
      const row = [...body.querySelectorAll<HTMLElement>('[data-session-id]')].find(
        (el) => el.dataset.sessionId === id,
      );
      if (!row) return false;
      row.scrollIntoView?.({ block: 'nearest' });
      return true;
    };
    if (restore()) return;
    const observer = new MutationObserver(() => {
      if (restore()) observer.disconnect();
    });
    observer.observe(body, { childList: true, subtree: true });
    return () => observer.disconnect();
  });
</script>

<PhoneNav
  back="Chats"
  {onBack}
  title={title || known ? `Threads in ${title ?? known}` : 'Threads'}
/>
<main class="flex min-h-0 flex-1 flex-col" bind:this={body}>
  {#if !scope || !machine}
    <p class="p-4 text-sm" role="status">This machine is no longer paired.</p>
  {:else if machine.status !== 'on'}
    <p class="p-4 text-sm" role="status">
      Threads will be available when {machine.name} reconnects.
    </p>
  {:else if title === null}
    <p class="p-4 text-sm" role="status">This coordinator is no longer available.</p>
  {:else}
    {#key scope}
      <InScope {scope}>
        <ThreadsPanel
          coordinatorId={coordinator.sessionId}
          onOpen={(sessionId) => onOpen({ machineId: coordinator.machineId, sessionId })}
          onClose={onBack}
          standalone
        />
      </InScope>
    {/key}
  {/if}
</main>
