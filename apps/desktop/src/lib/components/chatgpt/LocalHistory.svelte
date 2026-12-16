<script lang="ts">
  import DownloadIcon from '@lucide/svelte/icons/download';
  import TrashIcon from '@lucide/svelte/icons/trash-2';
  import { onMount } from 'svelte';
  import { chatgpt } from '#lib/native.js';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import AssistantText from '#lib/components/chat/items/AssistantText.svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { history, type Conversation, type Turn } from './history';

  let chats = $state.raw<Conversation[]>([]);
  let current = $state('');
  let turns = $state.raw<Turn[]>([]);
  let loading = $state(false);
  let deleting = $state(false);
  let error = $state('');

  onMount(() => {
    void history.list().then(
      (items) => (chats = items.sort((a, b) => b.updated - a.updated)),
      () => (error = 'Could not open local history.'),
    );
  });

  const select = async (id: string) => {
    loading = true;
    error = '';
    try {
      turns = id ? await history.load(id) : [];
      current = id;
    } catch {
      error = 'Could not load this conversation from local history.';
    } finally {
      loading = false;
    }
  };

  const remove = async () => {
    try {
      await history.remove(current);
      chats = chats.filter((chat) => chat.id !== current);
      await select('');
    } catch {
      throw new Error('Could not delete the conversation from local history.');
    }
  };

  const download = async (image: string) => {
    error = '';
    try {
      await chatgpt.saveImage(image);
    } catch (e) {
      error = typeof e === 'string' ? e : 'Could not save this image. Try another location.';
    }
  };
</script>

{#if chats.length}
  <section class="space-y-2 border-t p-4" aria-label="Local history">
    <h3 class="text-sm font-medium">Local history</h3>
    <p class="text-muted-foreground text-xs">
      These earlier API chats stay on this computer. They aren't uploaded to ChatGPT.
    </p>
    <div class="flex items-center gap-1">
      <select
        aria-label="Local conversation"
        value={current}
        disabled={loading}
        class="bg-background hover:bg-muted min-w-0 flex-1 truncate rounded-md border p-1.5 text-sm"
        onchange={(e) => {
          const id = e.currentTarget.value;
          e.currentTarget.value = current;
          void select(id);
        }}
      >
        <option value="">Select a conversation</option>
        {#each chats as item (item.id)}
          <option value={item.id}>{item.title}</option>
        {/each}
      </select>
      {#if current}
        <IconButton label="Delete conversation" disabled={loading} onclick={() => (deleting = true)}
          ><TrashIcon /></IconButton
        >
      {/if}
    </div>
    {#each turns as turn (turn.id)}
      <article class="mx-auto flex max-w-3xl flex-col gap-3 py-3 break-words">
        <p
          class="bg-muted max-w-[90%] self-end rounded-2xl rounded-br-sm px-4 py-2.5 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
        >
          {turn.prompt}
        </p>
        {#if turn.text}
          <AssistantText item={{ id: turn.id, markdown: turn.text, streaming: false }} />
        {/if}
        {#each turn.images as image, i (i)}
          <figure class="flex w-fit max-w-full flex-col items-start gap-2">
            <img
              src={'data:image/png;base64,' + image}
              alt={'Generated image for ' + turn.prompt}
              class="max-h-[55vh] rounded-xl border object-contain"
            />
            <Button variant="outline" size="sm" onclick={() => download(image)}
              ><DownloadIcon /> Save PNG</Button
            >
          </figure>
        {/each}
      </article>
    {/each}
  </section>
{/if}
{#if error}
  <p class="text-destructive px-4 py-2 text-sm" role="alert">{error}</p>
{/if}
<ConfirmDialog
  bind:open={deleting}
  title="Delete this conversation?"
  destructive
  description="The messages and generated images will be removed from this computer’s local history."
  confirmLabel="Delete"
  onConfirm={remove}
/>
