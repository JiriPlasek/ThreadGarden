<script lang="ts">
  import { type ImageRef } from '@threadgarden/protocol';
  import AttachmentBadge from '../../composer/AttachmentBadge.svelte';
  import { everyTag, restoreMessage, taggedImages } from '../../composer/tags';
  let {
    text,
    images = [],
    limit,
  }: { text: string; images?: ImageRef[]; limit?: number } = $props();
  const message = $derived(restoreMessage(text));
  const mapped = $derived(taggedImages(message.text, images));
  const display = $derived(message.text);
  const shown = $derived(limit === undefined ? display : display.slice(0, limit));
  /** Images, pastes and Add to chat's snippets show as their badges, the text on hover. */
  const parts = $derived.by(() => {
    let start = 0;
    const out = [];
    for (const tag of everyTag(shown, message.attachments)) {
      const image = tag.kind === 'image' ? mapped[tag.number] : undefined;
      const paste = tag.kind === 'paste' ? message.attachments.pastes[tag.number] : undefined;
      const snippet = tag.id ? message.attachments.snippets?.[tag.id] : undefined;
      if (!image && !paste && !snippet) continue;
      out.push({
        before: shown.slice(start, tag.start),
        tag,
        image,
        text: (paste ?? snippet)?.text,
      });
      start = tag.end;
    }
    return { tags: out, tail: shown.slice(start) };
  });
</script>

<div class="pr-6 break-words whitespace-pre-wrap">
  {#each parts.tags as part (part.tag.start)}{part.before}<AttachmentBadge
      label={part.tag.label}
      image={part.image}
      text={part.text}
    />{/each}{parts.tail}{#if shown.length < display.length}…{/if}
</div>
