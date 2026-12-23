<script lang="ts">
  import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
  import type { UsageWindow } from '@threadgarden/protocol';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { agoText, clockTime, percentText, resetText } from '#lib/format/usage.js';
  import { useApp } from '#lib/state/context.js';
  import { hasReset, listedWindows, windowLabel, windowStatus } from '#lib/state/usage.svelte.js';
  import { cn } from '#lib/utils.js';
  import ProviderIcon from '#lib/components/layout/ProviderIcon.svelte';
  import WeeklyGraph from '#lib/components/WeeklyGraph.svelte';
  import { elapsedShare } from '#lib/usage/pace.js';

  /**
   * v1.3 B "Usage" (spec §3): one card per account, with one bar per known
   * window (5-hour, weekly, weekly per model, extra usage with its spending;
   * not the bare overage status) with its use, when it resets and when
   * Threadgarden last saw it, plus the plan when known. A tick on each bar of
   * a window of known length marks how much of it has passed (use short of it:
   * under pace); the weekly bar also has its graph with predictions
   * (`WeeklyGraph`, usage-pace design). Opened from the bottom
   * bar's limits or "Usage" in Ctrl/Cmd+K; opening asks a running chat for a
   * fresh reading (the service never starts one for it).
   */
  const { usageAccounts } = useApp();

  let now = $state(Date.now());
  $effect(() => {
    if (!usageAccounts.dialogOpen) return;
    now = Date.now();
    const t = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(t);
  });

  const capital = (t: string): string => `${t[0]!.toUpperCase()}${t.slice(1)}`;
  const showRuntime = $derived(
    usageAccounts.entries.some((entry) => entry.account?.runtime === 'codex'),
  );

  /** What a section shows for one account entry. */
  const sections = $derived(
    usageAccounts.entries.map((e) => {
      const a = e.account;
      const subscription =
        a?.plan ?? e.machines.find((m) => m.state.subscriptionType)?.state.subscriptionType;
      const noLimits =
        (a !== undefined && a.kind !== 'login') ||
        e.machines.some((m) => m.state.rateLimitsAvailable === false);
      const first = e.machines[0]!.name;
      const email = a?.kind === 'login' ? a.email : undefined;
      const kindText = a?.kind === 'apiKey' ? 'API key' : a?.kind === 'provider' ? a.provider : '';
      const plan = !noLimits && subscription ? `${capital(subscription)} plan` : null;
      const codex = a?.runtime === 'codex';
      const provider = showRuntime ? (codex ? 'Codex' : 'Claude') : '';
      const name = email ?? first;
      const windows = listedWindows(e.windows);
      // Combine matching ages, but keep a stale reading beside its own meter.
      const ages = windows.map((w) => agoText(w.observedAt, now));
      const sharedAge = ages.every((age) => age === ages[0]) ? ages[0] : undefined;
      const asOf = e.asOf === undefined ? undefined : `as of ${clockTime(e.asOf)}`;
      return {
        key: e.key,
        codex,
        provider,
        name,
        title: provider ? `${provider} · ${name}` : name,
        detail: noLimits ? kindText : plan,
        weekly: windows.find(
          (w) => w.key === 'seven_day' && w.resetsAt !== undefined && !hasReset(w, now),
        ),
        // An email names the account; its machines then sit beside it.
        machines: email ? e.machines.map((m) => m.name).join(', ') : '',
        noLimits,
        updated: [asOf, sharedAge && `seen ${sharedAge}`].filter(Boolean).join(' · '),
        ages: sharedAge ? undefined : ages,
        windows,
        // A reading came, maybe of nothing listed (the overage status alone).
        read: e.windows.length > 0,
      };
    }),
  );
  const STATUS_TEXT: Record<NonNullable<UsageWindow['status']>, string> = {
    allowed: '',
    allowed_warning: 'Close to the limit',
    rejected: 'Limit reached',
  };

  /** Width of a window's bar: its use, full while refused, empty once it has reset. */
  const fill = (w: UsageWindow): number => {
    if (windowStatus(w, now) === 'rejected') return 100;
    if (hasReset(w, now)) return 0;
    return Math.min(100, Math.max(0, w.utilization ?? 0));
  };

  /** A bar's color: red while refused, amber at a warning or from 80 %, else the theme's. */
  const barColor = (status: UsageWindow['status'], pct: number): string =>
    status === 'rejected'
      ? 'var(--color-danger-500)'
      : status === 'allowed_warning' || pct >= 80
        ? 'var(--color-needs-you-500)'
        : 'var(--color-primary)';

  const credits = (w: UsageWindow): string | null => {
    const c = w.credits;
    if (!c) return null;
    if (c.enabled === false) return 'Not enabled';
    const unit = c.currency ? ` ${c.currency}` : '';
    if (c.used !== undefined && c.limit !== undefined) return `${c.used} of ${c.limit}${unit}`;
    if (c.used !== undefined) return `${c.used}${unit} used`;
    return null;
  };
</script>

<Dialog.Root
  open={usageAccounts.dialogOpen}
  onOpenChange={(open) => (usageAccounts.dialogOpen = open)}
