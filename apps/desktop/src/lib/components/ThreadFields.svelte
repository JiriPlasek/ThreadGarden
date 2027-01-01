<script lang="ts">
  import type { Settings } from '@threadgarden/protocol';
  import { checkClass, fieldClass } from '#lib/settings/classes.js';

  type Values = Pick<Settings, 'chatThreads' | 'chatThreadsAtOnce'>;
  let {
    value,
    disabled = false,
    onChange,
  }: {
    value: Values;
    disabled?: boolean;
    onChange: (patch: Partial<Values>) => void;
  } = $props();

  const id = $props.id();
</script>

<fieldset class="grid min-w-0 gap-1" {disabled}>
  <label class={checkClass}>
    <input
      type="checkbox"
      aria-describedby={id}
      checked={value.chatThreads}
      onchange={(e) => onChange({ chatThreads: e.currentTarget.checked })}
    /> Threads (experimental)
  </label>
  <p {id} class="text-muted-foreground pl-6 text-xs">
    Ask Claude or Codex to split work into threads. Each approved thread has its own chat, Git
    branch and worktree. Each counts towards usage. The repository needs a commit. Older Codex chats
    may need a fresh chat. Turning this off keeps existing threads.
  </p>
  <label class="flex flex-wrap items-center gap-2 pl-6 text-sm">
    Working at once per coordinator
    <select
      class="{fieldClass} max-w-16"
      value={value.chatThreadsAtOnce}
      onchange={(e) => onChange({ chatThreadsAtOnce: Number(e.currentTarget.value) })}
    >
      {#each [1, 2, 3, 4, 5, 6] as n (n)}
        <option value={n}>{n}</option>
      {/each}
    </select>
  </label>
  <p class="text-muted-foreground pl-6 text-xs">A thread waiting for you keeps its place.</p>
</fieldset>
