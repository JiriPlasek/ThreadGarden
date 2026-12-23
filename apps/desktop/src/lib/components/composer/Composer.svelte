<script lang="ts">
  import {
    ImageRefSchema,
    YAP_CAPABILITY,
    withReturned,
    type ImageRef,
    type PromptSuggestion,
    type ReturnedMessage,
  } from '@threadgarden/protocol';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import CalendarClockIcon from '@lucide/svelte/icons/calendar-clock';
  import ChevronUpIcon from '@lucide/svelte/icons/chevron-up';
  import ClockIcon from '@lucide/svelte/icons/clock';
  import ImagePlusIcon from '@lucide/svelte/icons/image-plus';
  import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
  import SquareIcon from '@lucide/svelte/icons/square';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
  import ActionTooltip from '#lib/components/ActionTooltip.svelte';
  import PickerKeyHints from '#lib/components/PickerKeyHints.svelte';
  import { clockTime } from '#lib/format/usage.js';
  import { dictation, isPhone, readDroppedImage } from '#lib/native.js';
  import { ariaKeyShortcuts, formatCombos, shortcut } from '#lib/shortcuts.js';
  import { useApp, useScope } from '#lib/state/context.js';
  import { machineNameOf } from '#lib/state/machines.svelte.js';
  import type { FileSuggestion, SlashCommand } from '#lib/state/interaction.svelte.js';
  import type { SendWhen } from '#lib/state/scheduled.svelte.js';
  import Attachments from './Attachments.svelte';
  import AudioLinesIcon from '@lucide/svelte/icons/audio-lines';
  import { YapSession } from '#lib/state/yap.svelte.js';
  import Dictation from './Dictation.svelte';
  import ChipEditor from './ChipEditor.svelte';
  import PlainEditor from './PlainEditor.svelte';
  import { pasteLabel } from '@threadgarden/protocol';
  import {
    activeImages,
    addSnippet as addSnippetTo,
    type ChatSnippet,
    activePastes,
    labelForPaste,
    commandText,
    dropMissingImages,
    emptyAttachments,
    expandAttachments,
    imageLabel,
    importMessage,
    isCommand,
    keepNumbers,
    longPaste,
    nextNumber,
    outgoing,
    pasteId,
    restoreMessage,
    type AttachmentsState,
    type ComposerDraft,
    type SentMessage,
  } from './tags';
  import {
    localCommand,
    menuCommands,
    unavailableNotice,
    withTeamGoal,
    type Control,
    type MenuCommand,
  } from './commands';
  import { imageTypeOfPath, mentionForPath, pastedPathMention, registerDropTarget } from './drop';
  import {
    filterCommands,
    fitImages,
    IMAGE_TYPES,
    imageFiles,
    imageProblem,
    mentionAt,
    mentionText,
    readImage,
    replaceRange,
    slashAt,
    type Token,
  } from './input';
  import { codexCommand, codexCommands } from './codex-commands';
  import MentionPicker from './MentionPicker.svelte';
  import { hasTopLayer, pickerFrame, type PickerFrame } from './picker-layer';
  import ScheduleDialog from './ScheduleDialog.svelte';
  import { skillsOf, startWithSkill } from './skills';
  import SkillsButton from './SkillsButton.svelte';
  import SlashMenu from './SlashMenu.svelte';

  /**
   * The message box (spec §6.4 "Input"): multi-line, Enter sends (Shift+Enter
   * for a new line; with `enterToSend` off, and always on the phone, Enter is
   * the new line and Ctrl/Cmd+Enter sends), `@` opens the file picker, `/` at
   * the start the command menu, pasted or dropped images are attached. The
   * editor keeps attachment chips atomic; the draft is kept per `draftKey`
   * (saved debounced).
   *
   * Keystroke budget (spec §8, ≤ 16 ms): per input event this only reads the
   * caret and scans displayed text. Collapsed payloads are not re-scanned;
   * file suggestions and draft serialization are debounced, and caret geometry
   * is measured only while a picker is open.
   *
   * Esc closes an open picker here; otherwise it bubbles to the chat view,
   * which interrupts a working chat.
   *
   * Terminal-only commands (ruling R25) never go out as text: `/model`,
   * `/effort` and `/permissions` open the matching picker (`onControl`), the
   * others show why they are unavailable. Files dropped from the OS (ruling
   * R24) become `@` mentions, images among them are attached; a pasted
   * absolute path inside `cwd` becomes a mention. File drops are always
   * cancelled so the webview never navigates to a dropped file.
   *
   * v1.3 B: with `onSchedule`, the send button has a menu with "Schedule
   * send…"; while a usage limit refuses this chat (`limited`), "Send when the
   * limit resets" sits next to Send. `editing` turns the box into the editor
   * of a scheduled message (Save instead of Send); `load` puts a message back
   * into it.
   *
   * Queued messages Claude never read come back in front of what the box holds,
   * as in the terminal: those Stop cancelled (or the process ended with), and,
   * with `onRecall`, the last one Up takes back in an empty box to edit it.
   *
   * Sent messages (`onRecallPrevious`): Up in an empty box browses them, as a
   * shell's history does; while browsing, Up on the first line goes older and
   * Down on the last line newer (elsewhere the arrows move the caret), and
   * Down past the newest puts back what the box held. Editing ends browsing.
   * The whole browse is one undo step, so a draft cleared just before stays
   * one Ctrl+Z away.
   *
   * `!` commands: with `onCommand`, a box whose text starts with `!` is in
   * command mode (tinted, a leading `!` chip, no slash menu) and sends the
   * command (`commandText`) to `onCommand` instead of a message; its images are
   * never sent. Without `onCommand` a leading `!` is text.
   *
   * The Skills button lists the skills among the `/` commands and puts the one
   * picked in front of the message, unsent. It shows only when there are any:
   * Codex skills use a leading $ and are scoped to a running chat.
   */
  let {
    draftKey,
    cwd,
    commandScope,
    yapModel,
    working = false,
    queued = 0,
    agentName = 'Claude',
    teamMentions = false,
    teamGoals = false,
    placeholder = 'Message Claude…',
    label = 'Message',
    autofocus = false,
    onSubmit,
    onInterrupt,
    onClearGoal,
    onRecall,
    onRecallPrevious,
    onControl,
    onCommand,
    commandLabel,
    onSchedule,
    resetAt,
    limited = false,
    disabled = false,
    sendBlocked = false,
    cacheNotice = null,
    editing,
    suggestion = null,
    onDismissSuggestion,
    editorElement = $bindable(null),
  }: {
    draftKey: string;
    /** Folder whose files `@` suggests. */
    cwd: string;
    yapModel?: string | undefined;
    /** Where slash commands come from: the chat, or the folder of a new chat. */
    commandScope: { sessionId?: string; cwd?: string };
    /** Claude is working: a message now is queued, and Stop is offered. */
    working?: boolean;
    /** Messages sent while working that Claude has not read yet. */
    queued?: number;
    agentName?: string;
    teamMentions?: boolean;
    teamGoals?: boolean;
    placeholder?: string;
    label?: string;
    autofocus?: boolean;
    suggestion?: PromptSuggestion | null;
    onDismissSuggestion?: () => void;
    /** Sends; resolves true when the message went out (the box clears) or false to keep it. */
    onSubmit: (text: string, images: ImageRef[]) => Promise<boolean>;
    onInterrupt?: () => void;
    /** A working solo Claude chat can stop its current turn before clearing the goal. */
    onClearGoal?: () => Promise<void>;
    /** Up in an empty box while messages are queued: takes the last one back (null: none). */
    onRecall?: () => Promise<ReturnedMessage | null>;
    /** Previous sent message, before this id; omitting the id starts at the newest. */
    onRecallPrevious?: (beforeId?: string) => Promise<SentMessage | null>;
    /** Opens a control, or runs a local command. Throw to keep the draft. */
    onControl?: (control: Control, args: string) => string | null | Promise<string | null>;
    /** Runs a `!` command; resolves true when it started (the box clears), throws to say why not. */
    onCommand?: (command: string) => Promise<boolean>;
    /** What command mode's `!` chip says on hover (where the command runs). */
    commandLabel?: string;
    /** v1.3 B: schedules the message instead; resolves true when it was scheduled (the box clears). */
    onSchedule?: (text: string, images: ImageRef[], when: SendWhen) => Promise<boolean>;
    /** When the usage limit resets, if one refuses now and its reset is known. */
    resetAt?: number | undefined;
    /** A usage limit refused this chat's last turn: offer "Send when the limit resets". */
    limited?: boolean;
    /** Nothing can be sent now (the chat view says why). */
    disabled?: boolean;
    /** The message can't be sent as it stands (the host says why): Send is dimmed, the box still takes text. */
    sendBlocked?: boolean;
    /** The next message re-reads the whole context uncached ("Cache expired · re-reads 180k tokens"). */
    cacheNotice?: string | null;
    /** Editing a scheduled message: what it is, how to save it and how to stop. */
    editing?: {
      label: string;
      onSave: (text: string, images: ImageRef[]) => Promise<boolean>;
      onStop: () => void;
    };
    /** The box typed in: a contenteditable, on the phone a textarea (`PlainEditor`). */
    editorElement?: HTMLDivElement | HTMLTextAreaElement | null;
  } = $props();

  const { settings, scopes, machines, interaction: windowInteraction } = useApp();
  /** The machine the message goes to: its drafts, `@` files and slash commands. */
  const scope = useScope();
  const { interaction } = scope;
  /**
   * Another machine's chat: files dropped from This PC are not there, so they
   * are not mentioned (images still go, as bytes).
   */
  const elsewhere = scope !== scopes.local();
  const filesElsewhere = (): string =>
    `Files from This PC can't be attached to chats on ${machineNameOf(machines, scope.machineId)}.`;
  const uid = $props.id();
  const listId = `${uid}-list`;

  /** Debounce for `files.suggest` while typing after `@`. */
  const SUGGEST_DELAY_MS = 80;

  let editor = $state<ChipEditor | PlainEditor | null>(null);
  const initial = untrack(
    () =>
      interaction.cachedAttachments(draftKey) ??
      restoreMessage(
        interaction.cachedDraft(draftKey)?.text ?? '',
        interaction.cachedDraft(draftKey)?.images,
      ),
  );
  let text = $state(initial.text);
  let attachments = $state.raw<AttachmentsState>(initial.attachments);
  const pastes = $derived(activePastes(text, attachments));
  const numberedImages = $derived(activeImages(text, attachments));
  const images = $derived(numberedImages.map(([, image]) => image));
  const saveDraft = (): void => {
    // While browsing, the box only borrows a sent message: the draft stays what it held before.
    const { text: value, attachments: state } = browseStart ?? { text, attachments };
    interaction.saveAttachments(draftKey, { text: value, attachments: state });
    interaction.saveDraft(draftKey, () => outgoing(value, state));
  };
  const addImages = async (added: ImageRef[]): Promise<void> => {
    const labels: string[] = [];
    let state = { ...attachments, images: { ...attachments.images } };
    for (const image of added) {
      const number = nextNumber(text, state, 'image');
      state.images[number] = image;
      state.nextImage = number + 1;
      labels.push(imageLabel(number));
    }
    attachments = state;
    if (labels.length) await insertText(labels.join(' '));
  };
  const removeImage = async (i: number): Promise<void> => {
    const number = numberedImages[i]?.[0];
    if (number === undefined) return;
    const label = imageLabel(number);
    await replaceSelection(0, text.length, text.split(label).join(''));
  };
  const removePaste = async (number: number): Promise<void> => {
    const paste = attachments.pastes[number];
    if (!paste) return;
    const label = labelForPaste(number, paste);
    await replaceSelection(0, text.length, text.split(label).join(''));
  };
  let imageError = $state<string | null>(null);
  const yap = $derived(windowInteraction.yap);
  const yapHost = $derived(machines.get(scope.machineId));
  const supportsYap = $derived(yapHost?.info?.capabilities.includes(YAP_CAPABILITY));
  const updateYapHost = $derived(elsewhere && yapHost?.status === 'on' && supportsYap === false);
  let dictating = $state(false);
  let voiceError = $state<string | null>(null);
  let sending = $state(false);
  /** A message is on its way: the send button spins (`sending` also covers taking a queued one back). */
  let submitting = $state(false);
  let dragging = $state(false);
  let fileInput = $state<HTMLInputElement | null>(null);
  let root = $state<HTMLDivElement | null>(null);
  /** Why the last command was not sent (terminal-only, or no matching control). */
  let notice = $state<string | null>(null);
  /** Sent messages recalled so far, newest first; `recallIndex` is the one shown (-1: none). */
  let recalled: SentMessage[] = [];
  let recallIndex = $state(-1);
  let recallEpoch = 0;
  let recalling = false;
  /** The saved draft fetched when the box mounted, once it is in the box (or failed). */
  let draftLoaded: Promise<void> = Promise.resolve();
  /** The oldest sent message asked for (skipped ones too): the next Up asks before it. */
  let oldestRecalled: string | undefined;
  /** What the box held when browsing began: Down past the newest puts it back. */
  let browseStart: { text: string; attachments: AttachmentsState } | null = null;
  /** The editor is showing a recalled message: that change is not the user editing. */
  let showingRecalled = false;
  /** Read out to screen readers: which sent message the box shows now. */
  let recallStatus = $state('');
  const stopRecalling = (): void => {
    recalled = [];
    recallIndex = -1;
    browseStart = null;
    oldestRecalled = undefined;
    recallStatus = '';
    recallEpoch++;
  };
  /** The box holds a `!` command (only where commands can run). */
  const commandMode = $derived(!!onCommand && !editing && isCommand(text));

  let picker = $state.raw<{ kind: 'mention' | 'slash'; token: Token } | null>(null);
  const visibleSuggestion = $derived(
    !text && images.length === 0 && !working && !sending && !disabled && !editing && !picker
      ? suggestion
      : null,
  );

  // Predictions are never drafts until accepted. Anything in the box only hides one: erasing
  // it shows the prediction again. Escape dismisses it, and sending anything answers it.

  /** The prediction becomes the draft, through the editor (one undo step, saved as typed). */
  const acceptSuggestion = async (): Promise<void> => {
    const value = visibleSuggestion;
    if (!value) return;
    await replaceSelection(0, text.length, value.text);
    editorElement?.focus();
    editor?.select(text.length);
  };

  // ── pickers ─────────────────────────────────────────────────────────────

  let active = $state(0);
  let anchorBottom = $state(0);
  /** Where the open picker floats in the window, once it is in the top layer. */
  let floating = $state<PickerFrame | null>(null);
  /**
   * Lifts the open picker into the top layer (a manual popover), so a scrolling
   * dialog body or a header above the composer can't cut it off. It stays put in
   * the DOM: focus, `aria-activedescendant` and a dialog's outside-click check
   * still find it inside. Without a top layer it stays under the composer.
   */
  const floatPicker: Attachment<HTMLElement> = (el) => {
    const host = el.parentElement;
    if (!host || !hasTopLayer(el)) return;
    el.popover = 'manual';
    el.showPopover();
    const place = (): void => {
      const view = document.documentElement.clientHeight;
      floating = pickerFrame(host.getBoundingClientRect(), anchorBottom, view);
    };
    // Again when the caret line moves, the composer resizes or anything scrolls.
    $effect(place);
    const observer = new ResizeObserver(place);
    observer.observe(host);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, { capture: true, passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, { capture: true });
      if (el.isConnected && el.matches(':popover-open')) el.hidePopover();
      floating = null;
    };
  };
  let files = $state.raw<FileSuggestion[]>([]);
  let filesLoading = $state(false);
  let commands = $state.raw<SlashCommand[] | null>(null);
  const codex = $derived(agentName === 'Codex');
  // A folder lookup belongs to Claude, even when the new-chat dialog offers both agents.
  const canList = $derived(!codex || !!commandScope.sessionId);
  const commandKey = $derived(
    `${agentName}\n${commandScope.sessionId ?? ''}\n${commandScope.cwd ?? ''}`,
  );
  /** Drop replies superseded by a new lookup, chat, folder or agent. */
  let commandsFor = 0;
  /** `/` was typed here: its list was asked for afresh. */
  let slashAsked = false;
  $effect(() => {
    void commandKey;
    // Codex has a local catalog from the start. Only Claude needs to wait
    // for the machine to determine whether a slash command is handled locally.
    commands = codex ? [] : null;
    commandsFor++;
    slashAsked = false;
  });
  const skills = $derived(codex && teamMentions ? [] : skillsOf(commands ?? [], codex));
  // A team's /goal starts the shared goal: it replaces Codex's native /goal (solo Codex only),
  // so the composer never resolves it as a Codex control.
  const catalog = $derived(
    codex
      ? withTeamGoal(
          codexCommands(commands ?? [], {
            existing: !!commandScope.sessionId,
            team: teamMentions,
            paired:
              !!commandScope.sessionId &&
              !!scope.chats.get(commandScope.sessionId)?.summary?.agentPair,
            capabilities: machines.get(scope.machineId)?.info?.capabilities ?? [],
          }),
          teamGoals,
        )
      : [],
  );
  const codexEntry = $derived(codex ? codexCommand(text.trimStart(), catalog) : undefined);
  const localAction = $derived(
    !!(codexEntry?.control || codexEntry?.insert || codexEntry?.unavailable),
  );
  // The reset action replaces the cache notice. Local commands run immediately.
  const atReset = $derived(
    limited &&
      onSchedule !== undefined &&
      resetAt !== undefined &&
      !editing &&
      !commandMode &&
      !localAction,
  );

  // The Skills button needs the list before anyone types `/`. Claude Code names its skills
  // in a chat's first turn, and an updated machine connects anew: until there are any, ask then.
  $effect(() => {
    void commandKey;
    void working;
    void interaction.status;
    if (!canList || disabled || (codex && teamMentions)) return;
    untrack(() => {
      if (skills.length === 0) void askCommands(commands !== null);
    });
  });
  let suggestTimer: ReturnType<typeof setTimeout> | undefined;
  let suggestGen = 0;

  const commandItems = $derived.by((): MenuCommand[] => {
    if (picker?.kind !== 'slash') return [];
    const query = picker.token.query;
    if (!codex) return filterCommands(withTeamGoal(menuCommands(commands ?? []), teamGoals), query);
    const skillOnly = text.startsWith('$');
    const matches = filterCommands(
      catalog.filter((c) =>
        skillOnly
          ? c.prefix === '$'
          : !c.unavailable || (query && c.name.startsWith(query.toLowerCase())),
      ),
      query,
    );
    // An exact CLI-only name (e.g. /app) must win over a longer action (/apps).
    const exact = matches.findIndex((c) => c.name === query.toLowerCase());
    if (exact > 0) matches.unshift(...matches.splice(exact, 1));
    return matches;
  });
  const optionCount = $derived(
    picker?.kind === 'mention' ? files.length : picker ? commandItems.length : 0,
  );
  const activeId = $derived(
    picker && optionCount > 0 ? `${listId}-opt-${Math.min(active, optionCount - 1)}` : undefined,
  );

  const closePicker = (): void => {
    if (codex) slashAsked = false;
    picker = null;
    clearTimeout(suggestTimer);
    suggestGen++;
  };

  const runControl = async (control: Control, args = ''): Promise<string | null> => {
    if (!onControl) throw new Error('This setting cannot be changed from here.');
    return onControl(control, args);
  };

  /** Inserts `insert` at the caret (or the end), separated from the text before it. */
  const insertText = async (insert: string, separateAfter = false): Promise<void> => {
    const el = editorElement;
    const focused = !!el && el.contains(document.activeElement);
    const start = focused ? (editor?.selection().start ?? text.length) : text.length;
    const end = focused ? (editor?.selection().end ?? start) : text.length;
    const before = text.slice(0, start);
    const pad = before && !/\s$/.test(before) ? ' ' : '';
    const suffix = separateAfter && /[\p{L}\p{N}]/u.test(text.charAt(end)) ? ' ' : '';
    await replaceSelection(start, end, pad + insert + suffix);
  };

  const replaceSelection = async (start: number, end: number, insert: string): Promise<void> => {
    editor?.replace(start, end, insert);
    await tick();
  };

  /**
   * Reads the commands (`fresh`: from the service, whatever is cached). The list stays on a
   * failure, and when only it says which are skills (a process just started doesn't yet).
   */
  const askCommands = async (fresh = false): Promise<void> => {
    if (!canList) return;
    const asked = ++commandsFor;
    const list = await interaction.commands(commandScope, fresh).catch(() => null);
    if (asked !== commandsFor) return;
    if (codex) {
      commands = list ?? commands ?? [];
      return;
    }
    if (!list || list.length === 0) {
      commands ??= [];
      return;
    }
    const marked = (l: readonly SlashCommand[]) => l.some((c) => c.skill !== undefined);
    if (marked(list) || !marked(commands ?? [])) commands = list;
  };

  const loadCommands = (): void => {
    if (slashAsked) return;
    slashAsked = true;
    void askCommands(true);
  };

  /** Puts `/name` in front of the message (in place of a skill there), the caret at its end. */
  const useSkill = async (name: string): Promise<void> => {
    const { end, insert } = startWithSkill(text, name, skills, codex ? '$' : '/');
    notice = null;
    await replaceSelection(0, end, insert);
    editorElement?.focus();
    editor?.select(text.length);
  };

  const fetchFiles = (query: string): void => {
    clearTimeout(suggestTimer);
    const gen = ++suggestGen;
    filesLoading = true;
    suggestTimer = setTimeout(() => {
      interaction
        .suggestFiles(cwd, query)
        .then((list) => {
          if (gen !== suggestGen) return;
          files = list;
          active = 0;
        })
        .catch(() => {
          if (gen === suggestGen) files = [];
        })
        .finally(() => {
          if (gen === suggestGen) filesLoading = false;
        });
    }, SUGGEST_DELAY_MS);
  };

  /** Re-reads which picker the caret is in (after typing, clicking or picking). */
  const updatePicker = (): void => {
    if (recallIndex >= 0) return closePicker();
    const el = editorElement;
    if (!el) return;
    const selection = editor?.selection();
    const caret = selection?.start ?? text.length;
    if (selection && selection.end !== selection.start) return closePicker();
    const slash = commandMode
      ? null
      : (slashAt(text, caret) ??
        (codex && !teamMentions && canList ? slashAt(text, caret, '$') : null));
    const mention = slash ? null : mentionAt(text, caret);
    if (teamMentions && mention?.start === 0 && /^(claude|codex|both)$/i.test(mention.query))
      return closePicker();
    const prev = picker;
    if (slash) {
      picker = { kind: 'slash', token: slash };
      if (prev?.kind !== 'slash' || prev.token.query !== slash.query) active = 0;
      loadCommands();
    } else if (mention) {
      picker = { kind: 'mention', token: mention };
      if (prev?.kind !== 'mention' || prev.token.query !== mention.query) fetchFiles(mention.query);
    } else {
      if (prev) closePicker();
      return;
    }
    anchorBottom = el.clientHeight - (editor?.caretTop() ?? 0);
  };

  const pick = async (i: number): Promise<void> => {
    const p = picker;
    if (!p) return;
    let next: { text: string; caret: number } | null = null;
    if (p.kind === 'mention') {
      const f = files[i];
      if (f) next = replaceRange(text, p.token.start, p.token.end, mentionText(f.path, f.kind));
    } else {
      const c = commandItems[i];
      if (c?.unavailable) {
        closePicker();
        notice = unavailableNotice(c);
        return;
      }
      if (c?.control && !c.argumentHint && c.control !== 'archive') {
        closePicker();
        await replaceSelection(
          0,
          text.length,
          replaceRange(text, 0, p.token.end, '').text.trimStart(),
        );
        try {
          notice = await runControl(c.control);
        } catch (error) {
          notice = error instanceof Error ? error.message : String(error);
        }
        return;
      }
      if (c) next = replaceRange(text, 0, p.token.end, c.insert ?? `${c.prefix ?? '/'}${c.name} `);
    }
    if (!next) return;
    closePicker();
    await replaceSelection(0, text.length, next.text);
    editorElement?.focus();
    editor?.select(next.caret);
    // A folder keeps the picker open inside it.
    if (
      (p.kind === 'mention' && files[i]?.kind === 'dir') ||
      next.text === '@' ||
      next.text === '$'
    )
      updatePicker();
  };

  // ── typing ──────────────────────────────────────────────────────────────

  const oninput = (value: string, typed: boolean): void => {
    if (!showingRecalled) {
      // Undo took the recalled message away: a note about its images went with it.
      if (recallIndex >= 0) notice = null;
      stopRecalling();
    }
    text = value;
    if (typed) {
      voiceError = null;
      notice = null;
    }
    saveDraft();
    updatePicker();
  };

  /**
   * Add to chat: lines of a file become a badge at the caret (or the end), and
   * the box takes the focus. False when the box takes nothing now.
   */
  export const addSnippet = async (snippet: ChatSnippet): Promise<boolean> => {
    if (disabled || !editor) return false;
    const added = addSnippetTo(attachments, snippet);
    attachments = added.state;
    await tick();
    await insertText(`${added.label} `);
    editorElement?.focus();
    return true;
  };

  /** Add a prompt from the Git panel without replacing any draft or attachment. */
  export const appendPrompt = async (prompt: string): Promise<void> => {
    await draftLoaded;
    if (disabled || editing || sending || !editor) return;
    if (commandMode || text.trimStart().startsWith('/')) {
      notice = 'Finish your command before adding a review prompt.';
      return;
    }
    await replaceSelection(text.length, text.length, (text ? '\n' : '') + prompt);
    editorElement?.focus();
  };

  /** Shows `text` as the command notice (a control that finished later, e.g. `/logout`). */
  export const say = (text: string): void => {
    notice = text;
  };

  /**
   * What the box holds now (kept while a scheduled message is edited in it);
   * while browsing sent messages, what it held before.
   */
  export const current = (): { text: string; images: ImageRef[] } => {
    const held = browseStart ?? { text, attachments };
    return outgoing(held.text, held.attachments);
  };

  /** Puts a message back into the box (Edit of a scheduled message), replacing what is there. */
  export const load = async (value: string, imgs: ImageRef[]): Promise<void> => {
    stopRecalling();
    editor?.resetHistory();
    const restored = restoreMessage(value, imgs);
    text = restored.text;
    attachments = restored.attachments;
    imageError = null;
    notice = null;
    saveDraft();
    await tick();
    editorElement?.focus();
    editor?.select(text.length);
  };

  /**
   * Shows `value` with `state` through the editor, so undo can go back past
   * it. `record`: the first recall of a browse is the one undo step.
   */
  const showRecalled = async (
    value: string,
    state: AttachmentsState,
    record: boolean,
  ): Promise<void> => {
    showingRecalled = true;
    try {
      if (editor) editor.load(value, state, record);
      else {
        attachments = state;
        text = value;
        saveDraft();
      }
    } finally {
      showingRecalled = false;
    }
    imageError = null;
    await tick();
    editorElement?.focus();
    editor?.select(text.length);
  };

  /**
   * A sent message as the box shows it, or null when nothing of it is left
   * (only images, none of them kept): such a message is skipped.
   */
  const recalledDraft = (
    message: SentMessage,
  ): (ComposerDraft & { missingImages: boolean }) | null => {
    const restored = restoreMessage(message.text, message.images ?? []);
    // An away or moved copy keeps only how many images a message had.
    const shown = dropMissingImages(restored.text, restored.attachments);
    if (!shown.text.trim()) return null;
    return {
      text: shown.text,
      attachments: restored.attachments,
      missingImages: shown.dropped > 0 || (message.imageCount ?? 0) > (message.images?.length ?? 0),
    };
  };

  /** Sets the live region; the same words again are still read out (a zero-width change). */
  const announce = (words: string): void => {
    recallStatus = recallStatus === words ? `${words}\u200b` : words;
  };

  const browseHistory = async (step: 1 | -1): Promise<void> => {
    if (!onRecallPrevious || recalling || sending || disabled || editing) return;
    const epoch = recallEpoch;
    const key = draftKey;
    recalling = true;
    try {
      if (interaction.cachedDraft(key) === undefined) {
        // Until the saved draft has come, the box only looks empty: a recall now would
        // be saved over it. Up browses once it is here, if it left the box empty.
        await draftLoaded;
        if (
          interaction.cachedDraft(key) === undefined ||
          epoch !== recallEpoch ||
          key !== draftKey ||
          text ||
          images.length > 0
        )
          return;
      }
      const next = recallIndex + step;
      if (next < 0) {
        const start = browseStart;
        // The phone's registry only grows (its undo is the platform's): it stays.
        if (start) await showRecalled(start.text, isPhone ? attachments : start.attachments, false);
        stopRecalling();
        notice = null;
        announce('Back to your message');
        return;
      }
      let message = recalled[next];
      while (!message) {
        const previous = await onRecallPrevious(oldestRecalled);
        // Typing while an older page loads must win over the recall result.
        if (
          epoch !== recallEpoch ||
          key !== draftKey ||
          disabled ||
          editing ||
          document.activeElement !== editorElement
        )
          return;
        if (!previous) {
          announce('No older sent messages');
          return;
        }
        oldestRecalled = previous.id;
        if (recalledDraft(previous)) {
          message = previous;
          recalled.push(message);
        }
      }
      const shown = recalledDraft(message)!;
      const first = recallIndex < 0;
      if (first) browseStart = { text, attachments };
      recallIndex = next;
      closePicker();
      // On the phone, native undo can bring back any earlier text: its tags must keep
      // meaning what they meant, so the recalled ones are numbered around them.
      const draft = isPhone ? keepNumbers(shown, attachments) : shown;
      await showRecalled(draft.text, draft.attachments, first);
      notice = shown.missingImages ? "Images from this message aren't available." : null;
      const which =
        next === 0 ? 'Your last sent message' : `Sent message ${next + 1} from the latest`;
      // History reads a shell command and text sent with a leading `!` alike (`! …`):
      // where commands run, both come back as commands, as a shell's history would.
      const kind =
        onCommand && isCommand(draft.text)
          ? ', a ! command: Enter runs it'
          : draft.text.trimStart().startsWith('/')
            ? ', a / command: Enter runs it'
            : '';
      announce(which + kind);
    } catch (err) {
      if (epoch === recallEpoch) notice = err instanceof Error ? err.message : String(err);
    } finally {
      recalling = false;
    }
  };

  /**
   * Puts messages Claude never read back in front of what the box holds, as
   * `withReturned` does: their images and pastes come back as tags, numbered
   * past the box's own. `saved`: the service has put them in front of the
   * saved draft, so a draft not loaded yet brings them along.
   */
  const takeBack = async (messages: ReturnedMessage[], saved: boolean): Promise<void> => {
    if (saved && interaction.cachedDraft(draftKey) === undefined) return;
    // A recalled message only borrowed the box: what it held comes back, then the merge.
    const start = browseStart;
    stopRecalling();
    if (start) {
      text = start.text;
      // The phone's registry only grows: see `keepNumbers`.
      if (!isPhone) attachments = start.attachments;
    }
    // Stop can return unread messages before /goal clear has finished. The
    // returned draft must not include the command that triggered the stop.
    if (text === clearingText) {
      text = '';
      clearingText = null;
    }
    const fit = fitImages(
      images,
      messages.flatMap((m) => m.images ?? []),
    );
    if (fit.problem) imageError = fit.problem;
    const fits = new Set(fit.accepted);
    let state = attachments;
    const texts: string[] = [];
    for (const m of messages) {
      const kept = (m.images ?? []).filter((image) => fits.has(image));
      // Into an empty box a message comes back with its own numbers; next to text, past them.
      const empty = !text && texts.length === 0 && activeImages(text, state).length === 0;
      const imported = empty
        ? restoreMessage(m.text, kept)
        : importMessage(m.text, kept, [...texts, text].join('\n'), state);
      texts.push(imported.text);
      state = imported.attachments;
    }
    // Set, not typed: the editor follows, and focus stays where it is (also while disabled).
    attachments = state;
    text = withReturned(text, texts);
    saveDraft();
    await tick();
  };

  /** Up in an empty box: the last queued message comes back to be edited. */
  const recall = async (): Promise<void> => {
    if (!onRecall || sending) return;
    sending = true;
    try {
      const message = await onRecall();
      if (!message) return;
      await takeBack([message], false);
      editorElement?.focus();
      editor?.select(text.length);
    } catch (err) {
      notice = err instanceof Error ? err.message : String(err);
    } finally {
      sending = false;
    }
  };

  const clearsGoal = $derived(
    !!onClearGoal && !editing && images.length === 0 && text.trim() === '/goal clear',
  );
  let clearingText: string | null = null;
  let scheduleOpen = $state(false);

  /** Schedules what is in the box (`when`, or the limit's reset). */
  const schedule = (when: SendWhen): Promise<void> =>
    submit(async (value, imgs) => {
      if (!onSchedule) return false;
      return onSchedule(value, imgs, when);
    }, true);

  type Send = (text: string, images: ImageRef[]) => Promise<boolean>;

  /** Resolve the send action. A local command that handled everything returns null. */
  const resolveCommand = async (
    local: MenuCommand,
    value: string,
    sentImages: ImageRef[],
    send: Send,
  ): Promise<Send | null> => {
    if (local.unavailable) throw new Error(unavailableNotice(local));
    const args = value.slice(local.name.length + 1).trim();
    if (codex) {
      if ((local.control || local.insert) && (editing || send !== onSubmit))
        throw new Error('Use this command directly in the chat. It cannot be scheduled.');
      if (sentImages.length && !(local.control === 'plan' && args))
        throw new Error(`Remove the images before running /${local.name}.`);
      if (args && !local.argumentHint) throw new Error(`Use /${local.name} without arguments.`);
      if (local.insert) {
        await replaceSelection(0, text.length, local.insert);
        editorElement?.focus();
        editor?.select(text.length);
        updatePicker();
        return null;
      }
    }
    if (!local.control) return send;
    if (local.control === 'plan' && sendBlocked) return null;
    const draft = text;
    const key = commandKey;
    const feedback = await runControl(local.control, args);
    if (commandKey !== key) return null;
    // Send only the prompt after the mode change succeeds. Keep the whole
    // command in the draft until the normal send path confirms delivery.
    if (local.control === 'plan' && args) return () => send(args, sentImages);
    // A control can replace the draft itself (e.g. /goal edit).
    if (text === draft) {
      stopRecalling();
      text = '';
      attachments = emptyAttachments();
      interaction.clearDraft(draftKey);
    }
    notice = feedback;
    return null;
  };

  const submit = async (
    send: Send = editing?.onSave ?? onSubmit,
    rethrow = false,
  ): Promise<void> => {
    const prepared = outgoing(text, attachments);
    const value = prepared.text.trim();
    if (
      (!value && images.length === 0) ||
      sending ||
      dictating ||
      (yap && !yap.minimized) ||
      disabled
    )
      return;
    sending = true;
    submitting = true;
    const forKey = commandKey;
    const draft = text;
    try {
      if (commandMode && onCommand) {
        if (await runCommand(onCommand)) onDismissSuggestion?.();
        return;
      }
      const clearGoal = clearsGoal && send === onSubmit ? onClearGoal : undefined;
      const sharedGoal = teamMentions && /^\/goal(?:\s|$)/i.test(value);
      if (!clearGoal && !sharedGoal && value.startsWith('/')) {
        const reported = commands ?? (await interaction.commands(commandScope).catch(() => []));
        if (commandKey !== forKey || text !== draft) return;
        commands ??= reported;
        const local = codex ? codexCommand(value, catalog) : localCommand(value, reported);
        if (local) {
          closePicker();
          try {
            const action = await resolveCommand(local, value, prepared.images, send);
            if (!action || commandKey !== forKey || text !== draft) return;
            send = action;
          } catch (error) {
            if (rethrow) throw error;
            notice = error instanceof Error ? error.message : String(error);
            return;
          }
        }
      }
      // Only a real send is blocked: a / command above still runs.
      if (sendBlocked) return;
      const sentText = text;
      const sentImages = prepared.images;
      const sentAttachments = attachments;
      let sent: boolean;
      try {
        if (clearGoal) {
          clearingText = sentText;
          await clearGoal();
          sent = true;
        } else sent = await send(value, sentImages);
      } catch (err) {
        if (rethrow) throw err;
        notice = err instanceof Error ? err.message : String(err);
        return;
      }
      if (sent) {
        stopRecalling();
        onDismissSuggestion?.();
        // Text typed while the message was on its way stays in the box.
        if (text === sentText && (!clearGoal || clearingText !== null)) {
          text = '';
          attachments = emptyAttachments();
          interaction.clearDraft(draftKey);
        } else {
          saveDraft();
        }
        if (text) {
          // A newly typed reference to a sent paste must still carry its contents.
          // Sent images are removed; images attached during the request remain.
          attachments = {
            ...attachments,
            images: Object.fromEntries(
              Object.entries(attachments.images).filter(([, image]) => !sentImages.includes(image)),
            ),
          };
          saveDraft();
        } else if (attachments === sentAttachments) attachments = emptyAttachments();
        imageError = null;
        notice = null;
        closePicker();
        await tick();
      }
    } finally {
      clearingText = null;
      sending = false;
      submitting = false;
    }
  };

  /** Sends the box's `!` command; the box clears once it started (images go with it, unsent). */
  const runCommand = async (run: (command: string) => Promise<boolean>): Promise<boolean> => {
    const command = commandText(text, attachments);
    if (!command) {
      notice = 'Type a command after !';
      return false;
    }
    const sentText = text;
    let started: boolean;
    try {
      started = await run(command);
    } catch (err) {
      notice = err instanceof Error ? err.message : String(err);
      return false;
    }
    if (!started) return false;
    stopRecalling();
    // Text typed while the command was starting stays in the box.
    if (text === sentText) {
      text = '';
      attachments = emptyAttachments();
      interaction.clearDraft(draftKey);
    } else {
      saveDraft();
    }
    imageError = null;
    notice = null;
    closePicker();
    await tick();
    return true;
  };

  /** Never on the phone: its keyboard has no Shift+Enter for a new line, and the button sends. */
  const enterSends = $derived(!isPhone && settings.value.enterToSend);

  const onkeydown = (e: KeyboardEvent): void => {
    if (e.isComposing || e.keyCode === 229) return;
    if (picker && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePicker();
      return;
    }
    if (disabled) return;
    if (picker) {
      if (optionCount > 0) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const step = e.key === 'ArrowDown' ? 1 : -1;
          active = (Math.min(active, optionCount - 1) + step + optionCount) % optionCount;
          return;
        }
        const plain = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
        if ((e.key === 'Enter' || e.key === 'Tab') && plain && !e.isComposing) {
          e.preventDefault();
          void pick(Math.min(active, optionCount - 1));
          return;
        }
      }
    }
    const plainKey = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (visibleSuggestion) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onDismissSuggestion?.();
        return;
      }
      if (e.key === 'Tab' && plainKey) {
        e.preventDefault();
        void acceptSuggestion();
        return;
      }
    }
    if (e.key === 'ArrowUp' && plainKey && empty && queued > 0 && onRecall && !editing) {
      e.preventDefault();
      void recall();
      return;
    }
    if (
      plainKey &&
      onRecallPrevious &&
      !editing &&
      (e.key === 'ArrowUp' || e.key === 'ArrowDown')
    ) {
      const up = e.key === 'ArrowUp';
      // As in a shell: the arrows leave the line only from the edge; inside a
      // recalled message's lines they move the caret.
      const line = recallIndex >= 0 ? editor?.caretLine() : undefined;
      if ((up && !text && images.length === 0) || (line && (up ? line.first : line.last))) {
        e.preventDefault();
        void browseHistory(up ? 1 : -1);
        return;
      }
    }
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    const mod = e.ctrlKey || e.metaKey;
    const sends = enterSends ? !e.shiftKey && !e.altKey : mod;
    if (sends) {
      e.preventDefault();
      void submit();
    }
  };

  // ── images ──────────────────────────────────────────────────────────────

  const attach = async (list: File[]): Promise<void> => {
    stopRecalling();
    const problems: string[] = [];
    const ok: File[] = [];
    for (const f of list) {
      const p = imageProblem(f);
      if (p) problems.push(p);
      else ok.push(f);
    }
    try {
      const fit = fitImages(images, await Promise.all(ok.map(readImage)));
      if (fit.problem) problems.push(fit.problem);
      imageError = problems.length ? problems.join('; ') : null;
      await addImages(fit.accepted);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
    imageError = problems.length ? problems.join('; ') : null;
  };

  const onpaste = (e: ClipboardEvent): void => {
    stopRecalling();
    const list = imageFiles(e.clipboardData);
    if (list.length > 0) {
      e.preventDefault();
      void attach(list);
      return;
    }
    e.preventDefault();
    const copied = e.clipboardData?.getData?.('application/x-threadgarden-message');
    if (copied) {
      try {
        const message = JSON.parse(copied);
        const parsed = ImageRefSchema.array().safeParse(message.images);
        if (message.version === 1 && typeof message.text === 'string' && parsed.success) {
          const fit = fitImages(images, parsed.data);
          if (fit.problem) {
            imageError = fit.problem;
            return;
          }
          const imported = importMessage(message.text, parsed.data, text, attachments);
          attachments = imported.attachments;
          const s = editor?.selection();
          void replaceSelection(s?.start ?? text.length, s?.end ?? text.length, imported.text);
          return;
        }
      } catch {
        /* Other applications can supply arbitrary clipboard formats. */
      }
    }
    const pasted = e.clipboardData?.getData?.('text/plain') ?? '';
    const mention = pastedPathMention(pasted, cwd);
    if (mention && elsewhere) {
      // A path of This PC's: pasted as plain text, never mentioned on another machine.
      notice = filesElsewhere();
      const s = editor?.selection();
      void replaceSelection(s?.start ?? text.length, s?.end ?? text.length, pasted);
    } else if (mention) {
      e.preventDefault();
      void insertText(mention);
    } else if (longPaste(pasted)) {
      e.preventDefault();
      const number = nextNumber(text, attachments, 'paste');
      try {
        attachments = {
          ...attachments,
          nextPaste: number + 1,
          pastes: { ...attachments.pastes, [number]: { text: pasted, id: pasteId(pasted) } },
        };
        void insertText(pasteLabel(number, pasted));
      } catch (err) {
        notice = err instanceof Error ? err.message : String(err);
      }
    } else {
      const s = editor?.selection();
      void replaceSelection(s?.start ?? text.length, s?.end ?? text.length, pasted);
    }
  };

  const oncopy = (e: ClipboardEvent, selected: string): void => {
    if (!e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', expandAttachments(selected, attachments));
    e.clipboardData.setData(
      'application/x-threadgarden-message',
      JSON.stringify({ version: 1, ...outgoing(selected, attachments) }),
    );
  };

  const hasFiles = (e: DragEvent): boolean => [...(e.dataTransfer?.types ?? [])].includes('Files');

  const ondragover = (e: DragEvent): void => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragging = true;
  };

  /** HTML5 drop (browser mode): images are attached, other files explained. */
  const ondrop = (e: DragEvent): void => {
    dragging = false;
    if (!hasFiles(e)) return;
    // Never let the webview open a dropped file (that would lose the chat).
    e.preventDefault();
    const list = [...(e.dataTransfer?.files ?? [])];
    if (list.length > 0) void attach(list);
  };

  const DROP_ERRORS: Record<string, string> = {
    'too-large': 'is larger than 5 MB; images can be at most 5 MB',
    'unsupported-type': 'is not a PNG, JPEG, GIF or WebP image',
  };

  /**
   * Native drop (desktop app): images attached through the shell, other files
   * mentioned (in This PC's chats; another machine's cannot reach them).
   */
  const dropPaths = async (paths: string[]): Promise<void> => {
    stopRecalling();
    const others = paths.filter((p) => !imageTypeOfPath(p));
    if (others.length > 0 && elsewhere) {
      notice = filesElsewhere();
    } else if (others.length > 0) {
      await insertText(others.map((p) => mentionForPath(p, cwd)).join(''));
    }
    const problems: string[] = [];
    const read: ImageRef[] = [];
    for (const p of paths.filter((x) => imageTypeOfPath(x))) {
      const name = p.split(/[\\/]/).pop() ?? p;
      try {
        read.push(await readDroppedImage(p));
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        problems.push(`${name} ${DROP_ERRORS[code] ?? `could not be read (${code})`}`);
      }
    }
    const fit = fitImages(images, read);
    if (fit.accepted.length > 0) await addImages(fit.accepted);
    if (fit.problem) problems.push(fit.problem);
    imageError = problems.length > 0 ? problems.join('; ') : null;
  };

  const onPickFiles = (e: Event & { currentTarget: HTMLInputElement }): void => {
    void attach([...(e.currentTarget.files ?? [])]);
    e.currentTarget.value = '';
  };

  // ── lifecycle ───────────────────────────────────────────────────────────

  onMount(() => {
    const unregisterDrop = root
      ? registerDropTarget({ el: root, drop: dropPaths, hover: (on) => (dragging = on) })
      : () => {};
    const key = draftKey;
    const unregisterReturns = interaction.takeReturned(key, (messages) => {
      void takeBack(messages, true);
    });
    if (interaction.cachedDraft(key) === undefined) {
      draftLoaded = interaction
        .loadDraft(key)
        .then((saved) => {
          if (!text && (saved.text || saved.images.length > 0)) {
            const restored = restoreMessage(saved.text, saved.images);
            text = restored.text;
            attachments = restored.attachments;
          }
        })
        .catch(() => {});
    }
    void tick().then(() => {
      if (autofocus) editorElement?.focus();
    });
    return () => {
      unregisterDrop();
      unregisterReturns();
    };
  });

  onDestroy(() => {
    stopRecalling();
    clearTimeout(suggestTimer);
    interaction.flushDraft(draftKey);
  });

  const stopKeys = shortcut('composer-stop').combos;
  const sendKeys = $derived(shortcut(enterSends ? 'composer-send' : 'composer-send-mod').combos);

  const hint = $derived(
    working && text.trim() && !editing && !commandMode && !clearsGoal
      ? teamMentions
        ? 'This message will start a new team turn after the current turn and any earlier messages finish.'
        : `${agentName} is working: this message is queued, and ${agentName} reads it ${agentName === 'Codex' ? 'when the current turn ends' : 'at its next step'}.`
      : null,
  );
  const empty = $derived(!text.trim() && images.length === 0);
  const yapDestination = () => ({
    scope,
    cwd,
    draftKey,
    sessionId: commandScope.sessionId,
    codex,
    team: teamMentions,
  });
  const startYap = () => {
    if (yap || !supportsYap) return;
    windowInteraction.yap = new YapSession(
      yapDestination(),
      yapModel,
      commandScope.sessionId ? undefined : windowInteraction.newChat,
    );
  };
  $effect(() => {
    const session = yap;
    if (!session || !session.matches(yapDestination()) || editing) return;
    let mounted = true;
    const target = {
      get available() {
        return mounted && !!editorElement && !disabled && !sending && !commandMode && !editing;
      },
      get canSend() {
        return (
          this.available &&
          empty &&
          !sendBlocked &&
          !working &&
          !teamMentions &&
          scope.api.status === 'open'
        );
      },
      insert: (value: string) => insertText(value, true),
      send: (value: string) => onSubmit(value, []),
    };
    void draftLoaded.then(() => {
      if (mounted) session.target = target;
    });
    return () => {
      mounted = false;
      if (session.target === target) session.target = null;
    };
  });

  // A command runs at once, even while a turn runs: it is never queued.
  const messageLabel = $derived(
    submitting
      ? editing
        ? 'Saving…'
        : 'Sending…'
      : editing
        ? 'Save scheduled message'
        : clearsGoal
          ? 'Stop and clear goal'
          : working && !commandMode
            ? 'Queue message'
            : 'Send',
  );
  const sendLabel = $derived(
    localAction && codexEntry && !editing
      ? submitting
        ? 'Running…'
        : `Run /${codexEntry.name}`
      : messageLabel,
  );
</script>

<!-- The drop zone covers the whole composer; the editor and buttons inside handle the keyboard. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={root}
  data-composer
  class="relative rounded-lg border shadow-xs {commandMode
    ? 'border-pink-500/60 bg-pink-500/5'
    : 'bg-background'} {dragging
    ? 'ring-2 ring-amber-500/50'
    : ''} focus-within:ring-ring/40 focus-within:ring-2"
  data-command-mode={commandMode ? '' : undefined}
  {ondragover}
  ondragleave={() => (dragging = false)}
  {ondrop}
