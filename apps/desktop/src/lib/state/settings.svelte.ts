import { settingsDefaults, type Settings, type SettingsPatch } from '@threadgarden/protocol';
import {
  appearanceOf,
  cacheAppearance,
  readCachedAppearance,
  type Appearance,
} from '../appearance';
import {
  SCALE_KEY,
  SCALE_STEP,
  applyScale,
  cacheScale,
  clampScale,
  readCachedScale,
} from '../interface-scale';
import { apiKey, isPhone } from '../native';
import { quietly, type Api } from './api';
import type { SidePanel } from './workspaces.svelte';

export const COLUMNS_KEY = 'columns';
export const COLLAPSED_KEY = 'columns.collapsed';
/** `uiState` key of the Activity panel's visibility (spec v1.1 §2). */
export const ACTIVITY_KEY = 'activity.open';
/** `uiState` key of the Files panel's visibility (it shares the right side with Activity). */
export const FILES_KEY = 'files.open';
/** `uiState` key of the Git panel's visibility (it shares the right side with Activity and Files). */
export const GIT_KEY = 'git.open';
/** `uiState` key of the Processes panel's visibility (in the same place as the other side panels). */
export const PROCESSES_KEY = 'processes.open';
/** `uiState` key of the Tasks panel's visibility (the agent's to-do list, with the other side panels). */
export const TASKS_KEY = 'tasks.open';
/** `uiState` key of the Git panel's History section being open. */
export const GIT_HISTORY_KEY = 'git.historyOpen';
/** `uiState` key of the Files panel's "Show hidden" (gitignored entries, `.git`, `node_modules`). */
export const HIDDEN_FILES_KEY = 'files.showHidden';
/** `uiState` key of the file editor's "Wrap lines". */
export const WRAP_KEY = 'files.wrap';
/** `uiState` key of the side panel's width (Files and Activity share it). */
export const SIDE_PANEL_KEY = 'sidePanel.width';
/** `uiState` key of "Format files on save". */
export const FORMAT_ON_SAVE_KEY = 'files.formatOnSave';
export const AGENT_TEAM_KEY = 'experimental.agentTeam';
/** `uiState` key of "Show blame on the current line". */
export const BLAME_INLINE_KEY = 'files.blameInline';
/** `uiState` key of the file tab's Blame toggle (the gutter), for the whole app. */
export const BLAME_GUTTER_KEY = 'files.blameGutter';
/** `uiState` key of "Copy replies as Markdown". */
export const COPY_MARKDOWN_KEY = 'chat.copyMarkdown';
/** Column widths are written this long after the last change (dragging fires many). */
export const COLUMNS_SAVE_DELAY_MS = 300;
export type ColumnWidths = Record<string, number>;
export type CollapsedColumns = Record<string, boolean>;

/** Where Threadgarden's optional API key lives (the OS credential store; a fake in tests). */
export type KeyStore = typeof apiKey;

/** The idle-reclaim setting's range in minutes (0 disables reclaiming). */
export const IDLE_MINUTES_MAX = 1440;

export class SettingsState {
  /**
   * Starts from the appearance this webview remembers (theme, accent, styles,
   * fonts), so the first paint has it; the service's copy replaces it on load.
   */
  value = $state<Settings>({ ...settingsDefaults, ...readCachedAppearance() });
  loaded = $state(false);
  /**
   * The appearance being tried in the Settings dialog: the whole app shows it
   * until Save (which saves it as usual) or the dialog closes (which clears
   * it). Never sent to the service and never cached.
   */
  preview = $state<Appearance | null>(null);
  /** The appearance the app shows: the preview while there is one, else the saved settings. */
  appearance: Appearance = $derived(this.preview ?? appearanceOf(this.value));
  /** Persisted column widths in px by column name. */
  columnWidths = $state<ColumnWidths>({});
  /** Persisted collapsed flags by column name. */
  collapsed = $state<CollapsedColumns>({});
  /**
   * Interface size on top of the 17 px base (`uiState` key `interface.scale`).
   * Starts from the copy this webview remembers, so the first paint has it.
   */
  scale = $state(readCachedScale());

