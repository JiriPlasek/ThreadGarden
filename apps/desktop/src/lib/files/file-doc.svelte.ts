import { FILES_ERRORS, type FileBlame, type FileContent } from '@threadgarden/protocol';
import { RequestError } from '../service/client';
import type { Api } from '../state/api';
import { coalesced } from './coalesce';
import { baseName } from './paths';

/** A yes/no question for the user (the app shows it as a confirmation dialog). */
export type Question = {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
};
export type Ask = (q: Question) => Promise<boolean>;

/**
 * The editor's text: a string, or the editor's own document (CodeMirror's
 * `Text`), which is kept as is while typing and turned into a string only to
 * compare or save.
 */
export type TextLike = { readonly length: number; toString(): string };

/** What went wrong reading or saving: the service's code (`FILES_ERRORS`, `METHOD_NOT_FOUND`, …). */
export type FileProblem = { code: string; message: string };

/** No client for the chat's machine: it isn't connected. */
export const UNREACHABLE = 'UNREACHABLE';
/** What a file couldn't be read for that its machine connecting again mends. */
export const CONNECTION_CODES: ReadonlySet<string> = new Set([UNREACHABLE, 'DISCONNECTED']);

const problemOf = (err: unknown): FileProblem =>
  err instanceof RequestError
    ? { code: err.code, message: err.message }
    : { code: 'ERROR', message: err instanceof Error ? err.message : String(err) };

/** Plain line breaks: what the editor shows (CodeMirror splits on any). */
const toLf = (s: string): string => s.replace(/\r\n?/g, '\n');

/**
 * The longest wait for `files.format` before saving unformatted. The service
 * gives each tool 10 s (a formatter, then ESLint); a request gives up at 30 s.
 */
export const FORMAT_WAIT_MS = 25_000;

/** The editor showing a file, as the file sees it while the tab is shown. */
export type EditorLink = {
  /** Replaces the editor's text with `text` (plain line breaks) as one undo step. */
  replaceAll: (text: string) => void;
};

/** What `files.format` gave: text, nothing to apply, or why not. */
type Formatted =
  | { kind: 'text'; text: string; note?: string }
  | { kind: 'none' }
  | { kind: 'failed'; reason: string }
  | { kind: 'unsupported' };

export type FileDocOptions = {
  /** The client of the chat's machine; null while it isn't connected. */
  api: () => Api | null;
  sessionId: string;
  path: string;
  ask: Ask;
  /** The chat's machine formats files (`files-format`); default: no. */
  canFormat?: () => boolean;
  /** The chat's machine blames files (`files-blame`); default: no. */
  canBlame?: () => boolean;
  /** Save formats first (the `formatOnSave` setting); default: yes. */
  formatOnSave?: () => boolean;
  /** Tests: the wait for `files.format` (default `FORMAT_WAIT_MS`). */
  formatWaitMs?: number;
};

/**
 * One open file of a chat (a file tab): what was read, what is typed, and
 * the version on disk the edits apply to. It outlives the tab's view, so a
 * tab switched away from keeps its edits (and the editor's undo history, in
 * `editorState`).
 *
 * Saving never overwrites a newer file without the user seeing it (spec
 * "Save is checked"): the write carries the version read, and a refusal
 * (`CHANGED_ON_DISK`) shows the "Changed on disk" bar. A change on disk
 * reloads a tab without edits silently; one with edits shows the bar. Keep
 * mine makes the next Save overwrite the version on disk then, after a
 * question; a deleted file is put back the same way.
 *
 * Format on save (spec "Format on save"): Save first formats the text with
 * the project's tools (`files.format`) and puts the result in the editor as
 * one undo step, then writes it. A format that fails (or takes too long)
 * never stops the save: the text is saved as it is, and `formatNote` says
 * why. Typing while it formats wins over the formatted text.
 */
export class FileDoc {
  readonly sessionId: string;
  /** The file's path in the chat's folder; a rename in the Files tree changes it (`renamed`). */
  path = $state('');

