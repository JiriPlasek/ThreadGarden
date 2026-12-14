<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import {
    CODEX_LOGIN_LIFETIME_MS,
    CodexChallengeSchema,
    type CodexAccount,
    type CodexChallenge,
  } from '@threadgarden/protocol';
  import { Button } from '#lib/components/ui/button/index.js';
  import { openExternal, copyText } from '#lib/native.js';
  import { quietly } from '#lib/state/api.js';
  import { useApp } from '#lib/state/context.js';
  import { machineLabel, type MachineEntry } from '#lib/state/machines.svelte.js';
  import { listedWindows, windowLabel } from '#lib/state/usage.svelte.js';
  import { percentText } from '#lib/format/usage.js';
  import { RequestError } from '#lib/service/client.js';

  let {
    machine,
    action = 'account',
  }: { machine: MachineEntry; action?: 'login' | 'logout' | 'account' } = $props();
  const { usageAccounts } = useApp();
  const name = $derived(machineLabel(machine));
  const client = $derived(machine.client);
  let reading = $state<CodexAccount>();
  let busy = $state(false);
  let error = $state('');
  let note = $state('');
  let key = $state('');
  let challenge = $state<CodexChallenge>();
  let mode = $state<'account' | 'login' | 'logout' | 'key'>('account');
  let disposed = false;
  let pollTimer: ReturnType<typeof setTimeout>;
  let expiryTimer: ReturnType<typeof setTimeout>;
  const account = $derived(reading?.account);
  const windows = $derived(
    listedWindows(
      usageAccounts.entries.find(
        (e) =>
          e.account?.runtime === 'codex' &&
          e.account.email === account?.email &&
          e.machines.some((m) => m.machineId === machine.id),
      )?.windows ?? [],
    ),
  );
  const clearChallenge = () => {
    clearTimeout(pollTimer);
    clearTimeout(expiryTimer);
    note = '';
    challenge = undefined;
  };
  const cancel = (attempt = challenge?.attempt) => {
    clearChallenge();
    if (attempt) quietly(client.request('codex.signInCancel', { attempt }));
  };
  const run = async (work: () => Promise<void>) => {
    busy = true;
    error = '';
    note = '';
    try {
      await work();
    } catch (e) {
      error =
        e instanceof RequestError
          ? e.message
          : 'Could not reach Codex. Check the connection and try again.';
    } finally {
      busy = false;
    }
  };
  const refresh = async () => {
    reading = await client.request('codex.account', {});
  };
  const done = async (signedIn: boolean) => {
    mode = 'account';
    reading = undefined;
    await refresh();
    note = signedIn
      ? account
        ? 'Signed in.'
        : 'No login found. Check the configured Codex data folder.'
      : account
        ? 'Codex still reports an account. Check its environment settings.'
        : 'Signed out.';
  };
  const cancelCurrent = () =>
    run(async () => {
      await client.request('codex.signInCancel', {});
      await refresh();
    });
  // A service restart or a later attempt can evict a completed result. An unchanged
  // account from before a replacement attempt does not prove that sign-in succeeded.
  const reconcile = (message: string) =>
    run(async () => {
      const previous = account;
      // A failed read leaves the old account, so the attempt's own message stands.
      await refresh().catch(() => {});
      if (
        account?.kind === 'login' &&
        (previous?.kind !== 'login' || previous.email !== account.email)
      ) {
        mode = 'account';
        note = 'Signed in.';
      } else error = message;
    });
  const expire = (attempt: string) => {
    if (disposed || challenge?.attempt !== attempt) return;
    clearChallenge();
    const message = 'Sign-in expired. Start again.';
    if (machine.status === 'on') void reconcile(message);
    else error = message;
  };
  const poll = (attempt: string, delay = 1500) => {
    pollTimer = setTimeout(async () => {
      if (disposed || challenge?.attempt !== attempt) return;
      try {
        const { status } = await client.request('codex.signInStatus', { attempt });
        if (disposed || challenge?.attempt !== attempt) return;
        note = '';
        if (status === 'pending') {
          poll(attempt);
          return;
        }
        clearChallenge();
        if (status === 'success') await run(() => done(true));
        else await reconcile('Sign-in failed or expired. Start again.');
      } catch (e) {
        if (disposed || challenge?.attempt !== attempt) return;
        if (e instanceof RequestError && (e.code === 'DISCONNECTED' || e.code === 'TIMEOUT')) {
          note = 'Waiting for the connection. Sign-in will be checked again.';
          poll(attempt, Math.min(delay * 2, 12000));
          return;
        }
        cancel();
        error = 'Could not check the sign-in. Refresh the account before trying again.';
      }
    }, delay);
  };
  const begin = (method: 'browser' | 'device') =>
    run(async () => {
      const deadline = Date.now() + CODEX_LOGIN_LIFETIME_MS;
      const result = await client.request('codex.signIn', { method });
      if (
        !CodexChallengeSchema.safeParse(result).success ||
        (method === 'device' && !result.code)
      ) {
        if (CodexChallengeSchema.shape.attempt.safeParse(result?.attempt).success)
          cancel(result.attempt);
        error = 'Codex returned an invalid sign-in link.';
        return;
      }
      if (disposed) {
        cancel(result.attempt);
        return;
      }
      challenge = result;
      // The poll itself can be waiting on a half-open connection at expiry.
      expiryTimer = setTimeout(() => expire(result.attempt), Math.max(0, deadline - Date.now()));
      poll(result.attempt);
    });
  const openLink = async () => {
    if (!challenge) return;
    if (!(await openExternal(challenge.url).catch(() => false)))
      error = 'Could not open the browser.';
  };
  const submit = () =>
    run(async () => {
      const apiKey = key.trim();
      key = '';
      await client.request('codex.signInKey', { apiKey });
      await done(true);
    });
  const logout = () =>
    run(async () => {
      await client.request('codex.signOut', {});
      await done(false);
    });
  $effect(() => {
    if (machine.status === 'on')
      untrack(() => {
        if (!challenge && !busy) void run(refresh);
      });
  });
  onMount(() => {
    mode = action;
    return () => {
      disposed = true;
      key = '';
      cancel();
    };
  });
