<script lang="ts">
  import type { ChatItem } from '@threadgarden/protocol';
  import GitForkIcon from '@lucide/svelte/icons/git-fork';
  import { imageCountText } from '#lib/format/images.js';
  import { finishedAt, fullTime } from '#lib/format/time.js';
  import { isThreadgardenNote } from '#lib/move/note.js';
  import { chatActions } from '../context';
  import UserText from './UserText.svelte';
  import Attachments from '../../composer/Attachments.svelte';
  import { activePastes, restoreMessage, taggedImages, untaggedImages } from '../../composer/tags';

  /**
   * A user message. Top-level messages offer "Fork from this message" (spec §6.4);
   * very long pastes are clamped until expanded. Threadgarden's own note in a
   * moved chat (ruling R4) is labelled, so it doesn't read as the owner's words.
   * A message read from an away machine's copy has no images, only how many
   * it had (`imageCount`), which is said instead. Attachments a tag in the text
   * stands for get tiles; images without one (sent from a terminal, say) have nothing
   * else showing them, so they stay large. A top-level message says below it
   * when it was sent, as the turn's end line says when it finished; a history
   * message saved without a time says nothing. The time is never copied with
   * the text around it.
   */
  let {
    item,
    nested = false,
  }: {
    item: Extract<ChatItem, { kind: 'user' }> & { imageCount?: number };
    nested?: boolean;
  } = $props();

  const actions = chatActions();
  const LONG = 3000;
  let expanded = $state(false);
  const message = $derived(restoreMessage(item.text));
  const display = $derived(message.text);
  const pastes = $derived(activePastes(message.text, message.attachments));
  const tagged = $derived(
    Object.entries(taggedImages(display, item.images ?? [])).map(([n, image]) => ({
      number: Number(n),
      image,
    })),
  );
  const untagged = $derived(untaggedImages(display, item.images ?? []));
  const long = $derived(display.length > LONG);
  const fromThreadgarden = $derived(isThreadgardenNote(item.text));
  /** "6:04 AM" (with the day when it was not today); empty for nested or untimed messages. */
  const sentAt = $derived(nested || item.ts === undefined ? '' : finishedAt(item.ts));
  const forkLabel = $derived(
    actions.agentName === 'Codex'
      ? 'Fork through this completed turn (includes its reply)'
      : 'Fork from this message',
  );
</script>

{#if !nested && item.id === actions.coordinatorTaskId}
  <p class="text-muted-foreground mb-1 text-xs font-medium">Coordinator’s task</p>
{/if}
{#if fromThreadgarden && !item.text.startsWith('[Threadgarden] This chat moved') && !item.images?.length && !item.imageCount}
  <details class="text-muted-foreground text-xs">
    <summary class="hover:text-foreground cursor-pointer py-1"
      >Threadgarden handoff · View instructions</summary
    >
    <div class="border-l pl-3"><UserText text={item.text} images={item.images} /></div>
  </details>
{:else}
  <div class="group bg-muted/70 relative rounded-lg px-3 py-2 text-sm">
    {#if fromThreadgarden}
      <div class="text-muted-foreground mb-1 text-[0.6875rem] font-medium">
        Sent by Threadgarden
      </div>
    {/if}
    {#if item.text}
      <UserText
        text={item.text}
        images={item.images}
        limit={long && !expanded ? LONG : undefined}
      />
    {/if}
    {#if long}
      <button
        type="button"
        class="text-muted-foreground hover:text-foreground mt-1 text-xs underline-offset-2 hover:underline"
        aria-expanded={expanded}
        onclick={() => (expanded = !expanded)}
        >{expanded ? 'Show less' : `Show all ${display.length.toLocaleString()} characters`}</button
      >
    {/if}
    {#if tagged.length || pastes.length}
      <div class="mt-1.5">
        <Attachments
          images={tagged.map((t) => t.image)}
          numbers={tagged.map((t) => t.number)}
          {pastes}
          tabbable={false}
        />
      </div>
    {/if}
    {#if untagged.length > 0}
      <div class="mt-1.5 flex flex-wrap gap-1.5">
        {#each untagged as img, i (i)}
          <img
            src="data:{img.mediaType};base64,{img.data}"
            alt={img.number === undefined ? 'Attached image' : `Attached image ${img.number}`}
            decoding="async"
            loading="lazy"
            class="max-h-32 max-w-48 rounded border object-contain"
          />
        {/each}
      </div>
    {/if}
    {#if !item.images?.length && item.imageCount}
      <div class="text-muted-foreground mt-1 text-xs">{imageCountText(item.imageCount)}</div>
    {/if}
    {#if !nested && actions.fork && !fromThreadgarden && (actions.canFork?.(item.id) ?? true)}
      <button
        type="button"
        class="text-muted-foreground hover:text-foreground hover:bg-background absolute top-1.5 right-1.5 rounded p-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
        aria-label={forkLabel}
        title={forkLabel}
        onclick={() => actions.fork?.(item.id)}
      >
        <GitForkIcon class="size-4" aria-hidden="true" />
      </button>
    {/if}
  </div>
{/if}
{#if sentAt && item.ts !== undefined}
  <time
    class="text-muted-foreground mt-0.5 block text-right text-[0.6875rem] select-none"
    datetime={new Date(item.ts).toISOString()}
    title={fullTime(item.ts)}
    data-sent-at>{sentAt}</time
  >
{/if}