  status = $state<'loading' | 'ready' | 'error'>('loading');
  kind = $state<FileContent['kind'] | null>(null);
  error = $state<FileProblem | null>(null);
  /** The text being edited (plain line breaks). */
  text = $state.raw<TextLike>('');
  /** It differs from the text on disk. */
  dirty = $state(false);
  /** The version the edits apply to (null: the file isn't there). */
  version = $state<string | null>(null);
  eol = $state<'lf' | 'crlf'>('lf');
  /** Not valid UTF-8: shown with replacement characters, never saved. */
  lossy = $state(false);
  size = $state(0);
  image = $state.raw<{ mime: string; base64: string } | null>(null);
  /** The file on disk is not the version the edits apply to (or is gone): the bar. */
  disk = $state<'same' | 'changed' | 'deleted'>('same');
  saving = $state(false);
  /** `files.format` is out (while saving, or Format document). */
  formatting = $state(false);
  /** Why the last save (or Keep mine) didn't go through; the tab says it (`saveProblemText`). */
  saveError = $state<FileProblem | null>(null);
  /** Why the last save wasn't formatted, or what Format document found (shown quietly). */
  formatNote = $state<string | null>(null);
  /**
   * The chat moved to another machine while this file had unsaved edits: they
   * were made to the copy on the machine before, and are saved on this one.
   */
  moved = $state(false);
  /**
   * Who last changed each line (`files.blame`) of the file as saved: `base`,
   * the text it describes; `version`, the file's version then. Null: not
   * asked yet, or the machine has none.
   */
  blame = $state.raw<{ data: FileBlame; base: string; version: string } | null>(null);
  /** Why `files.blame` failed (git's reason); null when it didn't. */
  blameProblem = $state<string | null>(null);
  /**
   * Bumped whenever the text is replaced from outside the editor (a load, a
   * reload, Revert): the editor shows the new text.
   */
  revision = $state(0);

  /** The editor's state while the tab is not shown (opaque here). */
  editorState: unknown = null;
  /** Where the tab was scrolled to. */
  scrollTop = 0;
  /**
   * Lines to show once the editor is there (a suggestion card or a path link
   * from the chat); the tab clears it when shown. A new object each time, so
   * the same lines asked again show again. With `column`: the cursor goes
   * there instead (a definition).
   */
  reveal = $state.raw<{ from: number; to: number; column?: number } | null>(null);

  /** Asks the tab to scroll to lines `from`…`to` and highlight them. */
  revealLines = (from: number, to = from): void => {
    this.reveal = { from, to: Math.max(from, to) };
  };

  /** Asks the tab to put the cursor at a 1-based line and column (a definition). */
  revealAt = (line: number, column: number): void => {
    this.reveal = { from: line, to: line, column };
  };

  /** The text as read (plain line breaks). */
  private base = '';
  /**
   * Keep mine: the version on disk the next Save may overwrite (after a
   * question); null: the file is gone and Save puts it back. Undefined: none.
   */
  private overwrite: string | null | undefined = undefined;
  /** A change notice that came while saving: judged once the save answered. */
  private lateNotice: { version: string | null } | null = null;
  private loading: Promise<void> | null = null;
  /** A change notice that came while reading: judged once the read is done. */
  private noticeWhileLoading: { version: string | null } | null = null;
  /** Reload was asked for: the read out replaces the text even over edits. */
  private replaceWanted = false;
  /**
   * Bumped when the file's machine changes (`moveTo`): a read sent before
   * answers for the old machine's file, and is dropped.
   */
  private machineGen = 0;
  private api: () => Api | null;
  private readonly ask: Ask;
  private canFormat: () => boolean;
  private canBlame: () => boolean;
  /** The version a `files.blame` is out for. */
  private blaming: string | null = null;
  private readonly formatOnSave: () => boolean;
  private readonly formatWaitMs: number;
  /** The editor while the tab is shown. */
  private link: EditorLink | null = null;
  /** Format document while it is out: a Save waits for it. */
  private formatRun: Promise<unknown> | null = null;

  constructor(o: FileDocOptions) {
    this.api = o.api;
    this.sessionId = o.sessionId;
    this.path = o.path;
    this.ask = o.ask;
    this.canFormat = o.canFormat ?? (() => false);
    this.canBlame = o.canBlame ?? (() => false);
    this.formatOnSave = o.formatOnSave ?? (() => true);
    this.formatWaitMs = o.formatWaitMs ?? FORMAT_WAIT_MS;
  }

  /** The tab's editor came (or went: null); a formatted text goes through it. */
  attach = (link: EditorLink | null): void => {
    this.link = link;
  };

  /** Detaches `link` if it is still the one attached (an older editor going late). */
  detach = (link: EditorLink): void => {
    if (this.link === link) this.link = null;
  };

  /** The chat's machine blames files (`files-blame`). */
  get blameSupported(): boolean {
    return this.canBlame();
  }

