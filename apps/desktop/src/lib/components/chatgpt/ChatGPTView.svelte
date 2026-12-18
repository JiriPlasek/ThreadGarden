<script lang="ts">
  import { Popover } from 'bits-ui';
  import InfoIcon from '@lucide/svelte/icons/info';
  import AppWindowIcon from '@lucide/svelte/icons/app-window';
  import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
  import MessageCircleIcon from '@lucide/svelte/icons/message-circle';
  import { chatgpt, isTauri } from '#lib/native.js';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { syncChatGPT } from './embed.js';
  import LocalHistory from './LocalHistory.svelte';

  const embedded = chatgpt.canEmbed();
  let failed = $state(false);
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

{#snippet keyCleanup()}
  {#if cleared}
    <p role="status" class="mt-2">No ChatGPT API key remains in Threadgarden’s credential store.</p>
  {:else}
    <p class="mt-2">
      If you saved an OpenAI API key here, you can remove the unused copy from this computer.
    </p>
    <Button size="sm" variant="link" class="px-0" onclick={() => (removing = true)}
      >Remove saved key</Button
    >
  {/if}
{/snippet}

<section
  class="flex min-h-0 flex-1 flex-col"
  class:overflow-y-auto={!embedded}
  aria-label="ChatGPT"
>
  {#if embedded}
    <div class="@container flex shrink-0 items-center justify-between gap-1 border-b px-2 py-1">
      <Popover.Root>
        <Popover.Trigger
          aria-label="ChatGPT sign-in"
          class="text-muted-foreground hover:bg-accent flex size-8 shrink-0 items-center justify-center gap-1 rounded-md text-xs @xs:w-auto @xs:px-2"
        >
          <InfoIcon class="size-4" aria-hidden="true" />
          <span class="hidden @xs:inline">ChatGPT sign-in</span>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="start"
            sideOffset={6}
            class="bg-popover text-popover-foreground ring-foreground/10 z-50 w-72 rounded-md p-3 text-sm shadow-md ring-1"
          >
            Sign in here to use your ChatGPT plan and history. Google, Microsoft and Apple sign-in
            work here too. Your browser has a separate sign-in. Other sites and new windows open
            there.
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <Button size="sm" variant="outline" aria-label="Open in browser" onclick={() => launch(true)}>
        <ExternalLinkIcon /><span class="hidden @3xs:inline">Open in browser</span>
      </Button>
    </div>
    {#if error}
      <p class="text-destructive px-2 text-sm" role="alert">{error}</p>
    {/if}
    {#if failed}
      <div class="m-auto p-4 text-center">
        <p role="alert" class="mb-2 text-sm">
          Could not display ChatGPT. Try again or open it in your browser.
        </p>
        <Button size="sm" onclick={() => (failed = false)}>Try again</Button>
      </div>
    {:else}
      <div
        class="min-h-0 flex-1"
        role="region"
        aria-label="ChatGPT website"
        use:syncChatGPT={() => (failed = true)}
      ></div>
    {/if}
    <details class="max-h-[40%] shrink-0 overflow-y-auto border-t">
      <summary
        class="text-muted-foreground bg-background sticky top-0 cursor-pointer truncate px-3 py-2 text-xs"
      >
        Local history and previous API setup
      </summary>
      <LocalHistory />
      {#if isTauri}
        <div class="text-muted-foreground border-t px-4 pb-3 text-xs">
          {@render keyCleanup()}
        </div>
      {/if}
    </details>
  {:else}
    <div
      class="mx-auto my-auto flex w-full max-w-lg flex-col items-center gap-3 px-5 py-10 text-center"
    >
      <MessageCircleIcon class="text-primary size-8" aria-hidden="true" />
      <h2 class="text-xl font-semibold">ChatGPT</h2>
      <p class="text-muted-foreground max-w-sm text-sm">
        Sign in at chatgpt.com to use your usual plan, chats and projects. Your ChatGPT limits
        apply. Threadgarden makes no API calls for these chats.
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
          The window has its own sign-in, with Google, Microsoft or Apple too. Signing in through
          your browser does not sign in the window. Other sites and new windows open in your
          browser.
        </p>
      {/if}
    </div>
    <LocalHistory />
    {#if isTauri}
      <details class="text-muted-foreground border-t px-4 py-3 text-xs">
        <summary class="cursor-pointer">Previous API setup</summary>
        {@render keyCleanup()}
      </details>
    {/if}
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