  /**
   * Whether the side panel chosen last, in any chat, is Activity. Each chat
   * keeps its own panel once it has one (`WorkspacesState.panelOf`); a chat
   * with none yet shows the last choice (editor follow-ups §1). Remembered in `uiState`.
   */
  activityOpen = $state(true);

  /**
   * Whether the side panel chosen last is Files, in Activity's place: the
   * right side shows one of them at a time. Remembered in `uiState`.
   */
  filesOpen = $state(false);

  /** Whether the side panel chosen last is Git, in their place. Remembered in `uiState`. */
  gitOpen = $state(false);

  /** Whether the side panel chosen last is Processes, in their place. Remembered in `uiState`. */
  processesOpen = $state(false);

  /** Whether the side panel chosen last is Tasks, in their place. Remembered in `uiState`. */
  tasksOpen = $state(false);

  /** The Git panel's History is open (it starts collapsed). Remembered in `uiState`. */
  gitHistoryOpen = $state(false);

  /** The Files panel shows gitignored entries, `.git` and `node_modules` too. */
  showHiddenFiles = $state(false);

  /** The file editor wraps long lines (at first on the phone, whose screen is narrow). */
  wrapLines = $state(isPhone);

  /** The side panel's width in px, as dragged (null: the default, 18rem). See `side-panel.ts`. */
  sidePanelWidth = $state<number | null>(null);
  /**
   * Saving a file formats it first with the project's formatter and ESLint
   * (spec "Format on save"); on until turned off. Remembered in `uiState`.
   */
  formatOnSave = $state(true);
  agentTeam = $state(false);
  /** Blame at the end of the cursor's line in the file editor; on until turned off. */
  blameInline = $state(true);
  /** The file editor's blame gutter (the Blame toggle), in every file tab. */
  blameGutter = $state(false);
  /** Copying part of a reply puts its Markdown on the clipboard (`markdown-copy.ts`); on until turned off. */
  copyMarkdown = $state(true);

  /** An API key is stored (spec §5.5); the key itself never leaves the credential store and the service. */
  hasApiKey = $state(false);

  private api: Api | null = null;
  private keys: KeyStore = apiKey;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private sidePanelTimer: ReturnType<typeof setTimeout> | undefined;

  init = (api: Api, keys: KeyStore = apiKey): void => {
    this.api = api;
    this.keys = keys;
    api.onReconnect(() => this.load());
    // The service keeps the key in memory only: hand it over after every hello.
    api.onOpen(() => this.sendStoredKey());
    if (api.status === 'open') quietly(this.sendStoredKey());
  };

  /** Sends the key from the credential store, if any, to the service. */
  sendStoredKey = async (): Promise<void> => {
    const key = await this.keys.get();
    this.hasApiKey = key !== null;
    if (key !== null && this.api) await this.api.request('auth.setApiKey', { key });
  };

  /** Refreshes `hasApiKey` from the credential store. */
  checkApiKey = async (): Promise<void> => {
    this.hasApiKey = (await this.keys.get()) !== null;
  };

  /** Stores the key in the OS credential store, then hands it to the service for new sessions. */
  saveApiKey = async (key: string): Promise<void> => {
    const k = key.trim();
    if (!k) throw new Error('Enter an API key.');
    await this.keys.set(k);
    this.hasApiKey = true;
    await this.api?.request('auth.setApiKey', { key: k });
  };

  /** Removes the key everywhere: new sessions inherit Claude Code's own authentication again. */
  removeApiKey = async (): Promise<void> => {
    await this.keys.clear();
    this.hasApiKey = false;
    await this.api?.request('auth.setApiKey', { key: null });
  };

  load = async (): Promise<void> => {
    if (!this.api) return;
    // Defaults fill in what an older service does not send yet (v1.3 appearance).
    this.value = { ...settingsDefaults, ...(await this.api.request('settings.get', {})) };
    this.loaded = true;
    cacheAppearance(this.value);
  };

  update = async (patch: SettingsPatch): Promise<void> => {
    if (!this.api) return;
    this.value = { ...settingsDefaults, ...(await this.api.request('settings.set', patch)) };
    cacheAppearance(this.value);
  };