  /**
   * Asks the chat's machine who last changed each line of the file as saved:
   * once per version, or again with `again` (a commit changes blame, not the
   * file). Quietly does nothing on a machine without blame, or while the
   * file on disk isn't the one the edits apply to. An answer about another
   * version of the file than the one the edits apply to is dropped.
   */
  loadBlame = async (o: { again?: boolean } = {}): Promise<void> => {
    const api = this.api();
    const version = this.version;
    if (!api || !this.canBlame() || this.status !== 'ready' || this.kind !== 'text') return;
    if (version === null || this.disk !== 'same' || this.overwrite !== undefined) return;
    if (this.blaming === version) return;
    if (!o.again && this.blame?.version === version) return;
    this.blaming = version;
    const base = this.base;
    const gen = this.machineGen;
    try {
      const data = await api.request('files.blame', { sessionId: this.sessionId, path: this.path });
      // Saved, reloaded or moved meanwhile: the answer may be about another text.
      if (gen !== this.machineGen || this.version !== version || this.base !== base) return;
      // Blamed another version than the one read (saved since by someone else).
      if (data.version !== version) return;
      this.blame = { data, base, version };
      this.blameProblem = null;
    } catch (err) {
      if (gen !== this.machineGen || this.version !== version) return;
      const problem = problemOf(err);
      // Advertised, yet not known there (an older service behind it): as if not advertised.
      this.blameProblem = problem.code === 'METHOD_NOT_FOUND' ? null : problem.message;
    } finally {
      if (this.blaming === version) this.blaming = null;
    }
  };

  /**
   * Blame may be stale without the file changing (a commit, a file newly
   * added to git): asks again, if it was asked before. The machine keeps
   * its answers, so this is cheap.
   */
  refreshBlame = (): void => {
    if (this.blame || this.blameProblem !== null) void this.loadBlame({ again: true });
  };

  dismissFormatNote = (): void => {
    this.formatNote = null;
  };

  get name(): string {
    return baseName(this.path);
  }

  /** The text as last read or saved: edits are measured against it. */
  get baseText(): string {
    return this.base;
  }

  /** Only text that is valid UTF-8 can be edited. */
  get readOnly(): boolean {
    return this.kind !== 'text' || this.lossy;
  }

  /** Reads the file (once at a time); edits are dropped. */
  load = (): Promise<void> => this.startRead(false);

  /**
   * Reads the file after a change on disk, for a tab without edits: edits
   * typed while it is out are kept (the bar shows instead).
   */
  private quietLoad = (): Promise<void> => this.startRead(true);

  private startRead = (quiet: boolean): Promise<void> =>
    (this.loading ??= this.read(quiet).finally(() => {
      this.loading = null;
      this.replaceWanted = false;
      const late = this.noticeWhileLoading;
      this.noticeWhileLoading = null;
      if (late) this.diskChanged(late.version);
    }));

  /** Loads the file unless it is loaded or loading. */
  ensure = (): Promise<void> =>
    this.status === 'ready' || this.loading ? (this.loading ?? Promise.resolve()) : this.load();

  /** The editor's text changed; `dirty` when the editor already knows. */
  edit = (text: TextLike, dirty?: boolean): void => {
    this.text = text;
    this.dirty = dirty ?? (text.length !== this.base.length || String(text) !== this.base);
  };

  /** Drops the edits. */
  revert = (): void => {
    this.text = this.base;
    this.dirty = false;
    this.editorState = null;
    this.revision++;
  };

  /**
   * Checks the file is still the version shown (the tab is shown again, and
   * a change may have come while nobody watched); a newer one is handled as
   * a change on disk.
   */
  revalidate = (): Promise<void> => this.revalidateOnce();

  /** One check at a time, and at most one more queued (reconnects can come in a row). */
  private readonly revalidateOnce = coalesced(() => this.check());

  private check = async (): Promise<void> => {
    const api = this.api();
    if (!api || this.status !== 'ready' || this.saving || this.loading) return;
    const gen = this.machineGen;
    const version = this.version;
    // Saved, moved or read meanwhile: the answer is about a file that isn't the one shown.
    const stale = (): boolean =>
      gen !== this.machineGen ||
      version !== this.version ||
      this.saving ||
      this.loading !== null ||
      this.status !== 'ready';
    try {
      const now = await api.request('files.read', { sessionId: this.sessionId, path: this.path });
      if (stale() || now.version === this.version) return;
      if (this.sameAsBase(now)) {
        // Another version of the very text the edits apply to (a copy on
        // another machine, a touched file): the next Save writes over it.
        this.version = now.version;
        return;
      }
      this.diskChanged(now.version);
    } catch (err) {
      if (stale()) return;
      if (err instanceof RequestError && err.code === FILES_ERRORS.notFound) this.diskChanged(null);
    }
  };

