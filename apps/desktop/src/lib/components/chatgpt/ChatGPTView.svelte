<script lang="ts">
  import AppWindowIcon from '@lucide/svelte/icons/app-window';
  import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
  import MessageCircleIcon from '@lucide/svelte/icons/message-circle';
  import { chatgpt, isTauri } from '#lib/native.js';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import LocalHistory from './LocalHistory.svelte';

  let opening = $state(false);
  let error = $state('');
  let removing = $state(false);
  let cleared = $state(false);

  const launch = async (browser: boolean) => {
    error = '';
    if (!browser) opening = true;
    try {
      if (browser) await chatgpt.openBrowser();
      else await chatgpt.openWindow();
    } catch {
      error = browser
        ? 'Could not open your browser. Go to https://chatgpt.com/ directly.'
        : 'Could not open the ChatGPT window. Try opening it in your browser.';
    } finally {
      if (!browser) opening = false;
    }
  };
</script>

<section class="flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label="ChatGPT">
  <div
    class="mx-auto my-auto flex w-full max-w-lg flex-col items-center gap-3 px-5 py-10 text-center"
  >
    <MessageCircleIcon class="text-primary size-8" aria-hidden="true" />
    <h2 class="text-xl font-semibold">ChatGPT</h2>
    <p class="text-muted-foreground max-w-sm text-sm">
      Sign in at chatgpt.com to use your usual plan, chats and projects. Your ChatGPT limits apply.
      Threadgarden makes no API calls for these chats.
    </p>
    <div class="mt-2 flex flex-wrap justify-center gap-2">
      {#if isTauri}
        <Button disabled={opening} onclick={() => launch(false)}>
          <AppWindowIcon />{opening ? 'Opening…' : 'Open ChatGPT window'}
        </Button>
      {/if}
      <Button variant={isTauri ? 'outline' : 'default'} onclick={() => launch(true)}>
        <ExternalLinkIcon />Open in browser
      </Button>
    </div>
    {#if error}
      <p class="text-destructive text-sm" role="alert">{error}</p>
    {/if}
    {#if isTauri}
      <p class="text-muted-foreground max-w-sm text-xs">
        The window has its own sign-in, with Google, Microsoft or Apple too. Signing in through your
        browser does not sign in the window. Other sites and new windows open in your browser.
      </p>
    {/if}
  </div>
  <LocalHistory />
  {#if isTauri}
    <details class="text-muted-foreground border-t px-4 py-3 text-xs">
      <summary class="cursor-pointer">Previous API setup</summary>
      {#if cleared}
        <p role="status" class="mt-2">
          No ChatGPT API key remains in Threadgarden’s credential store.
        </p>
      {:else}
        <p class="mt-2">
          If you saved an OpenAI API key here, you can remove the unused copy from this computer.
        </p>
        <Button size="sm" variant="link" class="px-0" onclick={() => (removing = true)}
          >Remove saved key</Button
        >
      {/if}
    </details>
  {/if}
</section>
<ConfirmDialog
  bind:open={removing}
  title="Remove the saved API key?"
  description="This removes the old ChatGPT key from this computer. Your OpenAI account, Codex sign-in and local history are unchanged."
  confirmLabel="Remove key"
  destructive
  onConfirm={async () => {
    await chatgpt.clearKey();
    cleared = true;
  }}
/>