>
  <Dialog.Content class="w-[calc(100%-2rem)] gap-4 p-5 pt-4 sm:max-w-3xl">
    {#snippet fixedHeader()}
      <Dialog.Header class="flex-row items-center justify-between pr-11">
        <Dialog.Title class="text-base font-semibold">Usage</Dialog.Title>
        <Dialog.Description class="sr-only">
          Your account usage limits, reported separately by Claude Code and Codex.
        </Dialog.Description>
        <span class="sr-only" role="status">
          {usageAccounts.refreshing ? 'Asking a running chat for the latest usage…' : ''}
        </span>
        <Button
          variant="outline"
          size="sm"
          class="text-xs"
          disabled={usageAccounts.refreshing}
          onclick={() => void usageAccounts.refresh()}
        >
          <RefreshCwIcon
            class={cn('size-3.5', usageAccounts.refreshing && 'motion-safe:animate-spin')}
            aria-hidden="true"
          />
          <!-- Said in words too: with reduced motion the icon doesn't spin. -->
          {usageAccounts.refreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </Dialog.Header>
    {/snippet}

    {#if sections.length === 0}
      <p class="text-muted-foreground text-sm" role="status">
        Nothing known yet. Usage shows up once a chat has run in Threadgarden.
      </p>
    {/if}

    {#each sections as section (section.key)}
      <section class="@container rounded-lg border" aria-label={section.title}>
        <div class="bg-muted/40 flex items-start gap-2 rounded-t-lg border-b px-4 py-3">
          <span class="flex h-5 items-center"
            ><ProviderIcon codex={section.codex} decorative /></span
          >
          <div class="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <div class="min-w-0 space-y-0.5 @max-lg:contents">
              <h3
                class="flex flex-wrap items-baseline gap-x-1 font-semibold wrap-anywhere @max-lg:w-full"
              >
                {#if section.provider}
                  <span>{section.provider}</span>
                  <span class="hidden @lg:inline">·</span>
                {/if}
                <span class={section.provider ? '@max-lg:order-last @max-lg:w-full' : ''}>
                  {section.name}
                </span>
                {#if section.detail}
                  <span class="text-muted-foreground text-xs font-normal">· {section.detail}</span>
                {/if}
              </h3>
              {#if section.machines}
                <p class="text-muted-foreground text-xs wrap-anywhere">{section.machines}</p>
              {/if}
            </div>
            {#if section.updated}
              <span class="text-muted-foreground text-xs">{section.updated}</span>
            {/if}
          </div>
        </div>
        {#if section.windows.length === 0}
          <p class="text-muted-foreground p-4 text-sm" role="status">
            {#if section.noLimits}
              Plan usage limits do not apply to this account (an API key or a cloud provider).
            {:else if section.read}
              No plan limits reported
            {:else}
              No reading yet
            {/if}
          </p>
        {:else}
          {@const weekly = section.weekly}
          <div
            class={cn(
              'grid grid-cols-1 gap-5 p-4',
              weekly && '@2xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]',
            )}
          >
            <ul class="flex flex-col gap-4" aria-label="Usage limits">
              {#each section.windows as w, i (w.key)}
                {@const status = windowStatus(w, now)}
                {@const pct = fill(w)}
                {@const extra = credits(w)}
                {@const reset = hasReset(w, now)}
                {@const share = elapsedShare(w, now)}
                {@const tone = barColor(status, pct)}
                <li class="flex flex-col gap-1">
                  <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
                    <span class="mr-auto font-medium wrap-anywhere">{windowLabel(w)}</span>
                    {#if status && STATUS_TEXT[status]}
                      <span
                        class={cn(
                          'text-xs font-medium',
                          status === 'rejected'
                            ? 'text-danger-700 dark:text-danger-400'
                            : 'text-needs-you-700 dark:text-needs-you-400',
                        )}>{STATUS_TEXT[status]}</span
                      >
                    {/if}
                    {#if w.utilization !== undefined && !reset}
                      <span class="text-sm font-semibold tabular-nums"
                        >{percentText(w.utilization)}</span
                      >
                    {/if}
                  </div>
                  <!-- The tick sits outside the bar's overflow, a little taller than it. -->
                  <div class="relative">
                    <div
                      class="bg-foreground/10 h-1.5 overflow-hidden rounded-full"
                      role="meter"
                      aria-label="{windowLabel(w)} used"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(pct)}
                      aria-valuetext={share === undefined
                        ? undefined
                        : `${Math.round(pct)}% used, ${Math.round(share * 100)}% of the window passed`}
                    >
                      <div
                        class="h-full rounded-full"
                        style:width="{pct}%"
                        style:background={tone}
                      ></div>
                    </div>
                    {#if share !== undefined}
                      <span
                        class="bg-foreground/70 ring-background absolute -top-0.5 h-2.5 w-0.5 -translate-x-1/2 rounded-full ring-1"
                        style:left="{share * 100}%"
                        title="{Math.round(share * 100)}% of the window has passed"
                        aria-hidden="true"
                        data-time-tick
                      ></span>
                    {/if}
                  </div>
                  <div class="text-muted-foreground flex flex-wrap justify-between gap-x-2 text-xs">
                    {#if extra}<span>{extra}</span>{/if}
                    {#if w.resetsAt !== undefined}
                      <span>{resetText(w.resetsAt, now)}</span>
                    {:else if reset}
                      <span>has reset</span>
                    {/if}
                    {#if section.ages}<span>seen {section.ages[i]}</span>{/if}
                  </div>
                </li>
              {/each}
            </ul>
            {#if weekly}
              <div
                class="min-w-0 space-y-2 border-t pt-4 @2xl:border-t-0 @2xl:border-l @2xl:pt-0 @2xl:pl-5"
              >
                <h4 class="font-medium">Weekly usage</h4>
                <WeeklyGraph
                  window={weekly}
                  {now}
                  color={barColor(windowStatus(weekly, now), fill(weekly))}
                />
              </div>
            {/if}
          </div>
        {/if}
      </section>
    {/each}
  </Dialog.Content>
</Dialog.Root>
