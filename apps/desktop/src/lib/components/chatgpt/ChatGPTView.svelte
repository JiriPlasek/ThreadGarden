<script lang="ts">
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import DownloadIcon from '@lucide/svelte/icons/download';
  import ImageIcon from '@lucide/svelte/icons/image';
  import KeyIcon from '@lucide/svelte/icons/key-round';
  import LoaderIcon from '@lucide/svelte/icons/loader-circle';
  import MessageCircleIcon from '@lucide/svelte/icons/message-circle';
  import SquareIcon from '@lucide/svelte/icons/square';
  import SquarePenIcon from '@lucide/svelte/icons/square-pen';
  import TrashIcon from '@lucide/svelte/icons/trash-2';
  import { onMount, tick } from 'svelte';
  import { chatgpt, openExternal } from '#lib/native.js';
  import { useApp } from '#lib/state/context.js';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import AssistantText from '#lib/components/chat/items/AssistantText.svelte';
  import IconButton from '#lib/components/layout/IconButton.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { conversations, type Conversations } from './conversations.svelte';

  let { chat = conversations }: { chat?: Conversations } = $props();
  const { settings } = useApp();
  let deleting = $state(false);
  let editingKey = $state(false);
  let key = $state('');
  let log = $state<HTMLElement>();
  let editor = $state<HTMLTextAreaElement>();
  const setup = $derived(editingKey || !chat.configured);
  const hasImage = $derived(chat.turns.some((t) => t.images.length > 0));

  onMount(() => {
    void chat.init();
  });

  $effect(() => {
    const element = log;
    if (!element) return;
    // The last exchange may be an image, or still waiting when this tab comes back.
    const last = chat.pending ?? chat.turns.at(-1);
    if (last)
      void tick().then(() => {
        element.scrollTop = element.scrollHeight;
      });
  });

  const setKey = async (value: string) => {
    key = '';
    await chat.setKey(value);
    if (!chat.error) editingKey = false;
  };

  const download = async (image: string) => {
    try {
      await chatgpt.saveImage(image);
    } catch (e) {
      chat.error = typeof e === 'string' ? e : 'Could not save this image. Try another location.';
    }
  };

  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter') return;
    if (
      settings.value.enterToSend ? event.shiftKey || event.altKey : !event.ctrlKey && !event.metaKey
    )
      return;
    event.preventDefault();
    void chat.send();
  };
</script>