  /** `c` is the text the edits apply to, as it was read (nothing to tell the user). */
  private sameAsBase = (c: FileContent): boolean =>
    this.disk === 'same' &&
    this.overwrite === undefined &&
    this.kind === 'text' &&
    c.kind === 'text' &&
    !c.lossy &&
    !this.lossy &&
    c.eol === this.eol &&
    toLf(c.content) === this.base;

  /**
   * The chat's machine connected (again): a file that couldn't be read is
   * read now; one that was is checked against the file there (unsaved edits
   * stay, and a newer file shows "Changed on disk").
   */
  reconnected = async (): Promise<void> => {
    if (this.saveError && CONNECTION_CODES.has(this.saveError.code)) this.saveError = null;
    // A read still out (sent before): this comes after it.
    if (this.loading) await this.loading;
    if (this.status === 'error') {
      // Never over unsaved text: only a file that couldn't be read at all is read again.
      if (!this.dirty && this.error && CONNECTION_CODES.has(this.error.code)) await this.load();
      return;
    }
    await this.revalidate();
  };

  /**
   * The chat moved to another machine (spec: files follow the chat's tab):
   * the file is read and saved there from now on. Unsaved edits stay, and are
   * checked against the copy there (`revalidate`): the same text saves over
   * it, another one or none shows the bar.
   */
  moveTo = (o: {
    api: () => Api | null;
    canFormat: () => boolean;
    canBlame?: () => boolean;
  }): void => {
    this.api = o.api;
    this.canFormat = o.canFormat;
    this.canBlame = o.canBlame ?? (() => false);
    // The other machine's repo: asked again there.
    this.blame = null;
    this.blameProblem = null;
    this.blaming = null;
    // What was known of the file there (Keep mine, the bar, a save's problem)
    // was the old machine's; the copy here is checked afresh.
    this.overwrite = undefined;
    this.disk = 'same';
    this.saveError = null;
    this.moved = this.dirty;
    // A read still out asked the old machine: its answer is dropped, and the
    // file is read (or checked) here once it is in.
    this.machineGen++;
    const reading = this.loading;
    void (reading ?? Promise.resolve()).then(() =>
      // Never read yet (a tab not shown): read when shown, as any tab.
      (this.status === 'error' || (reading && this.status === 'loading')) && !this.dirty
        ? this.load()
        : this.reconnected(),
    );
  };

  /**
   * The file was renamed or moved in the Files tree (the same file, now at
   * `path`): its edits, cursor and scroll stay, and it is read and saved
   * there from now on. A read still out asked about the old path: its answer
   * is dropped, and the file is read again once it is in.
   */
  renamed = (path: string): void => {
    if (path === this.path) return;
    this.path = path;
    this.blame = null;
    this.blameProblem = null;
    this.blaming = null;
    this.machineGen++;
    const reading = this.loading;
    if (!reading) return;
    void reading.then(() => {
      if (this.status !== 'ready' && !this.dirty) void this.load();
    });
  };

  /**
   * Renamed after the machine did it (its tab waited for another tab to give
   * way), so the old path may have been reported gone meanwhile: the file is
   * at its new path. Edits keep their version (it's the same file); without
   * edits it is read again.
   */
  arrived = (): void => {
    if (this.disk !== 'deleted') return;
    if (this.dirty && this.version !== null) {
      this.disk = 'same';
      return;
    }
    if (!this.dirty) void this.reload();
  };

  /** "Changed on disk" → Reload: the file as it is now, the edits dropped. */
  reload = async (): Promise<void> => {
    this.overwrite = undefined;
    this.replaceWanted = true;
    await this.load();
  };

  /**
   * "Changed on disk" → Keep mine: the bar goes; the next Save overwrites the
   * file as it is now, after a question.
   */
  keepMine = async (): Promise<void> => {
    const api = this.api();
    if (!api) return;
    try {
      const now = await api.request('files.read', { sessionId: this.sessionId, path: this.path });
      this.overwrite = now.version;
      this.disk = 'same';
    } catch (err) {
      if (err instanceof RequestError && err.code === FILES_ERRORS.notFound) {
        this.overwrite = null;
        this.disk = 'deleted';
        return;
      }
      this.saveError = problemOf(err);
    }
  };

  /** `text` with the file's line ending, as it is sent. */
  private withEol = (text: string): string =>
    this.eol === 'crlf' ? text.replace(/\n/g, '\r\n') : text;

