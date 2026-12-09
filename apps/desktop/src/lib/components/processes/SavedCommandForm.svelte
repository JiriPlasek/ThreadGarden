<script lang="ts">
  import { PROCESS_NAME_MAX, SHELL_COMMAND_MAX } from '@threadgarden/protocol';
  import { onMount, untrack } from 'svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { cn } from '#lib/utils.js';

  /**
   * Adding or editing a saved command (spec "Saved commands"): a name and a
   * command line, run in the chat's folder. `onSave` answers why it wasn't
   * saved (a taken name), or null when it was. Esc cancels.
   */
  let {
    initial,
    onSave,
    onCancel,
  }: {
    initial?: { name: string; command: string };
    onSave: (c: { name: string; command: string }) => Promise<string | null>;
    onCancel: () => void;
  } = $props();

  // `initial` only seeds the fields: they are edited here from then on.
  let name = $state(untrack(() => initial?.name ?? ''));
  let command = $state(untrack(() => initial?.command ?? ''));
  let problem = $state<string | null>(null);
  let saving = $state(false);
  let nameField = $state<HTMLInputElement | null>(null);

  onMount(() => nameField?.focus());

  const submit = async (e: SubmitEvent): Promise<void> => {
    e.preventDefault();
    const c = { name: name.trim(), command: command.trim() };
    if (!c.name) {
      problem = 'Give the command a name.';
      return;
    }
    if (!c.command) {
      problem = 'Type the command to run.';
      return;
    }
    problem = null;
    saving = true;
    try {
      problem = await onSave(c);
    } finally {
      saving = false;
    }
  };

  const field =
    'border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-7 w-full rounded-md border bg-transparent px-2 text-xs outline-none focus-visible:ring-2';
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<form
  class="space-y-1.5 px-3 py-2"
  aria-label={initial ? `Edit ${initial.name}` : 'Add command'}
  onsubmit={submit}
  onkeydown={(e) => {
    if (e.key === 'Escape' && !e.defaultPrevented) {
      // Only the form goes, not the panel around it.
      e.preventDefault();
      onCancel();
    }
  }}
>
  <input
    bind:this={nameField}
    type="text"
    aria-label="Name"
    placeholder="Name"
    maxlength={PROCESS_NAME_MAX}
    bind:value={name}
    class={field}
    spellcheck="false"
    autocomplete="off"
  />
  <input
    type="text"
    aria-label="Command"
    placeholder="Command, e.g. docker compose up"
    maxlength={SHELL_COMMAND_MAX}
    bind:value={command}
    class={cn(field, 'font-mono')}
    spellcheck="false"
    autocomplete="off"
  />
  {#if problem}
    <p class="text-destructive text-xs" role="alert">{problem}</p>
  {/if}
  <div class="flex items-center justify-end gap-1.5">
    <Button type="button" size="xs" variant="ghost" onclick={onCancel}>Cancel</Button>
    <Button type="submit" size="xs" disabled={saving}>Save</Button>
  </div>
</form>