</script>

<section class="grid min-w-0 gap-3 rounded-lg border p-4 text-sm" aria-label={`Codex on ${name}`}>
  <div class="grid gap-1">
    <strong class="break-words">{name} · Codex</strong>
    <p class="text-muted-foreground break-all" aria-live="polite">
      {#if account}
        {account.kind === 'login'
          ? account.email || 'ChatGPT'
          : account.kind === 'apiKey'
            ? 'API key'
            : 'External provider'}{account.plan ? ' · ' + account.plan : ''}
      {:else if reading}Signed out
      {:else if busy}Checking account…{/if}
    </p>
    {#if account?.kind === 'login'}
      {#each windows as w (w.key)}
        {#if w.utilization !== undefined}<p class="text-muted-foreground text-xs">
            {windowLabel(w)} · {percentText(w.utilization)} used
          </p>{/if}
      {:else}
        <p class="text-muted-foreground text-xs">No recent usage reading.</p>
      {/each}
    {/if}
  </div>
  {#if error}<p role="alert" class="text-destructive text-sm">{error}</p>{/if}
  {#if note}<p role="status">{note}</p>{/if}
  {#if challenge}
    {#if challenge.code}
      <p>Open the verification page and enter this code. Only use it to sign in on {name}.</p>
      <p class="break-all text-xs">{challenge.url}</p>
      <code class="text-center font-mono text-lg tracking-wide">{challenge.code}</code>
    {:else}
      <p>Finish signing in using the browser on {name}. Keep this panel open.</p>
    {/if}
    <div class="flex flex-wrap gap-2">
      <Button type="button" size="sm" onclick={() => void openLink()}>Open OpenAI</Button>
      {#if challenge.code}<Button
          type="button"
          size="sm"
          variant="outline"
          onclick={() => quietly(copyText(challenge!.code!))}>Copy code</Button
        >{/if}
      <Button type="button" size="sm" variant="ghost" onclick={() => cancel()}>Cancel</Button>
    </div>
  {:else if machine.status !== 'on'}
    <p>{name} is offline.</p>
  {:else if reading?.signingIn}
    <p>Another sign-in is in progress on {name}.</p>
    {#if machine.local}<Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        onclick={() => void cancelCurrent()}>Cancel current sign-in</Button
      >{/if}
  {:else if reading && account && mode === 'logout'}
    <p>
      Sign out of Codex on {name}? This affects the saved Codex login on this machine. Running chats
      pick up the change between turns.
    </p>
    <div class="flex gap-2">
      <Button
        type="button"
        size="sm"
        variant="destructive"
        disabled={busy}
        onclick={() => void logout()}>Sign out</Button
      >
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={busy}
        onclick={() => (mode = 'account')}>Cancel</Button
      >
    </div>
  {:else if reading && mode === 'key' && machine.local}
    <label class="grid gap-1"
      >OpenAI API key
      <input
        class="min-w-0 rounded-md border bg-transparent px-3 py-2"
        type="password"
        maxlength="4096"
        autocomplete="off"
        spellcheck="false"
        bind:value={key}
        disabled={busy}
      />
    </label>
    <p class="text-muted-foreground text-xs">
      Codex stores the key on {name}. API usage is billed separately.
    </p>
    <div class="flex gap-2">
      <Button type="button" size="sm" disabled={busy || !key.trim()} onclick={() => void submit()}
        >Save key</Button
      >
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={busy}
        onclick={() => {
          mode = 'login';
          key = '';
        }}>Cancel</Button
      >
    </div>
  {:else if reading && mode === 'login'}
    <p class="text-muted-foreground text-xs">
      Use the saved Codex data folder on {name}. Signing in replaces its current login. Device codes
      may need enabling in ChatGPT security settings.
    </p>
    <div class="flex flex-wrap gap-2">
      {#if machine.local}<Button
          type="button"
          size="sm"
          disabled={busy}
          onclick={() => void begin('browser')}>Sign in with ChatGPT</Button
        >{/if}
      <Button
        type="button"
        size="sm"
        variant={machine.local ? 'outline' : 'default'}
        disabled={busy}
        onclick={() => void begin('device')}>Use device code</Button
      >
      {#if machine.local}<Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onclick={() => (mode = 'key')}>Use API key</Button
        >{/if}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={busy}
        onclick={() => (mode = 'account')}>Back</Button
      >
    </div>
  {:else if reading}
    <div class="flex flex-wrap gap-2">
      <Button
        type="button"
        size="sm"
        disabled={busy}
        onclick={() => {
          note = '';
          mode = 'login';
        }}>Sign in</Button
      >
      {#if account}<Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onclick={() => {
            note = '';
            mode = 'logout';
          }}>Sign out…</Button
        >{/if}
    </div>
  {/if}
  {#if machine.status === 'on' && !challenge && (!reading || mode === 'account' || reading.signingIn || (mode === 'logout' && !account))}
    <Button
      type="button"
      size="sm"
      variant="ghost"
      class="justify-self-start"
      disabled={busy}
      onclick={() => void run(refresh)}>Refresh account</Button
    >
  {/if}
</section>