  setAgentTeam = async (on: boolean): Promise<void> => {
    if (on === this.agentTeam || !this.api) return;
    await this.api.request('uiState.set', { key: AGENT_TEAM_KEY, value: on });
    this.agentTeam = on;
  };

  restoreColumns = async (): Promise<void> => {
    if (!this.api) return;
    try {
      const { value } = await this.api.request('uiState.get', { key: COLUMNS_KEY });
      if (value && typeof value === 'object') {
        const widths: ColumnWidths = {};
        for (const [k, w] of Object.entries(value)) if (typeof w === 'number') widths[k] = w;
        this.columnWidths = widths;
      }
    } catch {
      // Defaults are fine.
    }
    try {
      const { value } = await this.api.request('uiState.get', { key: COLLAPSED_KEY });
      if (value && typeof value === 'object') {
        const flags: CollapsedColumns = {};
        for (const [k, v] of Object.entries(value)) if (typeof v === 'boolean') flags[k] = v;
        this.collapsed = flags;
      }
    } catch {
      // Expanded is fine.
    }
  };

  /** Loads the persisted interface size (the local copy stays when there is none). */
  restoreScale = async (): Promise<void> => {
    if (!this.api) return;
    try {
      const { value } = await this.api.request('uiState.get', { key: SCALE_KEY });
      if (typeof value === 'number' && Number.isFinite(value)) {
        this.scale = clampScale(value);
        applyScale(this.scale);
        cacheScale(this.scale);
      }
    } catch {
      // The local copy (or 100 %) is fine.
    }
  };

  /**
   * Loads the remembered Activity panel visibility (open when there is none),
   * then the Files panel's, which shares its place.
   */
  restoreActivity = async (): Promise<void> => {
    if (!this.api) return;
    try {
      const { value } = await this.api.request('uiState.get', { key: ACTIVITY_KEY });
      if (typeof value === 'boolean') this.activityOpen = value;
    } catch {
      // Open is fine.
    }
    await Promise.all([this.restoreFiles(), this.restoreSidePanel()]);
  };

