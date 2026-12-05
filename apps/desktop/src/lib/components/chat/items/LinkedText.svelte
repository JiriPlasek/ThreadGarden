<script lang="ts">
  import { findFileRefs, refLabel, type FileRef } from '#lib/files/links.js';
  import { chatFiles } from '../files-context';

  /**
   * Plain text (a tool's output) with the paths of the chat's files in it as
   * links that open them (Claude in Threadgarden). Outside a chat with files,
   * just the text. A file that isn't there says so below.
   */
  let { text }: { text: string } = $props();

  const files = chatFiles();
  type Part = { text: string; ref?: FileRef };
  const parts = $derived.by((): Part[] => {
    if (!files?.available) return [{ text }];
    const out: Part[] = [];
    let at = 0;
    for (const r of findFileRefs(text, files.cwd)) {
      out.push({ text: text.slice(at, r.start) }, { text: text.slice(r.start, r.end), ref: r.ref });
      at = r.end;
    }
    out.push({ text: text.slice(at) });
    return out;
  });
  let note = $state<string | null>(null);

  const open = async (e: MouseEvent, ref: FileRef): Promise<void> => {
    e.preventDefault();
    e.stopPropagation();
    if (!files) return;
    note = null;
    note = await files.open({ kind: 'file', ...ref });
  };
</script>

{#each parts as part, i (i)}{#if part.ref}{@const ref = part.ref}<a
      href="#{refLabel(ref)}"
      class="file-link"
      onclick={(e) => void open(e, ref)}
      onauxclick={(e) => {
        // No mouse button ever navigates the webview (R23); a middle click opens too.
        e.preventDefault();
        if (e.button === 1) void open(e, ref);
      }}>{part.text}</a
    >{:else}{part.text}{/if}{/each}{#if note}<span class="block pt-1 font-sans italic" role="status"
    >{note}</span
  >{/if}
