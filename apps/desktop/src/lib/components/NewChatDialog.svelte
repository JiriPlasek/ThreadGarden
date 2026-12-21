<script lang="ts">
  import type { ImageRef, Project, Result } from '@threadgarden/protocol';
  import {
    sidebarTime,
    CHAT_CREATE_EMPTY_CAPABILITY,
    PERMISSION_MODE_OPTIONS,
    SMART_TEAM_CAPABILITY,
    TEAM_GOAL_CAPABILITY,
  } from '@threadgarden/protocol';
  import { untrack } from 'svelte';
  import { buildFlags } from '#lib/build-flags.js';
  import { type Control } from '#lib/components/composer/commands.js';
  import Composer from '#lib/components/composer/Composer.svelte';
  import BypassPermissionsDialog from '#lib/components/BypassPermissionsDialog.svelte';
  import InScope from '#lib/components/InScope.svelte';
  import { machineState } from '#lib/components/layout/MachineHeading.svelte';
  import CloneTab from '#lib/components/new-chat/CloneTab.svelte';
  import ExistingFolderTab from '#lib/components/new-chat/ExistingFolderTab.svelte';
  import NewProjectTab from '#lib/components/new-chat/NewProjectTab.svelte';
  import TeamSetup from '#lib/components/new-chat/TeamSetup.svelte';
  import {
    pickedModel,
    teamOffered,
    teamSetup,
  } from '#lib/components/new-chat/team-setup.svelte.js';
  import {
    carryDraft,
    errorText,
    isEmptySend,
    moveDraft,
    noteMissingClaude,
    notStartedText,
    removedText,
    sendOf,
    startInMade,
    type MadeFolder,
    type NotStarted,
    type Send,
  } from '#lib/components/new-chat/start.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { isPhone } from '#lib/native.js';
  import { nameProblem, projectsApi, supportsProjects } from '#lib/projects.js';
  import { modelLabel } from '#lib/format/model.js';
  import { providerMarks } from '#lib/assets/provider-marks.js';
  import {
    agentNameOf,
    defaultRow,
    isCodexModel,
    modelsByRuntime,
    pickerRows,
    requestedModel,
    type Runtime,
  } from '#lib/runtime.js';
  import { useApp } from '#lib/state/context.js';
  import { awayRefusal } from '#lib/state/copy-api.js';
  import { machineAway, machineLabel, machineNameOf } from '#lib/state/machines.svelte.js';
  import { newChatSessionId } from '#lib/state/refs.js';
  import { newChatDraftKey, type ModelChoice } from '#lib/state/interaction.svelte.js';

  /**
   * Starts a chat (spec §5.4): in any listed project or any folder from the
   * native picker, with a model, effort and permission mode for the chosen
   * runtime. The first message is written here, with the full
   * composer (`@` files of the chosen folder, `/` commands, images); its draft
   * is kept per folder (`new:<cwd>`). Start without a message opens the chat
   * with nothing sent (a machine with `chat-create-empty`, connected, not a
   * team): what was typed becomes the chat's draft.
   *
   * With more than one machine, a Machine select comes first (the machines
   * that are on; the selected project's machine, else This PC, by default):
   * the folders are that machine's projects plus its home folder, the chat
   * starts there and the composer talks to it.
   *
   * Tabs under it say what is starting: an Existing folder, a New project
   * (made first, then the chat starts in it) or a Clone (the Clone tab
   * clones and follows the job, then the chat starts in the clone). Model,
   * Permission mode and the composer are shared by all three; this dialog
   * keeps the tab and sends by it. A machine whose service predates projects offers
   * only Existing folder, without Browse….
   *
   * A machine that's away (away machine spec) is offered too, from its copy:
   * its projects and its home folder, as Existing folder only. The first
   * message waits on this device until the machine is up, and the chat's tab
   * opens at once ("Starting ‹machine›…").
   *
   * The phone (`isPhone`) has no This PC: the Machine select is always there
   * and never offers it, and the dialog opens on the last machine a chat was
   * started on (while it can take one), else the first that can.
   */
  const { interaction, places, tabs, settings, scopes, machines, power } = useApp();

  const byPinnedThenRecent = (a: Project, b: Project): number =>
    Number(b.pinned) - Number(a.pinned) ||
    sidebarTime(b) - sidebarTime(a) ||
    a.displayName.localeCompare(b.displayName);

  type Tab = 'existing' | 'new' | 'clone';
  const TABS: { id: Tab; label: string }[] = [
    { id: 'existing', label: 'Existing folder' },
    { id: 'new', label: 'New project' },
    { id: 'clone', label: 'Clone' },
  ];

  const local = scopes.local();
  /** The chosen machine (This PC's id until the dialog opens). */
  let machineId = $state(local.machineId);
  const scope = $derived(scopes.get(machineId) ?? local);
  const onThisPc = $derived(scope === local);

  /**
   * A machine this device isn't connected to, offered from its copy (away
   * machine spec): null when it isn't away or was never seen (no copy, so no
   * folders to offer); else why its first message can't wait here for it
   * (`awayRefusal`: too old to take one exactly once, or a link that can't
   * open), `refusal` null when it can.
   */
  const awayOffer = (id: string): { refusal: string | null } | null => {
    const s = scopes.get(id);
    const m = machines.get(id);
    if (!m || !s?.copy?.has || !machineAway(machines, id)) return null;
    return {
      refusal: awayRefusal(machineLabel(m), {
        hello: m.info,
        copied: s.copy.info,
        status: m.status,
      }),
    };
  };
  /**
   * The machines a chat can start on: those that are on, not checking or
   * shutting down (`power.takesWork`), and have their stores; and those that
   * are away, whose first message waits on this device. One whose message
   * can't wait (too old, say) is shown with why, but can't be chosen.
   */
  const choices = $derived(
    machines.list.flatMap((m) => {
      if (isPhone && m.local) return [];
      if (m.status === 'on' && power.takesWork(m.id) && scopes.get(m.id)) {
        return [{ id: m.id, label: machineLabel(m), disabled: false }];
      }
      const offer = awayOffer(m.id);
      if (!offer) return [];
      // Under the state it shows (Off, Unreachable, …), as in the places column.
      const shown = machineState({ ...m, status: machines.shown(m) }).label.toLowerCase();
      const label = `${machineLabel(m)} (${shown})`;
      return offer.refusal === null
        ? [{ id: m.id, label, disabled: false }]
        : [{ id: m.id, label: `${label} — ${offer.refusal}`, disabled: true }];
    }),
  );
  /** A machine a chat can start on now: it has its stores and takes work, or its message can wait for it. */
  const usable = (id: string | null | undefined): id is string =>
    !!id &&
    !(isPhone && id === local.machineId) &&
    ((!!scopes.get(id) && machines.get(id)?.status === 'on' && power.takesWork(id)) ||
      awayOffer(id)?.refusal === null);
  /** The chosen machine is away: only its existing folders can be offered. */
  const away = $derived(!onThisPc && machineAway(machines, scope.machineId));
  /**
   * The phone with no machine a chat can start on (none paired, or none on): the
   * dialog is left on its own scope, the core, which has no folders and runs
   * nothing. Only Add machine is offered then.
   */
  const noMachine = $derived(isPhone && onThisPc);
  const nothingPaired = $derived(machines.list.every((m) => m.local));
  /** Add machine lives in Settings → Machines; New chat steps aside for it. */
  const addMachine = (): void => {
    interaction.closeNewChat();
    interaction.settingsSection = 'machines';
    interaction.settingsOpen = true;
    interaction.addMachineOpen = true;
  };

  /** The phone's: the machine the last chat was started on. */
  let lastUsed = $state<string | null>(null);

  /**
   * The machine the dialog opens on: the one asked for, else the selected
   * project place's, when it is on (or away, with its message able to wait);
   * else This PC. On the phone, else the last machine used, else the first
   * that can take a chat.
   */
  const startMachine = (): string => {
    const sel = places.selected;
    const want =
      interaction.newChat.machineId ?? (sel.kind === 'project' ? sel.machineId : undefined);
    if (usable(want)) return want;
    if (!isPhone) return local.machineId;
    if (usable(lastUsed)) return lastUsed;
    return choices.find((m) => !m.disabled)?.id ?? local.machineId;
  };

  const projects = $derived(
    scope.places.projects.filter((p) => !p.hidden).sort(byPinnedThenRecent),
  );
  /**
   * Another machine's home folder (its service reports it in its hello; for
   * one away and not seen this run, its copy says what it last reported).
   */
  const home = $derived(
    onThisPc ? null : (machines.get(scope.machineId)?.info?.home ?? scope.copy?.info?.home ?? null),
  );

  let tab = $state<Tab>('existing');
  /** This PC always can (its service is the app's own version). */
  const supported = $derived(onThisPc || supportsProjects(machines.get(scope.machineId)));
  const machineName = $derived(machineNameOf(machines, scope.machineId));
  /**
   * Why New project, Clone and Browse… can't be used: they need the machine
   * itself, so not while it's away, nor on a service that predates projects.
   */
  const updateHint = $derived(
    away
      ? `Available when ${machineName} is on`
      : supported
        ? null
        : `Update ${machineName} to use this`,
  );
  const projectsOf = $derived(projectsApi(scope.api));
  /** This PC's, for the Clone tab's "on This PC" marks. */
  const localProjects = projectsApi(local.api);
  let cloneTab = $state<ReturnType<typeof CloneTab>>();

  let cwd = $state('');
  /** A folder chosen with Browse…, on the machine it was chosen on. */
  let picked = $state<{ machineId: string; path: string } | null>(null);
  let name = $state('');
  let createIn = $state('');
  let github = $state(false);
  /** A clone is running: the machine and the tab stay as they are until it ends (Ruling P11). */
  let cloning = $state(false);
  /** A folder made whose chat did not start (Start there). */
  let made = $state<NotStarted | null>(null);
  /**
   * The runtime asked for (Claude or Codex) and the model picked for it; an
   * empty pick means that runtime's default row. Both are kept between opens,
   * the pick only on the same machine (a model is never sent to another).
   */
  let runtime = $state<Runtime>('claude');
  let model = $state('');
  let models = $state.raw<ModelChoice[]>([]);
  const byRuntime = $derived(modelsByRuntime(models));
  const claudeRows = $derived(pickerRows(byRuntime.claude));
  const codexRows = $derived(pickerRows(byRuntime.codex));
  /** The machine offers Codex: its service found the Codex CLI. */
  const codexOffered = $derived(codexRows.length > 0);
  // A remembered preference may fall back to Claude. An explicit /new or
  // /clear stays on Codex until the user picks a different agent.
  const shownRuntime = $derived<Runtime>(
    runtime === 'codex' && (codexOffered || interaction.newChat.runtime === 'codex')
      ? 'codex'
      : 'claude',
  );
  const runtimeRows = $derived(shownRuntime === 'codex' ? codexRows : claudeRows);
  /** The row shown as chosen: the pick when it is this runtime's, else the runtime's default. */
  const selected = $derived(
    runtimeRows.some((m) => m.value === model) ? model : (defaultRow(runtimeRows)?.value ?? ''),
  );
  /** What the new chat asks for (an older service's `default` row asks for none). */
  const chosenModel = $derived(requestedModel(selected));
  /**
   * The effort picked; empty means the model's default. Kept between opens
   * like the model pick (on the same machine); a model without it shows and
   * sends its default.
   */
  let effort = $state('');
  const effortLevels = $derived(
    runtimeRows.find((m) => m.value === selected)?.supportedEffortLevels ?? [],
  );
  const chosenEffort = $derived(effortLevels.includes(effort) ? effort : '');
  /**
   * Claude + Codex (spec 2026-12-16): offered with the team setting on, a
   * machine that can start a team and Codex there. Kept between opens like
   * the runtime. A machine that drops off keeps the choice shown, and sending
   * then says to connect: a team never waits on this device.
   */
  let team = $state(false);
  const capabilities = $derived(machines.get(scope.machineId)?.info?.capabilities ?? []);
  const teamShown = $derived(
    teamOffered({
      teamSetting: settings.agentTeam,
      connected: team || scope.api.status === 'open',
      capabilities,
      codexOffered,
    }),
  );
  const teamOn = $derived(team && teamShown);
  $effect(() => teamSetup.onMachine(scope.machineId));
  /** The chat runs on Codex, not Claude Code. */
  const codexChosen = $derived(!teamOn && shownRuntime === 'codex');
  const codexUnavailable = $derived(codexChosen && !codexOffered);
  let loadingModels = $state(false);
  const agent = $derived(agentNameOf(teamOn ? teamSetup.lead : shownRuntime));
  const RUNTIMES: { id: Runtime; label: string }[] = [
    { id: 'claude', label: 'Claude' },
    { id: 'codex', label: 'Codex' },
  ];
  const CODEX_MISSING = 'Install the Codex CLI and run codex login to use Codex here';
  /** Another runtime: its default model is preselected. */
  const chooseRuntime = (id: Runtime): void => {
    runtime = id;
    model = '';
    effort = '';
    team = false;
  };
  /** Codex names bypass after what it does there: it never asks. */
  const PERMISSION_MODES = $derived(
    codexChosen
      ? PERMISSION_MODE_OPTIONS.map((m) =>
          m.value === 'bypassPermissions' ? { ...m, label: "Don't ask permissions" } : m,
        )
      : PERMISSION_MODE_OPTIONS,
  );
  let mode = $state('default');
  let confirmBypass = $state(false);
  $effect(() => {
    if (!interaction.newChat.open) confirmBypass = false;
  });
  const chooseMode = (event: Event & { currentTarget: HTMLSelectElement }): void => {
    const value = event.currentTarget.value;
    event.currentTarget.value = mode;
    if (value === 'bypassPermissions' && mode !== value) confirmBypass = true;
    else mode = value;
  };
  let error = $state<string | null>(null);
  /** Set once a chat was created: focus goes to its composer, not back to the trigger. */
  let created = false;
  /** The message box takes the focus when it appears: when the dialog opens, not on a tab or machine change. */
  let focusMessage = $state(true);

  /** The folder the dialog was opened with, when it is on the chosen machine. */
  const given = $derived(
    (interaction.newChat.machineId ?? local.machineId) === scope.machineId
      ? interaction.newChat.cwd
      : null,
  );

  const folders = $derived.by(() => {
    const list = projects.map((p) => ({ path: p.path, label: p.displayName }));
    if (home && !list.some((f) => f.path === home)) list.push({ path: home, label: 'Home folder' });
    const mine = picked?.machineId === scope.machineId ? picked.path : null;
    const extra = [mine, given].filter((p): p is string => !!p && !list.some((f) => f.path === p));
    return [...new Set(extra)].map((p) => ({ path: p, label: p })).concat(list);
  });

  /** The folder a machine starts with: the one given, else its first project, else its home. */
  const firstFolder = (): string => given ?? projects[0]?.path ?? home ?? '';

  // Keep the original form (including clone selection) behind Yap, without
  // a second focus trap competing with the editor when Yap is restored.
  const suspended = $derived(interaction.yap?.form === interaction.newChat);
  let wasOpen = false;
  $effect(() => {
    const open = interaction.newChat.open;
    if (open && !wasOpen) {
      untrack(() => {
        const next = startMachine();
        if (interaction.newChat.runtime) {
          chooseRuntime(interaction.newChat.runtime);
          // Retry a previous empty or failed lookup when reopening from a command.
          if (!codexOffered) modelsFor = '';
        }
        mode = settings.value.defaultPermissionMode;
        teamSetup.startWith(mode);
        // A model kept from the last time is only kept on the same machine.
        if (next !== machineId) {
          models = [];
          model = '';
          effort = '';
        }
        machineId = next;
        cwd = firstFolder();
      });
      tab = 'existing';
      name = '';
      // Create in is asked again from the machine each time the dialog opens.
      createIn = '';
      github = false;
      cloning = false;
      error = null;
      made = null;
      created = false;
      focusMessage = true;
      pendingNew = null;
      pendingTeam = null;
    }
    wasOpen = open;
  });

  /**
   * Another machine chosen: its first folder and its own models (a model
   * chosen for one machine is never sent to another).
   */
  const chooseMachine = (id: string): void => {
    machineId = id;
    cwd = firstFolder();
    createIn = '';
    github = false;
    made = null;
    models = [];
    model = '';
    effort = '';
  };

  // A machine that can't make projects (or is away) offers only Existing folder.
  $effect(() => {
    if (updateHint && tab !== 'existing') tab = 'existing';
  });

  // The chosen machine was removed while the dialog is open: back to This PC (on the
  // phone, the first machine that can take a chat), with its folder.
  $effect(() => {
    if (!interaction.newChat.open || scopes.get(machineId)) return;
    untrack(() => {
      // A folder made there whose chat did not start: say it can't be started now.
      const left = made;
      const gone = machineId;
      chooseMachine(isPhone ? startMachine() : local.machineId);
      if (left?.machineId === gone) error = removedText(left);
    });
  });

  /** The folder the models are asked for: the chosen one, else where a new project goes. */
  const modelsAt = $derived(cwd || createIn);
  let modelsFor = '';
  let modelRequest = 0;
  $effect(() => {
    if (!interaction.newChat.open || !modelsAt) return;
    const ask = scope.interaction;
    const at = modelsAt;
    const key = `${scope.machineId}\n${at}`;
    if (modelsFor === key) return;
    modelsFor = key;
    const request = ++modelRequest;
    loadingModels = true;
    ask
      .models(at)
      .then((list) => {
        if (request === modelRequest && modelsAt === at && scope.interaction === ask) models = list;
      })
      .catch(() => {})
      .finally(() => {
        if (request === modelRequest) loadingModels = false;
      });
  });

  /** A folder chosen with Browse… (or a made one) joins its machine's list, selected. */
  const pickFolder = (path: string, on = scope.machineId): void => {
    picked = { machineId: on, path };
    cwd = path;
  };

  /** New project's and Clone's drafts (their folder does not exist yet). */
  const draftKey = $derived(
    tab === 'existing'
      ? newChatDraftKey(cwd)
      : `new:${tab === 'new' ? 'project' : 'clone'}:${scope.machineId}`,
  );
  const composerCwd = $derived(tab === 'existing' ? cwd : createIn);

  /**
   * The id of a new chat for a machine that's away, kept until its first
   * message is queued (or the machine or folder changes): sending again after
   * a lost reply asks for the same chat, which the machine makes only once.
   */
  let pendingNew: { machineId: string; cwd: string; sessionId: string; codex: boolean } | null =
    null;
  const pendingIdFor = (on: string, at: string, model?: string): string => {
    const codex = isCodexModel(model);
    if (pendingNew?.machineId !== on || pendingNew.cwd !== at || pendingNew.codex !== codex) {
      pendingNew = { machineId: on, cwd: at, sessionId: newChatSessionId(model), codex };
    }
    return pendingNew.sessionId;
  };

  /**
   * The ids of a team being started, kept until it starts (or the machine or
   * folder changes): sending again after a lost reply asks for the same team.
   */
  let pendingTeam: { machineId: string; cwd: string; claudeId: string; codexId: string } | null =
    null;

  /** Starts a Claude + Codex team in `at` and opens it on its lead (`chats.createTeam`). */
  const startTeam = async ({ target, text, chat }: Send, at: string): Promise<void> => {
    const claudeModel = requestedModel(pickedModel(claudeRows, teamSetup.claude));
    const codexModel = requestedModel(pickedModel(codexRows, teamSetup.codex));
    if (pendingTeam?.machineId !== target.machineId || pendingTeam.cwd !== at)
      pendingTeam = {
        machineId: target.machineId,
        cwd: at,
        claudeId: newChatSessionId(claudeModel || undefined),
        codexId: newChatSessionId(codexModel || 'codex:default'),
      };
    const request = teamSetup.request({
      cwd: at,
      text,
      images: chat.images ?? [],
      claudeId: pendingTeam.claudeId,
      codexId: pendingTeam.codexId,
      ...(claudeModel ? { claudeModel } : {}),
      ...(codexModel ? { codexModel } : {}),
    });
    const id = await target.chats.createTeam(request, target.machineId, teamSetup.seed());
    pendingTeam = null;
    created = true;
    lastUsed = target.machineId;
    target.interaction.focusComposer(id);
    tabs.openTab({ machineId: target.machineId, sessionId: id });
    interaction.closeNewChat();
  };

  /** Starts the chat in `at` and opens it; throws what `chats.create` throws. */
  const startChat = async (send: Send, at: string): Promise<void> => {
    if (teamOn) return startTeam(send, at);
    const { target, chat } = send;
    // A connected machine names the chat itself, as it always has. The test is
    // `chats.create`'s own (its link isn't open), so an id is kept exactly when
    // the message waits on this device.
    const sessionId =
      target.api.status !== 'open' ? pendingIdFor(target.machineId, at, chat.model) : undefined;
    const id = await target.chats
      .create({ cwd: at, ...chat, ...(sessionId ? { sessionId } : {}) })
      .catch((err: unknown) => {
        noteMissingClaude(target, err);
        throw err;
      });
    pendingNew = null;
    created = true;
    lastUsed = target.machineId;
    if (isEmptySend(send)) carryDraft(target.interaction, send.draftKey, id);
    target.interaction.focusComposer(id);
    tabs.openTab({ machineId: target.machineId, sessionId: id });
    interaction.closeNewChat();
  };

  const startInFolder = async (send: Send, at = cwd): Promise<boolean> => {
    if (!at) {
      error = 'Choose a folder for the chat first.';
      return false;
    }
    try {
      await startChat(send, at);
      return true;
    } catch (err) {
      error = errorText(err);
      return false;
    }
  };

  /** Makes the project, then starts the chat in it (`startInMade`). */
  const startProject = async (send: Send): Promise<boolean> => {
    if (!name || !createIn) {
      error = name ? 'Choose where to create the project first.' : 'Name the project first.';
      return false;
    }
    // The hint under the name already says what is wrong with it.
    if (nameProblem(name)) return false;
    const { target } = send;
    const called = name;
    let result: Result<'projects.create'>;
    try {
      result = await projectsApi(target.api).create({
        createIn,
        name: called,
        github,
        ...(isCodexModel(send.chat.model) ? { model: send.chat.model } : {}),
      });
    } catch (err) {
      noteMissingClaude(target, err);
      error = errorText(err);
      return false;
    }
    return startInFolderMade(send, { name: called, ...result });
  };

  /** Clones the repo chosen in the Clone tab (which shows the progress), then starts the chat in it. */
  const startClone = async (send: Send): Promise<boolean> => {
    let cloned: MadeFolder | null;
    try {
      cloned = (await cloneTab?.submit(send)) ?? null;
    } catch (err) {
      noteMissingClaude(send.target, err);
      error = errorText(err);
      return false;
    }
    return cloned ? startInFolderMade(send, cloned) : false;
  };

  /** Starts the chat in a folder just made; when it doesn't start, the alert offers Start there. */
  const startInFolderMade = async (send: Send, folder: MadeFolder): Promise<boolean> => {
    made = await startInMade(send, folder, (at) => startChat(send, at));
    if (made) error = notStartedText(made);
    return !made;
  };

  /** Start there: back on the folder's machine, the folder selected in Existing folder. */
  const startThere = (): void => {
    const left = made;
    const target = left && scopes.get(left.machineId);
    if (!left) return;
    if (!target) {
      made = null;
      error = removedText(left);
      return;
    }
    moveDraft(target.interaction, left);
    if (left.machineId !== scope.machineId) chooseMachine(left.machineId);
    pickFolder(left.path, left.machineId);
    focusMessage = true;
    tab = 'existing';
    made = null;
    error = null;
  };

  /** Sends the first message the way the open tab starts a chat. */
  const create = async (text: string, images: ImageRef[]): Promise<boolean> => {
    error = null;
    made = null;
    const send = sendOf({
      target: scope,
      draftKey,
      text,
      images,
      model: chosenModel,
      mode,
      effort: chosenEffort,
    });
    if (teamOn) {
      // Before a project or clone is made: what the team would refuse anyway.
      try {
        if (scope.api.status !== 'open')
          throw new Error('Connect to this machine to start a team.');
        teamSetup.check(text);
      } catch (err) {
        error = errorText(err);
        return false;
      }
    }
    if (tab === 'new') return startProject(send);
    if (tab === 'clone') return startClone(send);
    return startInFolder(send);
  };

  /** `/model` and `/permissions` in the first message open this dialog's pickers (R25). */
  const onControl = (control: Control): string | null => {
    if (control === 'mcp') return 'MCP servers can be managed once the chat has started.';
    if (control === 'login') return 'Type /login in the chat once it has started.';
    if (control === 'logout') return 'Type /logout in the chat once it has started.';
    if (control === 'effort' && !teamOn && effortLevels.length === 0) {
      return 'This model has no effort levels to choose from.';
    }
    if (control === 'plan' && codexChosen) {
      mode = 'plan';
      return null;
    }
    if (teamOn && (control === 'model' || control === 'permissionMode' || control === 'effort')) {
      const field = control === 'permissionMode' ? 'mode' : control;
      document.getElementById(`new-chat-team-${teamSetup.lead}-${field}`)?.focus();
      return null;
    }
    if (control !== 'model' && control !== 'permissionMode' && control !== 'effort')
      return 'Start the chat first.';
    const id =
      control === 'model'
        ? 'new-chat-model'
        : control === 'effort'
          ? 'new-chat-effort'
          : 'new-chat-mode';
    document.getElementById(id)?.focus();
    return null;
  };

  /**
   * Start without a message: a connected machine whose service starts a chat
   * without one (an older one would send the empty text), never a team (its
   * first message is the team's first turn).
   */
  const emptyOffered = $derived(
    !teamOn &&
      scope.api.status === 'open' &&
      (onThisPc || capabilities.includes(CHAT_CREATE_EMPTY_CAPABILITY)),
  );
  let startingEmpty = $state(false);
  const startEmpty = async (): Promise<void> => {
    if (startingEmpty) return;
    startingEmpty = true;
    try {
      await create('', []);
    } finally {
      startingEmpty = false;
    }
  };
  const sendBlocked = $derived(
    codexUnavailable || (tab === 'new' && !!name && !!nameProblem(name)),
  );

  const selectClass = 'bg-background h-8 w-full min-w-0 rounded-md border px-2 text-sm';