  /** Loads the side panel's width (the default when none). */
  private restoreSidePanel = async (): Promise<void> => {
    if (!this.api) return;
    try {
      const { value } = await this.api.request('uiState.get', { key: SIDE_PANEL_KEY });
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        this.sidePanelWidth = Math.round(value);
      }
    } catch {
      // The default is fine.
    }
  };

  /** Loads the remembered Files panel visibility and its "Show hidden" (both off when none). */
  private restoreFiles = async (): Promise<void> => {
    if (!this.api) return;
    try {
      const [
        open,
        hidden,
        wrap,
        format,
        blameInline,
        blameGutter,
        git,
        history,
        processes,
        team,
        copyMarkdown,
        tasks,
      ] = await Promise.all([
        this.api.request('uiState.get', { key: FILES_KEY }),
        this.api.request('uiState.get', { key: HIDDEN_FILES_KEY }),
        this.api.request('uiState.get', { key: WRAP_KEY }),
        this.api.request('uiState.get', { key: FORMAT_ON_SAVE_KEY }),
        this.api.request('uiState.get', { key: BLAME_INLINE_KEY }),
        this.api.request('uiState.get', { key: BLAME_GUTTER_KEY }),
        this.api.request('uiState.get', { key: GIT_KEY }),
        this.api.request('uiState.get', { key: GIT_HISTORY_KEY }),
        this.api.request('uiState.get', { key: PROCESSES_KEY }),
        this.api.request('uiState.get', { key: AGENT_TEAM_KEY }),
        this.api.request('uiState.get', { key: COPY_MARKDOWN_KEY }),
        this.api.request('uiState.get', { key: TASKS_KEY }),
      ]);
      // One panel at a time: Activity wins a tie (it was there first), then Files.
      if (open.value === true && !this.activityOpen) this.filesOpen = true;
      if (git.value === true && !this.activityOpen && !this.filesOpen) this.gitOpen = true;
      if (processes.value === true && !this.activityOpen && !this.filesOpen && !this.gitOpen) {
        this.processesOpen = true;
      }
      if (tasks.value === true && this.lastPanel === null) this.tasksOpen = true;
      this.agentTeam = team.value === true;
      if (typeof history.value === 'boolean') this.gitHistoryOpen = history.value;
      if (typeof hidden.value === 'boolean') this.showHiddenFiles = hidden.value;
      if (typeof wrap.value === 'boolean') this.wrapLines = wrap.value;
      if (typeof format.value === 'boolean') this.formatOnSave = format.value;
      if (typeof blameInline.value === 'boolean') this.blameInline = blameInline.value;
      if (typeof blameGutter.value === 'boolean') this.blameGutter = blameGutter.value;
      if (typeof copyMarkdown.value === 'boolean') this.copyMarkdown = copyMarkdown.value;
    } catch {
      // Closed and hiding is fine.
    }
  };

  /** The side panel chosen last (none: null). */
  get lastPanel(): SidePanel {
    return this.activityOpen
      ? 'activity'
      : this.filesOpen
        ? 'files'
        : this.gitOpen
          ? 'git'
          : this.processesOpen
            ? 'processes'
            : this.tasksOpen
              ? 'tasks'
              : null;
  }

  /** A chat's side panel was chosen: remembered as the last choice. */
  setLastPanel = (panel: SidePanel): void => {
    if (panel === 'files') this.setFilesOpen(true);
    else if (panel === 'activity') this.setActivityOpen(true);
    else if (panel === 'git') this.setGitOpen(true);
    else if (panel === 'processes') this.setProcessesOpen(true);
    else if (panel === 'tasks') this.setTasksOpen(true);
    else {
      this.setActivityOpen(false);
      this.setFilesOpen(false);
      this.setGitOpen(false);
      this.setProcessesOpen(false);
      this.setTasksOpen(false);
    }
  };

  /** Shows or hides the Activity panel and remembers it; showing it hides the others. */
  setActivityOpen = (open: boolean): void => {
    if (open) {
      this.setFilesOpen(false);
      this.setGitOpen(false);
      this.setProcessesOpen(false);
      this.setTasksOpen(false);
    }
    if (open === this.activityOpen) return;
    this.activityOpen = open;
    if (this.api) quietly(this.api.request('uiState.set', { key: ACTIVITY_KEY, value: open }));
  };

  /** Shows or hides the Files panel and remembers it; showing it hides the others. */
  setFilesOpen = (open: boolean): void => {
    if (open) {
      this.setActivityOpen(false);
      this.setGitOpen(false);
      this.setProcessesOpen(false);
      this.setTasksOpen(false);
    }
    if (open === this.filesOpen) return;
    this.filesOpen = open;
    if (this.api) quietly(this.api.request('uiState.set', { key: FILES_KEY, value: open }));
  };

  /** Shows or hides the Git panel and remembers it; showing it hides the others. */
  setGitOpen = (open: boolean): void => {
    if (open) {
      this.setActivityOpen(false);
      this.setFilesOpen(false);
      this.setProcessesOpen(false);
      this.setTasksOpen(false);
    }
    if (open === this.gitOpen) return;
    this.gitOpen = open;
    if (this.api) quietly(this.api.request('uiState.set', { key: GIT_KEY, value: open }));
  };

  /** Shows or hides the Processes panel and remembers it; showing it hides the others. */
  setProcessesOpen = (open: boolean): void => {
    if (open) {
      this.setActivityOpen(false);
      this.setFilesOpen(false);
      this.setGitOpen(false);
      this.setTasksOpen(false);
    }
    if (open === this.processesOpen) return;
    this.processesOpen = open;
    if (this.api) quietly(this.api.request('uiState.set', { key: PROCESSES_KEY, value: open }));
  };

  /** Shows or hides the Tasks panel and remembers it; showing it hides the others. */
  setTasksOpen = (open: boolean): void => {
    if (open) {
      this.setActivityOpen(false);
      this.setFilesOpen(false);
      this.setGitOpen(false);
      this.setProcessesOpen(false);
    }
    if (open === this.tasksOpen) return;
    this.tasksOpen = open;
    if (this.api) quietly(this.api.request('uiState.set', { key: TASKS_KEY, value: open }));
  };

  /** Opens or collapses the Git panel's History, and remembers it. */
  setGitHistoryOpen = (open: boolean): void => {
    if (open === this.gitHistoryOpen) return;
    this.gitHistoryOpen = open;
    if (this.api) quietly(this.api.request('uiState.set', { key: GIT_HISTORY_KEY, value: open }));
  };

  /** Wraps long lines in the file editor, or not, and remembers it. */
  setWrapLines = (wrap: boolean): void => {
    if (wrap === this.wrapLines) return;
    this.wrapLines = wrap;
    if (this.api) quietly(this.api.request('uiState.set', { key: WRAP_KEY, value: wrap }));
  };

  /** Formats files on save, or not, and remembers it. */
  setFormatOnSave = (on: boolean): void => {
    if (on === this.formatOnSave) return;
    this.formatOnSave = on;
    if (this.api) quietly(this.api.request('uiState.set', { key: FORMAT_ON_SAVE_KEY, value: on }));
  };

  /** Shows blame on the cursor's line in the file editor, or not, and remembers it. */
  setBlameInline = (on: boolean): void => {
    if (on === this.blameInline) return;
    this.blameInline = on;
    if (this.api) quietly(this.api.request('uiState.set', { key: BLAME_INLINE_KEY, value: on }));
  };

  /** Copies chat selections as Markdown, or leaves copying to the browser, and remembers it. */
  setCopyMarkdown = (on: boolean): void => {
    if (on === this.copyMarkdown) return;
    this.copyMarkdown = on;
    if (this.api) quietly(this.api.request('uiState.set', { key: COPY_MARKDOWN_KEY, value: on }));
  };

  /** Shows the blame gutter in file tabs, or not, and remembers it. */
  setBlameGutter = (on: boolean): void => {
    if (on === this.blameGutter) return;
    this.blameGutter = on;
    if (this.api) quietly(this.api.request('uiState.set', { key: BLAME_GUTTER_KEY, value: on }));
  };

  /** Shows or hides the ignored entries in the Files panel and remembers it. */
  setShowHiddenFiles = (show: boolean): void => {
    if (show === this.showHiddenFiles) return;
    this.showHiddenFiles = show;
    if (this.api) quietly(this.api.request('uiState.set', { key: HIDDEN_FILES_KEY, value: show }));
  };

  /** Sets the interface size (clamped to 80 %–150 %), applies it and persists it. */
  setScale = (scale: number): void => {
    const next = clampScale(scale);
    applyScale(next);
    if (next === this.scale) return;
    this.scale = next;
    cacheScale(next);
    if (this.api) quietly(this.api.request('uiState.set', { key: SCALE_KEY, value: next }));
  };

  /** One 10 % step larger (`1`) or smaller (`-1`). */
  stepScale = (direction: 1 | -1): void => this.setScale(this.scale + direction * SCALE_STEP);

  /** Updates a width immediately; the write to the service is debounced. */
  setColumnWidth = (name: string, px: number): void => {
    this.columnWidths = { ...this.columnWidths, [name]: Math.round(px) };
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      if (!this.api) return;
      quietly(
        this.api.request('uiState.set', { key: COLUMNS_KEY, value: { ...this.columnWidths } }),
      );
    }, COLUMNS_SAVE_DELAY_MS);
  };

  /** Sets the side panel's width (null: back to the default); the write is debounced. */
  setSidePanelWidth = (px: number | null): void => {
    const next = px === null ? null : Math.round(px);
    if (next === this.sidePanelWidth) return;
    this.sidePanelWidth = next;
    clearTimeout(this.sidePanelTimer);
    this.sidePanelTimer = setTimeout(() => {
      if (this.api) {
        quietly(
          this.api.request('uiState.set', { key: SIDE_PANEL_KEY, value: this.sidePanelWidth }),
        );
      }
    }, COLUMNS_SAVE_DELAY_MS);
  };

  setCollapsed = (name: string, collapsed: boolean): void => {
    this.collapsed = { ...this.collapsed, [name]: collapsed };
    if (this.api) {
      quietly(
        this.api.request('uiState.set', { key: COLLAPSED_KEY, value: { ...this.collapsed } }),
      );
    }
  };
}

export const settings = new SettingsState();
