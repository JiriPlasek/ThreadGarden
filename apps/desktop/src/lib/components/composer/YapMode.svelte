<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { Params } from '@threadgarden/protocol';
  import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
  import MinusIcon from '@lucide/svelte/icons/minus';
  import Maximize2Icon from '@lucide/svelte/icons/maximize-2';
  import SaveIcon from '@lucide/svelte/icons/save';
  import { elapsed } from '#lib/components/chat/format.js';
  import ToolStatus from '#lib/components/chat/items/ToolStatus.svelte';
  import AssistantText from '#lib/components/chat/items/AssistantText.svelte';
  import type { YapSession } from '#lib/state/yap.svelte.js';
  import { phoneNav } from '#lib/state/phone-nav.svelte.js';
  import AudioLinesIcon from '@lucide/svelte/icons/audio-lines';
  import SquareIcon from '@lucide/svelte/icons/square';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { copyText, dictation, isPhone } from '#lib/native.js';
  import { modelLabel } from '#lib/format/model.js';
  import { defaultRow, isCodexModel, pickerRows } from '#lib/runtime.js';
  import { useApp } from '#lib/state/context.js';
  import { machineNameOf } from '#lib/state/machines.svelte.js';
  import { newChatDraftKey, type ModelChoice } from '#lib/state/interaction.svelte.js';
  import { claimMic, releaseMic } from './mic-lock';
  import {
    acknowledgeModelReady,
    cancelModelDownload,
    downloadCancelled,
    modelDownload,
    startModelDownload,
  } from './model-download.svelte';
  import { listen } from './yap-listen';

  let { session }: { session: YapSession } = $props();
  const { scope, cwd, draftKey, sessionId, codex } = untrack(() => session.origin);
  const { initialModel } = untrack(() => session);
  const { machines, interaction, tabs, scopes } = useApp();
  const remote = scope !== scopes.local();
  const attached = $derived(scopes.get(scope.machineId) === scope);
  // Creating a project or cloning needs the visible New chat controls, including Cancel.
  const creatingProject = !sessionId && draftKey !== newChatDraftKey(cwd);
  const canSend = $derived(
    !creatingProject && attached && !session.minimized && session.target?.canSend === true,
  );
  const canInsert = $derived(attached && !session.minimized && session.target?.available === true);

  type Format = Params<'chat.yap'>['format'];
  type Phase =
    'starting' | 'download' | 'recording' | 'draining' | 'formatting' | 'review' | 'sending';
  const key =
    'threadgarden.yap.' + JSON.stringify([scope.machineId, draftKey, cwd, sessionId, codex]);
  const agent = codex ? 'Codex' : 'Claude';
  const machine = $derived(machineNameOf(machines, scope.machineId));
  let phase = $state<Phase>('starting');
  let format = $state<Format>('notes');
  let autoSend = $state(false);
  let rows = $state.raw<ModelChoice[]>([]);
  const preferred = isCodexModel(initialModel) === codex ? initialModel : undefined;
  let model = $state(preferred || (codex ? 'codex:default' : 'default'));
  let transcript = $state('');
  let outputs = $state({ notes: '', prompt: '' });
  const result = $derived(outputs[format]);
  const hasText = $derived(!!(transcript || outputs.notes || outputs.prompt));
  let showRaw = $state(true);
  let copied = $state(false);
  let saved = $state(true);
  let error = $state('');
  let downloadSize = $state(0);
  let seconds = $state(0);
  let confirmDiscard = $state(false);
  let mic: AbortController | undefined;
  let finish: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let destroyed = false;
  let formatOnStop = false;
  let sendOnStop = false;
  let completed = $state(0);
  let total = $state(0);
  let waiting = $state(0);
  let preview = $state(true);
  let exporting = $state(false);
  let exported = $state<{ path: string; format: Format; content: string } | null>(null);
  const file = $derived(
    exported?.format === format && exported.content === result ? exported.path : '',
  );
  const formatting = $derived(phase === 'formatting');
  const processing = $derived(phase === 'draining' || formatting || phase === 'sending');
  const modelName = $derived(modelLabel(rows.find((m) => m.value === model)?.displayName || model));
  const status = $derived(
    {
      starting: 'Starting microphone',
      download: 'Speech model required',
      recording: 'Recording',
      draining: 'Finishing transcript',
      formatting: format === 'notes' ? 'Writing notes' : 'Writing prompt',
      sending: 'Sending prompt',
      review: error
        ? 'Needs attention'
        : showRaw
          ? 'Review transcript'
          : format === 'notes'
            ? 'Notes ready'
            : 'Prompt ready',
    }[phase],
  );
  $effect(() => {
    if (!processing) return;
    void phase;
    const began = Date.now();
    waiting = 0;
    const clock = setInterval(() => {
      waiting = Math.floor((Date.now() - began) / 1000);
    }, 1000);
    return () => clearInterval(clock);
  });
  const minimize = () => {
    autoSend = sendOnStop = false;
    session.minimized = true;
  };
  const onClose = () => {
    if (interaction.yap !== session) return;
    if (!saved && hasText) minimize();
    else interaction.yap = null;
  };
  const restoreWindow = () => {
    if (attached && sessionId) {
      tabs.openTab({ machineId: scope.machineId, sessionId });
      if (isPhone) phoneNav.go('chat');
    } else if (
      attached &&
      !sessionId &&
      session.form !== interaction.newChat &&
      !creatingProject &&
      !interaction.newChat.open
    ) {
      interaction.openNewChat(cwd, scope.machineId, codex ? 'codex' : 'claude');
      session.form = interaction.newChat;
    }
    session.minimized = false;
  };
  const exportMarkdown = async () => {
    if (exporting || !attached || !result.trim()) return;
    const content = result;
    const kind = format;
    exporting = true;
    error = '';
    try {
      const { path } = await scope.api.request('chat.yapSave', {
        cwd,
        ...(sessionId ? { sessionId } : {}),
        content,
      });
      exported = { path, content, format: kind };
    } catch (e) {
      error =
        !remote && (e as { code?: string })?.code === 'METHOD_NOT_FOUND'
          ? 'Restart the Threadgarden service on this machine to save Markdown files.'
          : e instanceof Error
            ? e.message
            : String(e);
    } finally {
      exporting = false;
    }
  };
  const review = $derived(phase === 'review');
  const recording = $derived(phase === 'recording');
  const value = $derived((showRaw ? transcript : result).trim());
  const action = $derived(format === 'notes' ? 'Make notes' : 'Create prompt');
  const time = $derived(Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'));

  const loadModels = async () => {
    try {
      const models = await scope.api.request('chat.models', sessionId ? { sessionId } : { cwd });
      rows = pickerRows(models.filter((m) => isCodexModel(m.value) === codex));
      if (
        !preferred &&
        (phase === 'starting' ||
          phase === 'recording' ||
          phase === 'download' ||
          phase === 'review')
      )
        model = defaultRow(rows)?.value ?? model;
    } catch {
      // The selected chat model is still usable after reconnecting.
    }
  };

  // A reload or a remounted composer can recover completed segments. Never store audio or send consent.
  const save = () => {
    try {
      if (hasText) sessionStorage.setItem(key, JSON.stringify({ transcript, ...outputs, format }));
      else sessionStorage.removeItem(key);
      saved = true;
    } catch {
      // A full or disabled store must not interrupt recording.
      saved = false;
    }
  };
  const clear = () => {
    transcript = '';
    outputs = { notes: '', prompt: '' };
    save();
    if (!destroyed) onClose();
  };
  const restore = () => {
    try {
      const data = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Record<
        string,
        unknown
      > | null;
      if (
        !data ||
        typeof data.transcript !== 'string' ||
        typeof data.notes !== 'string' ||
        typeof data.prompt !== 'string'
      )
        return false;
      transcript = data.transcript;
      outputs = { notes: data.notes, prompt: data.prompt };
      format = data.format === 'prompt' ? 'prompt' : 'notes';
      showRaw = !result;
      preview = format === 'notes';
      return hasText;
    } catch {
      return false;
    }
  };
  const send = async () => {
    if (
      destroyed ||
      !session.target ||
      !canSend ||
      !value ||
      document.hidden ||
      /^[!/@]/.test(value)
    ) {
      error = 'Review the prompt and insert it into the draft to send it yourself.';
      return;
    }
    phase = 'sending';
    try {
      if (await session.target.send(value)) {
        clear();
        return;
      }
      error = 'The prompt was not sent. Insert it into the draft to try again.';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    phase = 'review';
  };
  // Stopping the wait leaves the transcript in memory. An outstanding reply
  // must never replace a newer result or send a prompt after cancellation.
  let generation = 0;
  const stopWaiting = () => {
    generation++;
    sendOnStop = false;
    showRaw = true;
    phase = 'review';
  };
  const generate = async () => {
    if (!attached || !transcript.trim() || destroyed || document.hidden) {
      sendOnStop = false;
      return;
    }
    error = '';
    copied = false;
    const request = ++generation;
    phase = 'formatting';
    try {
      const response = await scope.api.request('chat.yap', {
        cwd,
        ...(sessionId ? { sessionId } : {}),
        model,
        format,
        transcript,
      });
      if (destroyed || request !== generation) return;
      if (!attached) {
        phase = 'review';
        return;
      }
      outputs[format] = response.text;
      preview = format === 'notes';
      showRaw = false;
      save();
      phase = 'review';
      if (sendOnStop && format === 'prompt') await send();
    } catch (e) {
      if (destroyed || request !== generation) return;
      error = e instanceof Error ? e.message : String(e);
      phase = 'review';
    } finally {
      if (request === generation) sendOnStop = false;
    }
  };
  const stop = (generateAfter: boolean) => {
    formatOnStop = generateAfter;
    sendOnStop = generateAfter && format === 'prompt' && autoSend && canSend;
    if (finish) {
      phase = 'draining';
      finish();
      finish = undefined;
    }
  };
  const release = () => {
    clearInterval(timer);
    if (mic) {
      dictation.keepScreenOn(false);
      releaseMic(mic);
      mic = undefined;
    }
    finish = undefined;
  };
  const start = async () => {
    error = '';
    seconds = completed = total = 0;
    phase = 'starting';
    formatOnStop = sendOnStop = autoSend = false;
    mic = claimMic();
    if (!mic) {
      error = 'Finish dictation in the other chat first.';
      phase = 'review';
      return;
    }
    const { signal } = mic;
    try {
      const check = await dictation.check();
      if (signal.aborted) return;
      if (check.state === 'unavailable') throw new Error(check.message);
      if (check.state === 'needs-model') {
        downloadSize = Math.round(check.bytes / 1_048_576);
        phase = 'download';
        return;
      }
      await listen(
        signal,
        (done) => {
          finish = done;
          phase = 'recording';
          const started = Date.now();
          dictation.keepScreenOn(true);
          timer = setInterval(() => {
            seconds = Math.floor((Date.now() - started) / 1000);
            if (seconds >= 90 * 60 || document.hidden) stop(false);
          }, 1000);
        },
        () => {
          clearInterval(timer);
          if (!signal.aborted) {
            phase = 'draining';
            dictation.keepScreenOn(false);
          }
        },
        (text) => {
          transcript += (transcript ? '\n' : '') + text;
          save();
        },
        (done, count) => {
          completed = done;
          total = count;
        },
      );
      if (signal.aborted) return;
      if (!transcript)
        throw new Error('No speech detected. Check your microphone in Settings → Voice.');
    } catch (e) {
      if (signal.aborted) return;
      error =
        e instanceof DOMException
          ? 'Check your microphone and its permissions.'
          : e instanceof Error
            ? e.message
            : String(e);
      formatOnStop = sendOnStop = false;
    } finally {
      release();
    }
    phase = 'review';
    if (formatOnStop) await generate();
  };
  const download = async () => {
    try {
      await startModelDownload();
      if (destroyed || downloadCancelled() || document.hidden || !attached) return;
      acknowledgeModelReady();
      await start();
    } catch (e) {
      if (String(e) !== 'cancelled') error = String(e);
    }
  };
  const interrupt = () => {
    sendOnStop = formatOnStop = autoSend = false;
    if (recording) stop(false);
  };
  $effect(() => {
    if (!canSend) sendOnStop = autoSend = false;
  });
  onMount(() => {
    void loadModels();
    if (restore()) phase = 'review';
    else void start();
    return () => {
      destroyed = true;
      mic?.abort();
      release();
    };
  });
</script>

<svelte:document
  onvisibilitychange={() => {
    if (document.hidden) interrupt();
  }}
/>

{#snippet progress(label: string, done: number, count: number)}
  <div
    class="bg-muted h-1.5 overflow-hidden rounded-full"
    role="progressbar"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={count}
    aria-valuenow={done}
  >
    <div
      class="bg-primary h-full rounded-full transition-[width]"
      style:width="{Math.min(100, (100 * done) / count)}%"
    ></div>
  </div>
{/snippet}

{#if session.minimized}
  <div
    class="bg-muted/60 flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs"
    data-yap-indicator
  >
    <button
      type="button"
      class="hover:bg-muted flex min-w-0 flex-1 items-center gap-2 rounded-md p-1.5 text-left"
      aria-label="Restore Yap mode · {status} · {machine} · {cwd}"
      title="{machine} · {cwd}"
      onclick={restoreWindow}
    >
      {#if processing}
        <LoaderCircleIcon class="size-4 shrink-0 animate-spin" aria-hidden="true" />
      {:else}
        <AudioLinesIcon
          class="size-4 shrink-0 {recording ? 'text-destructive' : ''}"
          aria-hidden="true"
        />
      {/if}
      <span class="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3">
        <span class="flex shrink-0 items-center gap-2">
          <span class="font-medium">Yap mode</span>
          <span class="tabular-nums"
            >{status}{recording
              ? ' ' + time
              : processing && waiting
                ? ' · ' + elapsed(waiting * 1000)
                : ''}</span
          >
        </span>
        <span class="text-muted-foreground flex min-w-0 items-center gap-1">
          <span class="max-w-32 shrink-0 truncate">{machine} ·</span>
          <span class="min-w-0 truncate" dir="rtl"><bdi dir="ltr">{cwd}</bdi></span>
        </span>
      </span>
      <Maximize2Icon class="ml-auto size-3.5 shrink-0" aria-hidden="true" />
    </button>
    {#if recording}
      <Button
        size="sm"
        variant="outline"
        aria-label="Stop recording"
        title="Stop and review transcript"
        onclick={() => {
          stop(false);
          restoreWindow();
        }}
      >
        <SquareIcon class="text-destructive size-3 fill-current" aria-hidden="true" />Stop
      </Button>
    {/if}
  </div>
{:else}
  <Dialog.Root
    open
    onOpenChange={(open) => {
      if (!open) onClose();
    }}
  >
    <Dialog.Content
      class="max-h-[90dvh] grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto p-5 sm:max-w-xl"
      showCloseButton={false}
      onInteractOutside={(e) => e.preventDefault()}
      onEscapeKeydown={(e) => {
        if (recording || processing || exporting) {
          e.preventDefault();
          interrupt();
        }
      }}
    >
      <Dialog.Header>
        <div class="flex items-center justify-between gap-2">
          <Dialog.Title class="flex items-center gap-2"
            ><AudioLinesIcon class="size-5" /> Yap mode</Dialog.Title
          >
          <div class="flex items-center gap-2">
            {#if recording}
              <span class="flex items-center gap-1.5 text-xs tabular-nums"
                ><span class="bg-destructive size-2 rounded-full"></span>Recording {time}</span
              >
            {:else if seconds}
              <span class="text-muted-foreground text-xs tabular-nums">Recorded {time}</span>
            {/if}
            {#if recording || review || (processing && phase !== 'sending')}
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Minimize Yap mode"
                title="Minimize Yap mode"
                onclick={minimize}
              >
                <MinusIcon aria-hidden="true" />
              </Button>
            {/if}
          </div>
        </div>
        <Dialog.Description
          class="flex min-w-0 items-center gap-1 text-left text-xs"
          title="{machine} · {cwd}"
        >
          <span class="max-w-32 shrink-0 truncate">{machine} ·</span>
          <span class="min-w-0 truncate" dir="rtl"><bdi dir="ltr">{cwd}</bdi></span>
        </Dialog.Description>
        {#if recording}
          <p class="text-muted-foreground text-left text-xs">
            Record up to 90 minutes. Minimize to browse while recording. Keep the app visible. Audio
            stays on this device. {agent} formats the transcript{remote ? ' on ' + machine : ''}.
          </p>
        {/if}
      </Dialog.Header>

      {#if phase === 'starting'}
        <div class="text-muted-foreground flex items-center gap-1.5 py-1 text-xs" role="status">
          <LoaderCircleIcon class="size-4 shrink-0 animate-spin" aria-hidden="true" />
          Starting microphone…
        </div>
      {:else if phase === 'download'}
        <p>Yap mode needs a speech model ({downloadSize} MB), downloaded once.</p>
        {#if modelDownload.state === 'running'}
          <div class="grid gap-1.5">
            <div class="text-muted-foreground flex items-center gap-1.5 text-xs" role="status">
              <LoaderCircleIcon class="size-4 shrink-0 animate-spin" aria-hidden="true" />
              Downloading speech model…
              <span class="ml-auto tabular-nums"
                >{Math.floor(modelDownload.received / 1_048_576)} of {downloadSize} MB</span
              >
            </div>
            {@render progress(
              'Speech model download',
              modelDownload.received,
              modelDownload.total || downloadSize * 1_048_576,
            )}
          </div>
          <Button variant="outline" onclick={cancelModelDownload}>Cancel download</Button>
        {:else}
          <Button onclick={download}>Download and record</Button>
        {/if}
      {:else}
        <div class="flex flex-wrap items-end gap-3">
          <label class="flex min-w-0 flex-1 flex-col gap-1 text-xs">
            Formatting model
            <select
              class="bg-background h-9 min-w-32 rounded-md border px-2 text-sm disabled:opacity-70"
              bind:value={model}
              disabled={!recording && !review}
            >
              {#if !rows.some((row) => row.value === model)}
                <option value={model}>{agent} · {modelLabel(model)}</option>
              {/if}
              {#each rows as row (row.value)}
                <option value={row.value}>{modelLabel(row.displayName || row.value)}</option>
              {/each}
            </select>
          </label>
          <div
            class="bg-muted flex gap-1 rounded-lg p-1"
            class:opacity-70={processing}
            role="group"
            aria-label="Output"
          >
            {#each ['notes', 'prompt'] as choice (choice)}
              <button
                type="button"
                class="rounded-md px-3 py-1 text-sm capitalize aria-pressed:bg-background aria-pressed:shadow-sm"
                disabled={!recording && !review}
                aria-pressed={format === choice}
                onclick={() => {
                  format = choice === 'notes' ? 'notes' : 'prompt';
                  autoSend = false;
                  showRaw = !result;
                  preview = format === 'notes';
                  copied = false;
                  error = '';
                  if (review) save();
                }}>{choice === 'notes' ? 'Notes' : 'Prompt'}</button
              >
            {/each}
          </div>
        </div>
        {#if format === 'prompt' && creatingProject}
          <p class="text-muted-foreground text-xs">
            Insert the prompt into your draft to review the project settings before sending.
          </p>
        {:else if format === 'prompt' && recording}
          <label class="flex items-center gap-2 text-sm">
            <input type="checkbox" disabled={!canSend} bind:checked={autoSend} />
            Send without review {sessionId ? 'to this chat' : 'as the first message'} when I stop
          </label>
          {#if !canSend}<p class="text-muted-foreground text-xs">
              Instant send needs an empty draft and an available solo chat.
            </p>{/if}
        {/if}

        <div class="grid gap-1.5">
          <div class="text-muted-foreground flex justify-between text-xs">
            <span class="flex items-center gap-1.5">
              {#if formatting || phase === 'sending'}<ToolStatus status="ok" />{/if}
              {showRaw ? 'Transcript' : format === 'notes' ? 'Notes' : 'Prompt'}
            </span>
            {#if formatting || phase === 'draining'}
              <span>On this device</span>
            {/if}
            {#if review}
              <div class="flex flex-wrap justify-end gap-3">
                {#if !showRaw}
                  <button
                    type="button"
                    class="hover:text-foreground underline"
                    onclick={() => (preview = !preview)}
                  >
                    {preview ? 'Edit Markdown' : 'Preview'}
                  </button>
                {/if}
                {#if result}
                  <button
                    type="button"
                    class="hover:text-foreground underline"
                    onclick={() => {
                      showRaw = !showRaw;
                      copied = false;
                    }}
                  >
                    {showRaw ? 'View output' : 'View transcript'}
                  </button>
                {/if}
              </div>
            {/if}
          </div>
          {#if review && !showRaw && preview}
            <section
              aria-label="Markdown preview"
              class="bg-background max-h-[42dvh] min-h-40 min-w-0 overflow-auto rounded-md border p-4 wrap-anywhere"
            >
              <AssistantText item={{ id: 'yap-preview', markdown: result, streaming: false }} />
            </section>
          {:else if review}
            <textarea
              aria-label={showRaw ? 'Transcript' : 'Output'}
              class="bg-background min-h-40 w-full resize-y rounded-md border p-3 text-sm leading-relaxed"
              rows="9"
              value={showRaw ? transcript : result}
              disabled={!review}
              oninput={(e) => {
                if (showRaw) transcript = e.currentTarget.value;
                else outputs[format] = e.currentTarget.value;
                copied = false;
                save();
              }}></textarea>
          {:else}
            <div
              class="bg-muted/50 flex h-44 flex-col-reverse overflow-y-auto rounded-md border p-3 text-sm leading-relaxed whitespace-pre-wrap"
            >
              {#if phase === 'sending'}<p>{result}</p>
              {:else if transcript}<p>{transcript}</p>
              {:else if processing}<p class="text-muted-foreground m-auto">
                  Waiting for the last section…
                </p>
              {:else}<p class="text-muted-foreground m-auto text-center">
                  Speak naturally. Text appears in short sections.
                </p>{/if}
            </div>
          {/if}
        </div>
      {/if}

      {#if processing}
        <div class="grid min-w-0 gap-2">
          <div
            class="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs"
            role="status"
          >
            <LoaderCircleIcon class="size-4 shrink-0 animate-spin" aria-hidden="true" />
            <span class="text-foreground font-medium">{status}…</span>
            {#if phase === 'draining'}
              {#if total}<span class="tabular-nums"
                  >{completed} of {total} {total === 1 ? 'section' : 'sections'} transcribed</span
                >{/if}
            {:else if formatting}
              <span class="min-w-0 truncate">{modelName} · {machine}</span>
            {:else}
              <span>{sessionId ? 'This chat' : 'New chat'} · {machine}</span>
            {/if}
            {#if waiting}<span class="ml-auto tabular-nums" aria-hidden="true"
                >{elapsed(waiting * 1000)}</span
              >{/if}
          </div>
          {#if phase === 'draining' && total > 0}
            {@render progress('Transcription progress', completed, total)}
          {/if}
        </div>
      {/if}

      {#if review && !showRaw && result.trim()}
        <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span class="text-muted-foreground min-w-0 flex-1 text-xs wrap-anywhere" role="status">
            {#if file}Saved {file} in {cwd}{:else}Save a new file in {cwd}{/if}{remote
              ? ' on ' + machine
              : ''}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={!attached || exporting || !!file}
            onclick={exportMarkdown}
          >
            {#if exporting}<LoaderCircleIcon class="animate-spin" />{:else}<SaveIcon />{/if}
            {exporting ? 'Saving…' : file ? 'Saved .md' : 'Save .md'}
          </Button>
        </div>
      {/if}
      {#if review && !canInsert && hasText}
        <p class="text-muted-foreground text-xs">
          Open the original chat or draft to insert this text.
        </p>
      {/if}
      {#if !saved && hasText}
        <p class="text-destructive text-sm" role="alert">
          Could not save a recovery copy. Closing will minimize Yap mode. Copy or insert your text
          before leaving the app.
        </p>
      {/if}
      {#if error}<p role="alert" class="text-destructive text-sm break-words">{error}</p>{/if}
      <div class="flex flex-wrap items-center justify-end gap-2 empty:hidden">
        {#if recording}
          <Button variant="outline" onclick={() => stop(false)}>Stop only</Button>
          <Button onclick={() => stop(true)}
            ><SquareIcon class="size-3 fill-current" />
            {autoSend && format === 'prompt'
              ? 'Stop and send'
              : format === 'notes'
                ? 'Stop and make notes'
                : 'Stop and create prompt'}
          </Button>
        {:else if review}
          {#if confirmDiscard}
            <Button variant="outline" onclick={() => (confirmDiscard = false)}>Keep</Button>
            <Button variant="destructive" onclick={clear}>Discard transcript and output</Button>
          {:else}
            {#if hasText}
              <Button variant="ghost" class="mr-auto" onclick={() => (confirmDiscard = true)}
                >Discard</Button
              >
              <Button
                variant="outline"
                disabled={!value}
                onclick={async () => {
                  try {
                    await copyText(value);
                    copied = true;
                  } catch {
                    error = 'Copy failed. Select the text to copy it manually.';
                  }
                }}>{copied ? 'Copied' : 'Copy'}</Button
              >
              <Button
                variant="outline"
                disabled={!canInsert || !value}
                onclick={async () => {
                  if (!canInsert || !session.target) return;
                  await session.target.insert(value);
                  clear();
                }}>Insert into draft</Button
              >
              {#if showRaw}
                <Button disabled={!attached || !transcript.trim()} onclick={generate}
                  >{action}</Button
                >
              {:else if format === 'prompt' && canSend}
                <Button disabled={!canSend || !value} onclick={send}>Send prompt</Button>
              {/if}
            {:else}
              <Button disabled={!attached} onclick={start}>Record again</Button>
            {/if}
            <Button variant="ghost" onclick={onClose}>Close</Button>
          {/if}
        {:else if phase === 'formatting'}
          <Button size="sm" variant="outline" onclick={stopWaiting}
            >Stop waiting and keep transcript</Button
          >
        {:else if phase === 'download' || phase === 'starting'}
          <Button variant="outline" onclick={onClose}>Cancel</Button>
        {/if}
      </div>
    </Dialog.Content>
  </Dialog.Root>
{/if}