  /** `text` formatted by the project's tools; never throws, gives up after the wait. */
  private formatted = async (api: Api, text: string): Promise<Formatted> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new RequestError('TIMEOUT', 'formatting took too long')),
        this.formatWaitMs,
      );
    });
    this.formatting = true;
    try {
      const r = await Promise.race([
        api.request('files.format', {
          sessionId: this.sessionId,
          path: this.path,
          content: this.withEol(text),
          eol: this.eol,
        }),
        late,
      ]);
      if (r.content === null) return { kind: 'none' };
      const out = toLf(r.content);
      // A later tool failed (ESLint after Prettier): the earlier tools' text, and why.
      return r.note === undefined
        ? { kind: 'text', text: out }
        : { kind: 'text', text: out, note: r.note };
    } catch (err) {
      const problem = problemOf(err);
      // Advertised, yet not known there (an older service behind it): as if not advertised.
      if (problem.code === 'METHOD_NOT_FOUND') return { kind: 'unsupported' };
      return {
        kind: 'failed',
        reason: problem.code === 'TIMEOUT' ? 'formatting took too long' : problem.message,
      };
    } finally {
      clearTimeout(timer);
      this.formatting = false;
    }
  };

  /**
   * Puts `formatted` in place of `typed` (the text formatting started from),
   * unless the text changed meanwhile; true when the text is `formatted` now.
   */
  private applyFormatted = (typed: string, formatted: string): boolean => {
    if (String(this.text) !== typed) return false;
    if (formatted === typed) return true;
    if (this.link) {
      // The editor reports the edit back (`edit`), and can undo it in one step.
      this.link.replaceAll(formatted);
      if (String(this.text) === formatted) return true;
    }
    this.text = formatted;
    this.dirty = formatted !== this.base;
    // No editor (the tab isn't shown): it is made with the new text next time.
    this.editorState = null;
    this.revision++;
    return true;
  };

  /**
   * Format document (Shift+Alt+F): formats the text in the editor without
   * saving; false (and a note) when nothing was formatted.
   */
  format = async (): Promise<boolean> => {
    if (this.readOnly || this.saving || this.formatting || this.status !== 'ready') return false;
    const api = this.api();
    if (!api) return false;
    this.formatNote = null;
    if (!this.canFormat()) {
      this.formatNote =
        "Not formatted: formatting needs a newer Threadgarden on this chat's machine.";
      return false;
    }
    const run = this.formatDocument(api);
    // Until its text is in the editor (or it gave up): a Save waits for that.
    this.formatRun = run;
    return run.finally(() => {
      if (this.formatRun === run) this.formatRun = null;
    });
  };

  private formatDocument = async (api: Api): Promise<boolean> => {
    const typed = String(this.text);
    const r = await this.formatted(api, typed);
    if (r.kind === 'text') {
      const applied = this.applyFormatted(typed, r.text);
      if (applied && r.note) this.formatNote = `Partly formatted: ${r.note}`;
      return applied;
    }
    this.formatNote =
      r.kind === 'failed'
        ? `Not formatted: ${r.reason}`
        : r.kind === 'none'
          ? 'Not formatted: no formatter is set up for this file.'
          : "Not formatted: formatting needs a newer Threadgarden on this chat's machine.";
    return false;
  };

  /**
   * Saves the edits, formatted first while format on save is on (`format`
   * false: this once without, Ctrl+K S); false when nothing was written
   * (refused, cancelled, failed).
   */
  save = async (o: { format?: boolean } = {}): Promise<boolean> => {
    // Format document still out: its text first, so what is saved is what the editor shows.
    if (this.formatRun) await this.formatRun;
    if (this.readOnly || this.saving || this.status !== 'ready') return false;
    const api = this.api();
    if (!api) {
      this.saveError = { code: UNREACHABLE, message: "The chat's machine isn't connected." };
      return false;
    }
    let expected = this.version;
    if (this.disk === 'deleted' || this.overwrite === null) {
      const yes = await this.ask({
        title: `Save ${this.name} again?`,
        description: `${this.name} was deleted on disk. Saving creates it again with your text.`,
        confirmLabel: 'Save',
      });
      if (!yes) return false;
      expected = null;
    } else if (this.overwrite !== undefined) {
      const yes = await this.ask({
        title: 'Overwrite the file on disk?',
        description: `${this.name} changed on disk after you opened it. Saving replaces that version with yours.`,
        confirmLabel: 'Overwrite',
        destructive: true,
      });
      if (!yes) return false;
      expected = this.overwrite;
    } else if (!this.dirty) {
      return true;
    }
    this.saving = true;
    this.saveError = null;
    this.formatNote = null;
    this.lateNotice = null;
    try {
      let text = String(this.text);
      if ((o.format ?? this.formatOnSave()) && this.canFormat()) {
        const r = await this.formatted(api, text);
        if (r.kind === 'text' && this.applyFormatted(text, r.text)) {
          text = r.text;
          if (r.note) this.formatNote = `Saved, partly formatted: ${r.note}`;
        } else if (r.kind === 'failed') this.formatNote = `Saved without formatting: ${r.reason}`;
      }
      const content = this.withEol(text);
      const { version } = await api.request('files.write', {
        sessionId: this.sessionId,
        path: this.path,
        content,
        version: expected,
      });
      this.version = version;
      this.base = text;
      this.dirty = String(this.text) !== text;
      this.disk = 'same';
      this.overwrite = undefined;
      this.moved = false;
      return true;
    } catch (err) {
      const problem = problemOf(err);
      if (problem.code === FILES_ERRORS.changedOnDisk) {
        this.disk = 'changed';
        this.overwrite = undefined;
      } else {
        this.saveError = problem;
      }
      return false;
    } finally {
      this.saving = false;
      // Set by `diskChanged` while the write was out (TS can't see that).
      const late = this.lateNotice as { version: string | null } | null;
      this.lateNotice = null;
      if (late) this.diskChanged(late.version);
    }
  };

  /**
   * The service says the file changed on disk (`files.changed`; null: it was
   * deleted). No edits: reload quietly. Edits: the bar.
   */
  diskChanged = (version: string | null): void => {
    if (this.saving) {
      this.lateNotice = { version };
      return;
    }
    if (this.loading) {
      // The read out may have started before this change: judged again once it's in.
      this.noticeWhileLoading = { version };
      return;
    }
    if (version !== null && version === this.version) return;
    if (this.overwrite !== undefined && version === this.overwrite) return;
    if (this.status !== 'ready') {
      void this.load();
      return;
    }
    if (!this.dirty && this.overwrite === undefined) {
      if (version === null) {
        this.disk = 'deleted';
        this.version = null;
        return;
      }
      void this.quietLoad();
      return;
    }
    this.overwrite = undefined;
    this.disk = version === null ? 'deleted' : 'changed';
  };

  private read = async (quiet: boolean): Promise<void> => {
    const api = this.api();
    // A file shown already keeps what it shows (and any edits) when a refresh fails.
    if (!api) {
      if (this.status === 'ready') return;
      this.status = 'error';
      this.error = { code: UNREACHABLE, message: "The chat's machine isn't connected." };
      return;
    }
    if (this.status !== 'ready') this.status = 'loading';
    const gen = this.machineGen;
    const version = this.version;
    // Moved meanwhile (the old machine's file), or saved over a quiet refresh's.
    const stale = (): boolean => gen !== this.machineGen || (quiet && version !== this.version);
    try {
      const c = await api.request('files.read', { sessionId: this.sessionId, path: this.path });
      if (stale()) return;
      if (quiet && !this.replaceWanted && this.status === 'ready' && this.dirty) {
        // Typed while the read was out: the typing stays, over the version it applies to.
        if (c.version !== this.version) this.disk = 'changed';
        return;
      }
      this.kind = c.kind;
      this.version = c.version;
      this.size = c.size;
      this.error = null;
      this.disk = 'same';
      this.overwrite = undefined;
      this.saveError = null;
      this.moved = false;
      if (c.kind === 'text') {
        this.base = toLf(c.content);
        this.eol = c.eol;
        this.lossy = c.lossy;
        this.image = null;
      } else {
        this.base = '';
        this.lossy = false;
        this.image = c.kind === 'image' ? { mime: c.mime, base64: c.base64 } : null;
      }
      this.text = this.base;
      this.dirty = false;
      this.editorState = null;
      this.revision++;
      this.status = 'ready';
    } catch (err) {
      if (stale()) return;
      const problem = problemOf(err);
      if (this.status === 'ready') {
        // Gone while open: what was shown stays, marked deleted. Any other
        // failure is only a refresh's: what was shown stays as it is.
        if (problem.code === FILES_ERRORS.notFound) {
          this.disk = 'deleted';
          this.version = null;
        }
        return;
      }
      this.error = problem;
      this.status = 'error';
    }
  };
}