</script>

<Dialog.Root
  open={interaction.newChat.open && !suspended}
  onOpenChange={(open) => {
    if (!open) interaction.closeNewChat();
  }}
>
  <Dialog.Content
    {suspended}
    class="max-h-[calc(100dvh-2rem)] gap-4 p-5 sm:max-w-xl"
    onCloseAutoFocus={(e) => {
      if (created) e.preventDefault();
    }}
  >
    {#snippet fixedHeader()}
      <Dialog.Header class="pr-10">
        <Dialog.Title class="text-base">New chat</Dialog.Title>
        <Dialog.Description class="text-xs"
          >{teamOn
            ? 'Claude Code and Codex start together in the folder you choose, as a team.'
            : codexChosen
              ? 'Codex starts in the folder you choose, with your Codex settings and login.'
              : 'Claude Code starts in the folder you choose, with your Claude Code settings.'}</Dialog.Description
        >
      </Dialog.Header>
    {/snippet}

    {#if noMachine}
      <div role="note" class="grid justify-items-start gap-2 text-sm">
        <p>
          {nothingPaired
            ? 'Add a machine to start a chat on it.'
            : 'None of your machines is on. Turn one on, or add another.'}
        </p>
        <Button size="sm" onclick={addMachine}>Add machine…</Button>
      </div>
    {:else}
      {#if machines.several || isPhone}
        <div class="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-xs">
          <label for="new-chat-machine" class="text-muted-foreground">Machine</label>
          <select
            id="new-chat-machine"
            disabled={cloning}
            class={selectClass}
            value={scope.machineId}
            onchange={(e) => {
              focusMessage = false;
              chooseMachine(e.currentTarget.value);
            }}
          >
            {#if !choices.some((m) => m.id === scope.machineId)}
              <option value={scope.machineId}>{machineNameOf(machines, scope.machineId)}</option>
            {/if}
            {#each choices as m (m.id)}
              <option value={m.id} disabled={m.disabled}>{m.label}</option>
            {/each}
          </select>
        </div>
      {/if}

      <div role="tablist" aria-label="Start from" class="-mb-2 flex gap-1 border-b text-xs">
        {#each TABS as t (t.id)}
          <button
            type="button"
            role="tab"
            id="new-chat-tab-{t.id}"
            aria-selected={tab === t.id}
            aria-controls="new-chat-panel"
            disabled={(t.id !== 'existing' && !!updateHint) || (cloning && t.id !== tab)}
            title={t.id === 'existing' ? undefined : (updateHint ?? undefined)}
            class="-mb-px border-b-2 px-2.5 py-1.5 disabled:opacity-50 {tab === t.id
              ? 'border-primary text-foreground'
              : 'text-muted-foreground hover:text-foreground border-transparent'}"
            onclick={() => {
              focusMessage = false;
              tab = t.id;
            }}>{t.label}</button
          >
        {/each}
      </div>

      <div
        id="new-chat-panel"
        role="tabpanel"
        aria-labelledby="new-chat-tab-{tab}"
        class="grid gap-2"
      >
        {#if tab === 'existing'}
          <ExistingFolderTab
            {folders}
            bind:cwd
            {onThisPc}
            api={projectsOf}
            {machineName}
            {home}
            blocked={updateHint}
            onPick={pickFolder}
          />
        {:else if tab === 'new'}
          {#key scope.machineId}
            <NewProjectTab
              bind:name
              bind:createIn
              bind:github
              api={projectsOf}
              {onThisPc}
              {machineName}
              platform={machines.get(scope.machineId)?.info?.platform}
              {home}
            />
          {/key}
        {:else}
          {#key scope.machineId}
            <CloneTab
              bind:this={cloneTab}
              bind:busy={cloning}
              bind:createIn
              api={projectsOf}
              thisPc={localProjects}
              {onThisPc}
              {machineName}
              {home}
              startIn={startInFolder}
            />
          {/key}
        {/if}
      </div>

      <div class="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 text-xs">
        <span id="new-chat-runtime-label" class="text-muted-foreground">Agent</span>
        <div
          role="radiogroup"
          aria-labelledby="new-chat-runtime-label"
          class="bg-muted flex w-full min-w-0 gap-0.5 rounded-md p-0.5"
        >
          {#each RUNTIMES as r (r.id)}
            {@const off = r.id === 'codex' && !codexOffered}
            <label
              title={off ? CODEX_MISSING : undefined}
              class="text-muted-foreground has-[:checked]:bg-background has-[:checked]:text-foreground has-[:focus-visible]:ring-ring flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded px-3 py-1 text-sm has-[:checked]:shadow-sm has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 has-[:focus-visible]:ring-2"
            >
              <input
                type="radio"
                name="new-chat-runtime"
                value={r.id}
                class="sr-only"
                checked={!teamOn && shownRuntime === r.id}
                disabled={off}
                aria-describedby={off ? 'new-chat-codex-missing' : undefined}
                onchange={() => chooseRuntime(r.id)}
              />
              <svg
                viewBox="0 0 24 24"
                class="size-3.5 shrink-0"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d={r.id === 'codex' ? providerMarks.openai : providerMarks.claude} />
              </svg>
              <span class="truncate">{r.label}</span>
            </label>
          {/each}
          {#if teamShown}
            <label
              class="text-muted-foreground has-[:checked]:bg-background has-[:checked]:text-foreground has-[:focus-visible]:ring-ring flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded px-3 py-1 text-sm has-[:checked]:shadow-sm has-[:focus-visible]:ring-2"
            >
              <input
                type="radio"
                name="new-chat-runtime"
                value="team"
                class="sr-only"
                checked={teamOn}
                onchange={() => (team = true)}
              />
              <svg
                viewBox="0 0 24 24"
                class="size-3.5 shrink-0"
                fill="currentColor"
                aria-hidden="true"><path d={providerMarks.claude} /></svg
              ><svg
                viewBox="0 0 24 24"
                class="-ml-1 size-3.5 shrink-0"
                fill="currentColor"
                aria-hidden="true"><path d={providerMarks.openai} /></svg
              >
              <span class="truncate">Claude + Codex</span>
            </label>
          {/if}
          {#if !codexOffered}
            <span id="new-chat-codex-missing" class="sr-only">{CODEX_MISSING}</span>
          {/if}
        </div>

        {#if !teamOn}
          <label for="new-chat-model" class="text-muted-foreground">Model</label>
          <select
            id="new-chat-model"
            disabled={codexUnavailable}
            class={selectClass}
            value={selected}
            onchange={(e) => (model = e.currentTarget.value)}
          >
            {#if codexUnavailable}
              <option value=""
                >{loadingModels ? 'Checking Codex models…' : 'Codex unavailable'}</option
              >
            {:else if runtimeRows.length === 0}
              <option value="">Claude Code's default</option>
            {/if}
            {#each runtimeRows as m (m.value)}
              <option value={m.value} title={m.description}
                >{modelLabel(m.displayName || m.value)}</option
              >
            {/each}
          </select>

          {#if effortLevels.length > 0}
            <label for="new-chat-effort" class="text-muted-foreground">Effort</label>
            <select
              id="new-chat-effort"
              class={selectClass}
              value={chosenEffort}
              onchange={(e) => (effort = e.currentTarget.value)}
            >
              <option value="">Default effort</option>
              {#each effortLevels as level (level)}
                <option value={level}>{level}</option>
              {/each}
            </select>
          {/if}

          <label for="new-chat-mode" class="text-muted-foreground">Permission mode</label>
          <select id="new-chat-mode" class={selectClass} value={mode} onchange={chooseMode}>
            {#each PERMISSION_MODES as m (m.value)}
              <option value={m.value}>{m.label}</option>
            {/each}
          </select>
        {/if}
      </div>

      {#if teamOn}
        <TeamSetup
          {claudeRows}
          {codexRows}
          smart={capabilities.includes(SMART_TEAM_CAPABILITY)}
          goals={capabilities.includes(TEAM_GOAL_CAPABILITY)}
        />
      {/if}

      {#if codexUnavailable && !loadingModels}
        <p role="note" class="rounded-md bg-amber-500/15 px-2 py-1.5 text-xs">
          No Codex models are available on {machineName}. Choose another agent or machine to start a
          chat.
        </p>
      {/if}

      {#if buildFlags.apiKeyOnly && !settings.hasApiKey && !codexChosen}
        <p role="note" class="rounded-md bg-amber-500/15 px-2 py-1.5 text-xs">
          This build of Threadgarden runs chats only on an Anthropic API key. Add your key first.
          <button
            type="button"
            class="underline underline-offset-2"
            onclick={() => {
              interaction.settingsSection = 'agents';
              interaction.settingsOpen = true;
            }}>Open settings</button
          >
        </p>
      {/if}

      {#if error}
        <p class="text-destructive text-xs" role="alert">
          {error}
          {#if made}
            <button type="button" class="underline underline-offset-2" onclick={startThere}
              >Start there</button
            >
          {/if}
        </p>
      {/if}

      {#key `${scope.machineId}\n${draftKey}`}
        <InScope {scope}>
          <Composer
            {draftKey}
            cwd={composerCwd}
            commandScope={{ cwd: composerCwd }}
            yapModel={teamOn
              ? teamSetup.lead === 'codex'
                ? pickedModel(codexRows, teamSetup.codex)
                : pickedModel(claudeRows, teamSetup.claude)
              : selected}
            agentName={agent}
            teamMentions={teamOn}
            teamGoals={teamOn && capabilities.includes(TEAM_GOAL_CAPABILITY)}
            label="First message"
            placeholder={teamOn ? 'What should the team do?' : `What should ${agent} do?`}
            autofocus={focusMessage}
            {sendBlocked}
            onSubmit={create}
            {onControl}
          />
        </InScope>
      {/key}
      {#if emptyOffered}
        <div class="-mt-2 flex justify-end">
          <Button
            variant="ghost"
            size="sm"
            class="text-muted-foreground h-7 text-xs"
            disabled={startingEmpty || cloning || sendBlocked}
            title="Open the chat now and write the first message there. {agent} is asked nothing until then."
            onclick={startEmpty}>Start without a message</Button
          >
        </div>
      {/if}
    {/if}
  </Dialog.Content>
</Dialog.Root>

<BypassPermissionsDialog
  agentName={agent}
  bind:open={confirmBypass}
  onConfirm={() => {
    mode = 'bypassPermissions';
  }}
/>
