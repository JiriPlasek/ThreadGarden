<script lang="ts">
  import { onDestroy } from 'svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { listMicrophones, openMicrophone } from '#lib/components/composer/recording.js';
  import { fieldClass, panelHeadingClass } from '#lib/settings/classes.js';
  import { isPhone } from '#lib/native.js';
  import { voiceLanguages } from '#lib/voice.svelte.js';

  /**
   * Settings → Voice: dictation's microphone and language on this device
   * (`voice.svelte.ts`), saved with Save like the rest. The test shows the
   * chosen microphone's level live, and only while this page shows.
   */
  let {
    microphone = $bindable(),
    language = $bindable(),
    active,
  }: {
    microphone: string | null;
    language: string;
    /** This page shows in an open Settings: a test running elsewhere stops. */
    active: boolean;
  } = $props();

  const languages = voiceLanguages();
  let microphones = $state<{ id: string; label: string }[] | null>(null);
  /** The webview may not use a microphone yet: names (or the whole list) are hidden. */
  let locked = $state(false);
  let testing = $state(false);
  let level = $state(0);
  let testError = $state<string | null>(null);
  let stopTest: (() => void) | null = null;
  // Each test start has its own number: one superseded while its microphone opens closes it.
  let run = 0;

  // Only the latest refresh counts: one started earlier may finish later.
  let listing = 0;
  const refresh = async (): Promise<void> => {
    const mine = ++listing;
    let found: Awaited<ReturnType<typeof listMicrophones>>;
    try {
      found = await listMicrophones();
    } catch {
      found = { microphones: [], locked: false };
    }
    if (mine !== listing) return;
    microphones = found.microphones;
    locked = found.locked;
  };
  // A locked list can't tell whether the chosen microphone is there.
  const missing = $derived(
    microphone !== null &&
      microphones !== null &&
      !locked &&
      !microphones.some((m) => m.id === microphone),
  );

  $effect(() => {
    if (!active) return;
    void refresh();
    const devices = navigator.mediaDevices;
    devices?.addEventListener?.('devicechange', refresh);
    return () => devices?.removeEventListener?.('devicechange', refresh);
  });

  const stop = (): void => {
    run++;
    stopTest?.();
    stopTest = null;
    testing = false;
    level = 0;
  };

  const start = async (): Promise<void> => {
    stop();
    const mine = run;
    testError = null;
    testing = true;
    let stream: MediaStream;
    try {
      stream = await openMicrophone(microphone);
    } catch {
      if (mine !== run) return;
      testing = false;
      testError = 'Could not open the microphone. Check that it is connected and allowed.';
      return;
    }
    // Stopped or started again while the microphone was opening.
    if (mine !== run) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    let opened: AudioContext | undefined;
    let analyser: AnalyserNode;
    try {
      opened = new AudioContext();
      analyser = opened.createAnalyser();
      analyser.fftSize = 1024;
      opened.createMediaStreamSource(stream).connect(analyser);
    } catch {
      void opened?.close();
      stream.getTracks().forEach((t) => t.stop());
      testing = false;
      testError = 'Could not measure the microphone in this window.';
      return;
    }
    const context = opened;
    const samples = new Float32Array(analyser.fftSize);
    let frame = 0;
    const tick = (): void => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += s * s;
      // Speech sits far below full scale: the square root of the RMS spreads it across the bar.
      level = Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length)) * 1.6);
      frame = requestAnimationFrame(tick);
    };
    tick();
    stopTest = () => {
      cancelAnimationFrame(frame);
      stream.getTracks().forEach((t) => t.stop());
      void context.close();
    };
    // Names show once the webview may use a microphone.
    void refresh();
  };

  // A test follows the microphone chosen, and ends when the page hides.
  let tested: string | null = null;
  $effect(() => {
    const chosen = microphone;
    if (!active) {
      stop();
      return;
    }
    if (testing && chosen !== tested) {
      tested = chosen;
      void start();
    }
  });
  onDestroy(stop);

  const toggle = (): void => {
    if (testing) stop();
    else {
      tested = microphone;
      void start();
    }
  };
</script>

<!-- On the phone, leaving the app ends the test (the dialog asking for the microphone, before it, doesn't). -->
<svelte:document
  onvisibilitychange={() => {
    if (isPhone && document.hidden && stopTest) stop();
  }}
/>

<section class="grid gap-4" aria-labelledby="settings-voice">
  <h3 id="settings-voice" class={panelHeadingClass}>Voice</h3>

  <div class="grid gap-1">
    <label for="settings-microphone" class="text-sm">Microphone</label>
    <select
      id="settings-microphone"
      class={fieldClass}
      aria-describedby="settings-microphone-hint"
      bind:value={() => microphone ?? '', (id) => (microphone = id || null)}
    >
      <option value="">System default</option>
      {#each microphones ?? [] as m, i (m.id)}
        <option value={m.id}>{m.label || `Microphone ${i + 1}`}</option>
      {/each}
      {#if missing}
        <option value={microphone}>Not connected (the default is used)</option>
      {/if}
    </select>
    <p id="settings-microphone-hint" class="text-muted-foreground text-xs">
      What dictation records from on this {isPhone ? 'phone' : 'computer'}.{locked
        ? ' Names show after a test lets Threadgarden use the microphone.'
        : ''}
    </p>
  </div>

  <div class="grid gap-1.5">
    <div class="flex items-center gap-3">
      <Button variant="outline" size="sm" onclick={toggle}>
        {testing ? 'Stop test' : 'Test microphone'}
      </Button>
      <div
        role="meter"
        aria-label="Microphone level"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(level * 100)}
        class="bg-muted h-2 min-w-0 flex-1 overflow-hidden rounded-full"
      >
        <div
          class="bg-primary h-full rounded-full transition-[width] duration-75"
          style:width="{Math.round(level * 100)}%"
        ></div>
      </div>
    </div>
    {#if testError}
      <p class="text-destructive text-xs" role="alert">{testError}</p>
    {:else}
      <p class="text-muted-foreground text-xs">
        Speak while the test runs: the bar moves when the microphone hears you.
      </p>
    {/if}
  </div>

  <div class="grid gap-1">
    <label for="settings-dictation-language" class="text-sm">Language</label>
    <select
      id="settings-dictation-language"
      class={fieldClass}
      aria-describedby="settings-dictation-language-hint"
      bind:value={language}
    >
      <option value="auto">Detect automatically</option>
      {#each languages as l (l.code)}
        <option value={l.code}>{l.name}</option>
      {/each}
    </select>
    <p id="settings-dictation-language-hint" class="text-muted-foreground text-xs">
      The language you speak. Choosing it helps short messages, which are easy to mistake for
      another language.
    </p>
  </div>
</section>