<section class="@container flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label="ChatGPT">
  <header class="flex items-center gap-1 border-b p-2">
    <select
      aria-label="ChatGPT history"
      value={chat.current}
      disabled={chat.busy}
      class="bg-background hover:bg-muted min-w-0 flex-1 truncate rounded-md p-1.5 text-sm font-medium"
      onchange={(e) => {
        // Keep the label on the visible conversation until its replacement loads.
        const id = e.currentTarget.value;
        e.currentTarget.value = chat.current;
        void chat.select(id);
      }}
    >
      <option value="">New ChatGPT conversation</option>
      {#each chat.chats as item (item.id)}
        <option value={item.id}>{item.title}</option>
      {/each}
    </select>
    <IconButton
      label="New ChatGPT conversation"
      disabled={chat.busy || !chat.current}
      onclick={() => void chat.select('')}><SquarePenIcon /></IconButton
    >
    {#if chat.current}
      <IconButton label="Delete conversation" disabled={chat.busy} onclick={() => (deleting = true)}
        ><TrashIcon /></IconButton
      >
    {/if}
    {#if chat.configured}
      <IconButton
        label="Manage OpenAI API key"
        pressed={editingKey}
        disabled={chat.busy}
        onclick={() => {
          key = '';
          editingKey = !editingKey;
        }}><KeyIcon /></IconButton
      >
    {/if}
  </header>

  {#if chat.storageError}
    <p class="bg-amber-500/10 px-4 py-2 text-xs" role="status">{chat.storageError}</p>
  {/if}
  <div bind:this={log} class="min-h-20 flex-1 overflow-y-auto px-4 @lg:px-8">
    <div class="mx-auto flex min-h-full max-w-3xl flex-col gap-6 py-6">
      {#if !chat.turns.length && !chat.pending}
        <div class="my-auto flex flex-col items-center gap-2 text-center">
          <MessageCircleIcon class="text-primary mb-1 size-7" aria-hidden="true" />
          <h2 class="text-lg font-semibold">ChatGPT</h2>
          <p class="text-muted-foreground max-w-sm text-sm">
            Ask a question or create an image. These conversations stay separate from your coding
            agents and projects.
          </p>
        </div>
      {/if}
      {#each chat.turns as turn (turn.id)}
        {@render prompt(turn.prompt)}
        <article class="min-w-0 space-y-3 break-words" aria-label="ChatGPT response">
          {#if turn.text}
            <AssistantText item={{ id: turn.id, markdown: turn.text, streaming: false }} />
          {/if}
          {#each turn.images as image, i (i)}
            <figure class="flex w-fit max-w-full flex-col items-start gap-2">
              <img
                src={'data:image/png;base64,' + image}
                alt={'Generated image for ' + turn.prompt}
                class="max-h-[55vh] rounded-xl border object-contain"
                onload={(event) => {
                  if (turn === chat.turns.at(-1) && log && event.currentTarget.isConnected)
                    log.scrollTop = log.scrollHeight;
                }}
              />
              <Button
                variant="outline"
                size="sm"
                class="text-muted-foreground"
                onclick={() => void download(image)}
              >
                <DownloadIcon /> Save PNG
              </Button>
            </figure>
          {/each}
        </article>
      {/each}
      {#if chat.pending}
        {@render prompt(chat.pending.prompt)}
        <p role="status" class="text-muted-foreground flex items-center gap-2 text-sm">
          <LoaderIcon class="size-4 animate-spin" />{chat.image ? 'Creating image…' : 'Thinking…'}
        </p>
      {/if}
    </div>
  </div>

  <div class="mx-auto w-full max-w-3xl space-y-2 px-3 pb-3">
    {#if chat.error}
      <p class="text-destructive text-sm" role="alert">{chat.error}</p>
    {/if}
    {#if setup}
      <form
        class="bg-muted/40 space-y-3 rounded-xl border p-4 text-sm"
        onsubmit={(e) => {
          e.preventDefault();
          if (key.trim()) void setKey(key);
        }}
      >
        <label for="openai-key" class="font-medium">OpenAI API key</label>
        <p class="text-muted-foreground text-xs leading-relaxed">
          API usage is billed separately from ChatGPT subscriptions. Your key is saved in this
          computer’s credential store. Conversations and images are saved locally.
        </p>
        <input
          id="openai-key"
          type="password"
          autocomplete="off"
          placeholder={chat.configured ? 'Enter a replacement key' : 'Paste your API key'}
          bind:value={key}
          disabled={chat.busy}
          class="bg-background w-full rounded-md border px-3 py-2"
        />
        <div class="flex flex-wrap items-center justify-between gap-2">
          {#if chat.configured}
            <Button
              size="sm"
              variant="destructive"
              disabled={chat.busy}
              onclick={() => void setKey('')}>Remove key</Button
            >
          {:else}
            <Button
              size="sm"
              variant="link"
              class="px-0"
              onclick={() => void openExternal('https://platform.openai.com/api-keys')}
              >Get an API key ↗</Button
            >
          {/if}
          <Button size="sm" type="submit" disabled={chat.busy || !key.trim()}>Save key</Button>
        </div>
      </form>
    {:else}
      <div
        class="bg-background focus-within:ring-ring/40 rounded-xl border p-2 shadow-xs focus-within:ring-2"
      >
        <textarea
          bind:this={editor}
          bind:value={chat.draft}
          readonly={chat.busy}
          onkeydown={keydown}
          class="max-h-44 min-h-14 w-full resize-none bg-transparent p-1.5 text-sm outline-none [field-sizing:content]"
          aria-label="Message ChatGPT"
          rows="2"
          placeholder={chat.image ? 'Describe the image you want…' : 'Message ChatGPT…'}></textarea>
        <div class="flex items-center justify-between gap-2">
          <Button
            variant={chat.image ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={chat.image}
            class={chat.image ? 'text-primary bg-primary/10' : 'text-muted-foreground'}
            disabled={chat.busy}
            onclick={() => {
              chat.image = !chat.image;
              editor?.focus();
            }}
          >
            <ImageIcon />{hasImage ? 'Create or edit image' : 'Create image'}
          </Button>
          {#if chat.pending}
            <Button size="icon-sm" aria-label="Stop generating" onclick={chat.cancel}
              ><SquareIcon class="size-3.5 fill-current" /></Button
            >
          {:else}
            <Button
              size="icon-sm"
              aria-label="Send to ChatGPT"
              disabled={chat.busy || !chat.draft.trim()}
              onclick={() => void chat.send()}><ArrowUpIcon /></Button
            >
          {/if}
        </div>
      </div>
      <p class="text-muted-foreground text-center text-xs">
        {hasImage ? 'Chat text and the latest image' : 'Chat text'} sent to OpenAI · API billing
      </p>
    {/if}
  </div>
</section>
{#snippet prompt(text: string)}
  <p
    class="bg-muted max-w-[90%] self-end rounded-2xl rounded-br-sm px-4 py-2.5 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
  >
    {text}
  </p>
{/snippet}
<ConfirmDialog
  bind:open={deleting}
  title="Delete this conversation?"
  destructive
  description="The messages and generated images will be removed from this computer’s ChatGPT history."
  confirmLabel="Delete"
  onConfirm={chat.remove}
/>