>
  {#if editing}
    <div
      class="flex items-center gap-2 border-b bg-sky-500/10 px-3 py-1 text-xs text-sky-900 dark:text-sky-200"
      role="status"
    >
      <CalendarClockIcon class="size-3.5 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate">{editing.label}</span>
      <button
        type="button"
        class="font-medium underline-offset-2 hover:underline"
        onclick={() => editing?.onStop()}>Stop editing</button
      >
    </div>
  {/if}
  {#if images.length || pastes.length}<div class="px-2 pt-2">
      <Attachments
        {images}
        {pastes}
        onRemovePaste={(number) => void removePaste(number)}
        numbers={numberedImages.map(([n]) => n)}
        onRemove={(i) => void removeImage(i)}
      />
    </div>{/if}

  <div class="flex items-start">
    {#if commandMode}
      <span
        class="mt-2 ml-2 shrink-0 rounded bg-pink-500/15 px-1.5 font-mono text-sm leading-6 font-semibold text-pink-700 dark:text-pink-300"
        title={commandLabel}>!</span
      >
    {/if}
    <div class="relative grid min-w-0 flex-1">
      {#if picker}
        <div
          class={[
            'bg-popover text-popover-foreground z-20 flex flex-col rounded-md border shadow-md',
            floating ? 'fixed inset-auto m-0' : 'absolute right-2 left-2',
          ]}
          style:bottom="{floating?.bottom ?? anchorBottom}px"
          style:left={floating && `${floating.left}px`}
          style:width={floating && `${floating.width}px`}
          style:max-height={floating && `${floating.maxHeight}px`}
          {@attach floatPicker}
        >
          {#if picker.kind === 'mention'}
            <MentionPicker
              id={listId}
              items={files}
              {active}
              loading={filesLoading}
              onPick={(i) => void pick(i)}
              onHover={(i) => (active = i)}
            />
          {:else}
            <SlashMenu
              id={listId}
              items={commandItems}
              {active}
              loading={commands === null}
              onPick={(i) => void pick(i)}
              onHover={(i) => (active = i)}
            />
          {/if}
          <!-- Keyboard hints; the phone has no keys to name. -->
          {#if !isPhone}<PickerKeyHints />{/if}
        </div>
      {/if}
      {#if visibleSuggestion}
        <!-- The prediction shows where the text would be; the editor stays on top for typing. -->
        <div
          class="text-muted-foreground pointer-events-none col-start-1 row-start-1 max-h-60 overflow-hidden px-3 pt-2.5 pb-1 text-sm leading-5 wrap-anywhere whitespace-pre-wrap"
          aria-hidden="true"
        >
          {visibleSuggestion.text}
        </div>
      {/if}
      <div class="col-start-1 row-start-1 min-w-0">
        {#if isPhone}
          <!-- Android keyboards and chips in a contenteditable don't mix: tags stay text there. -->
          <PlainEditor
            bind:this={editor}
            bind:element={editorElement as HTMLTextAreaElement | null}
            {text}
            {attachments}
            {label}
            placeholder={visibleSuggestion ? '' : placeholder}
            describedby={visibleSuggestion ? `${uid}-suggestion` : undefined}
            {disabled}
            controls={picker ? listId : undefined}
            {activeId}
            onChange={oninput}
            {onkeydown}
            {onpaste}
            {oncopy}
            onCaret={updatePicker}
            onblur={() => setTimeout(closePicker, 0)}
            onAttachments={(state) => (attachments = state)}
          />
        {:else}
          <ChipEditor
            bind:this={editor}
            bind:element={editorElement as HTMLDivElement | null}
            {text}
            {attachments}
            {label}
            placeholder={visibleSuggestion ? '' : placeholder}
            describedby={visibleSuggestion ? `${uid}-suggestion` : undefined}
            {disabled}
            controls={picker ? listId : undefined}
            {activeId}
            onChange={oninput}
            {onkeydown}
            {onpaste}
            {oncopy}
            onCaret={updatePicker}
            onblur={() => setTimeout(closePicker, 0)}
            onAttachments={(state) => (attachments = state)}
          />
        {/if}
      </div>
    </div>
  </div>

  {#if clearsGoal && !submitting}
    <p class="text-muted-foreground px-3 pb-1 text-xs" role="status">
      Sending stops Claude’s current turn and clears the goal. Unread messages return to this draft.
    </p>
  {/if}
  {#if imageError}
    <p class="text-destructive px-3 pb-1 text-xs" role="alert">{imageError}</p>
  {/if}
  <!-- Which sent message Up/Down brought back; seeing the box says it already. -->
  <p class="sr-only" aria-live="polite">{recallStatus}</p>
  {#if voiceError}
    <p class="text-destructive px-3 pb-1 text-xs" role="alert">{voiceError}</p>
  {/if}
  {#if notice}
    <p
      class="max-h-36 overflow-y-auto px-3 pb-1 text-xs wrap-anywhere whitespace-pre-line text-amber-900 dark:text-amber-200"
      role="status"
      aria-label="Command notice"
    >
      {notice}
    </p>
  {/if}

  {#if codexEntry?.control === 'goal' && !editing && !notice}
    {@const args = text.trimStart().slice(5).trim()}
    {#if !args}
      <p class="text-muted-foreground px-3 pb-1 text-xs" role="status">
        Send to view the goal, or add an objective, edit, pause, resume or clear.
      </p>
    {:else if args === 'clear' || args === 'pause'}
      <p class="text-muted-foreground px-3 pb-1 text-xs" role="status">
        This lets the current turn finish. Use Stop to interrupt it.
      </p>
    {:else if args !== 'edit' && args !== 'status'}
      <p class="text-muted-foreground px-3 pb-1 text-xs" role="status">
        {args === 'resume'
          ? 'Resuming the goal starts work immediately.'
          : 'Sending sets the goal and starts work immediately.'}
      </p>
    {/if}
  {/if}

  <!-- Narrow (a group at its 280 px minimum): labels give way to icons, Send stays in. -->
  <!-- On the phone, what dictation says gets a line of its own above the buttons. -->
  <div class="@container flex items-center gap-1 px-2 pb-1.5 has-data-dictation-line:flex-wrap">
    <ActionTooltip
      label="Attach images (or paste / drop them)"
      combos={shortcut('composer-paste').combos}
    >
      {#snippet children({ props })}
        <button
          {...props}
          type="button"
          class="text-muted-foreground hover:text-foreground hover:bg-muted flex size-7 shrink-0 items-center justify-center rounded-md"
          aria-label="Attach images"
          onclick={() => fileInput?.click()}
        >
          <ImagePlusIcon class="size-4" aria-hidden="true" />
        </button>
      {/snippet}
    </ActionTooltip>
    <input
      bind:this={fileInput}
      type="file"
      accept={isPhone ? 'image/*' : IMAGE_TYPES.join(',')}
      multiple
      class="hidden"
      tabindex="-1"
      aria-hidden="true"
      onchange={onPickFiles}
    />
    {#if dictation.available}
      {#key draftKey}
        <Dictation
          bind:busy={dictating}
          disabled={disabled || sending || commandMode}
          onText={(value) => void insertText(value, true)}
          onError={(error) => (voiceError = error)}
        />
      {/key}
    {/if}
    {#if dictation.available && !editing && (supportsYap || updateYapHost)}
      {@const label = updateYapHost
        ? `Update Threadgarden on ${machineNameOf(machines, scope.machineId)} to use Yap mode`
        : 'Yap mode'}
      <ActionTooltip {label}>
        {#snippet children({ props })}
          <button
            {...props}
            type="button"
            aria-label={label}
            aria-disabled={updateYapHost || undefined}
            disabled={!!yap || disabled || dictating || sending || commandMode || !cwd}
            class="text-muted-foreground hover:text-foreground hover:bg-muted flex size-7 shrink-0 items-center justify-center rounded-md disabled:opacity-40 aria-disabled:opacity-40"
            onclick={startYap}
          >
            <AudioLinesIcon class="size-4" aria-hidden="true" />
          </button>
        {/snippet}
      </ActionTooltip>
    {/if}
    {#if skills.length > 0 && !dictating}
      <SkillsButton
        {skills}
        anchor={root}
        disabled={disabled || commandMode}
        onOpen={() => void askCommands(true)}
        onPick={(name) => void useSkill(name)}
        onReturn={() => editorElement?.focus()}
      />
    {/if}
    <div class="text-muted-foreground min-w-0 flex-1 truncate px-1 text-[0.6875rem]" role="status">
      {#if queued > 0}
        <span class="rounded bg-amber-500/15 px-1.5 py-px text-amber-900 dark:text-amber-200"
          >{queued} message{queued === 1 ? '' : 's'} queued</span
        >
        {#if onRecall && empty && !editing && !isPhone}
          <span class="ml-1">↑ edits the last one</span>
        {/if}
      {:else if visibleSuggestion}
        <span id="{uid}-suggestion">
          <span class="sr-only">Suggested reply: {visibleSuggestion.text}. </span>
          <!-- The phone has no Tab or Esc: the button is the way in, and typing dismisses. -->
          <button
            type="button"
            class="hover:text-foreground"
            onclick={() => void acceptSuggestion()}
            >{isPhone ? 'Use suggestion' : 'Tab to accept suggestion'}</button
          >{#if !isPhone}{' · Esc to dismiss'}{/if}
        </span>
      {:else if hint && !localAction}
        {hint}
      {/if}
    </div>
    {#if working && onInterrupt}
      <ActionTooltip label="Stop {agentName}" combos={stopKeys}>
        {#snippet children({ props })}
          <button
            {...props}
            type="button"
            class="hover:bg-muted flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-xs"
            aria-keyshortcuts={ariaKeyShortcuts(stopKeys)}
            onclick={onInterrupt}
          >
            <SquareIcon class="size-3.5 fill-current" aria-hidden="true" />
            <span class="@max-[20rem]:sr-only">Stop</span>
          </button>
        {/snippet}
      </ActionTooltip>
    {/if}
    {#if atReset && resetAt !== undefined}
      <button
        type="button"
        class="hover:bg-muted flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-xs disabled:opacity-40"
        title="Send this message once the usage limit resets ({clockTime(resetAt)})"
        disabled={dictating || sending || empty}
        onclick={() =>
          void submit(
            async (v, imgs) => (await onSchedule?.(v, imgs, { whenLimitResets: true })) ?? false,
          )}
      >
        <ClockIcon class="size-3.5" aria-hidden="true" />
        <span class="@max-[20rem]:sr-only">Send when the limit resets</span>
      </button>
    {/if}
    {#if cacheNotice && !editing && !atReset}
      <span
        class="min-w-0 truncate text-[0.6875rem] font-medium text-amber-900 dark:text-amber-200"
        role="status"
        title="{cacheNotice}: the prompt cache has expired, so the next message sends the whole conversation again, uncached"
        >{cacheNotice}</span
      >
    {/if}
    <div class="flex shrink-0 items-center">
      <ActionTooltip label={sendLabel} combos={sendKeys}>
        {#snippet children({ props })}
          <button
            {...props}
            type="button"
            class="bg-primary text-primary-foreground flex size-7 items-center justify-center {submitting
              ? ''
              : 'disabled:opacity-40'} {onSchedule && !editing && !localAction
              ? 'rounded-l-md'
              : 'rounded-md'}"
            aria-label={sendLabel}
            aria-busy={submitting || undefined}
            aria-keyshortcuts={ariaKeyShortcuts(sendKeys)}
            disabled={dictating || sending || empty || disabled || sendBlocked}
            onclick={() => void submit()}
          >
            {#if submitting}
              <LoaderCircleIcon class="size-4 animate-spin" aria-hidden="true" />
            {:else}
              <ArrowUpIcon class="size-4" aria-hidden="true" />
            {/if}
          </button>
        {/snippet}
      </ActionTooltip>
      {#if onSchedule && !editing && !localAction}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            {#snippet child({ props })}
              <button
                {...props}
                type="button"
                class="bg-primary text-primary-foreground border-primary-foreground/20 flex h-7 w-4 items-center justify-center rounded-r-md border-l"
                aria-label="More send options"
              >
                <ChevronUpIcon class="size-3" aria-hidden="true" />
              </button>
            {/snippet}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" side="top" class="min-w-44">
            <DropdownMenu.Item
              class="py-1 text-xs"
              disabled={dictating || empty || commandMode}
              onSelect={() => (scheduleOpen = true)}
            >
              <CalendarClockIcon /> Schedule send…
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
    </div>
  </div>
</div>

{#if onSchedule}
  <ScheduleDialog bind:open={scheduleOpen} {resetAt} onPick={schedule} />
{/if}
