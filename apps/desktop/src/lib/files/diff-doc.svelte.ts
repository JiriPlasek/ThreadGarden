import {
  FILES_ERRORS,
  type BaselineSource,
  type FileBaseline,
  type FileContent,
} from '@threadgarden/protocol';
import { RequestError } from '../service/client';
import type { Api } from '../state/api';
import { coalesced } from './coalesce';
import { CONNECTION_CODES, UNREACHABLE, type FileProblem } from './file-doc.svelte';
import { baseName } from './paths';

const toLf = (s: string): string => s.replace(/\r\n?/g, '\n');

/**
 * One diff tab: a file as it was before (`source`: the chat's first edit of
 * it, or the commit the chat started at) against the file now. Read-only;
 * it reloads the file when it changes on disk.
 */
export class DiffDoc {
  readonly sessionId: string;
  readonly path: string;
  readonly source: BaselineSource;

  status = $state<'loading' | 'ready' | 'error'>('loading');
  error = $state<FileProblem | null>(null);
  baseline = $state.raw<FileBaseline | null>(null);
  /** The file now; null when it is gone (`deleted`). */
  current = $state.raw<FileContent | null>(null);
  deleted = $state(false);
  /** Unified (one column) or side by side (old | new). */
  layout = $state<'unified' | 'split'>('unified');
  /** Bumped whenever either side changes, so the view redraws. */
  revision = $state(0);
  /** Where the tab was scrolled to. */
  scrollTop = 0;

  private readonly api: () => Api | null;
  private loading: Promise<void> | null = null;

  constructor(o: {
    api: () => Api | null;
    sessionId: string;
    path: string;
    source: BaselineSource;
  }) {
    this.api = o.api;
    this.sessionId = o.sessionId;
    this.path = o.path;
    this.source = o.source;
  }

  get name(): string {
    return baseName(this.path);
  }

  /** The earlier text, plain line breaks (`''` for a file that didn't exist); null when unknown or binary. */
  get before(): string | null {
    const b = this.baseline;
    if (!b) return null;
    if (b.kind === 'absent') return '';
    return b.kind === 'text' ? toLf(b.content) : null;
  }

  /** The text now (`''` when deleted); null for an image or a binary file. */
  get after(): string | null {
    if (this.deleted) return '';
    const c = this.current;
    return c?.kind === 'text' ? toLf(c.content) : null;
  }

  load = (): Promise<void> => (this.loading ??= this.read().finally(() => (this.loading = null)));

  ensure = (): Promise<void> =>
    this.status === 'ready' || this.loading ? (this.loading ?? Promise.resolve()) : this.load();

  /** The chat's machine connected (again): a diff that couldn't be read is read now, one that was gets its new side. */
  reconnected = async (): Promise<void> => {
    if (this.status === 'error') {
      if (this.error && CONNECTION_CODES.has(this.error.code)) await this.load();
      return;
    }
    await this.reloadCurrent();
  };

  /** The file changed on disk: its new side (one read at a time, at most one more queued). */
  reloadCurrent = (): Promise<void> => this.reloadOnce();

  private readonly reloadOnce = coalesced(() => this.readNewSide());

  private readNewSide = async (): Promise<void> => {
    const api = this.api();
    if (!api || this.status !== 'ready') return;
    try {
      this.applyCurrent(await this.readCurrent(api));
      this.revision++;
    } catch {
      // The diff keeps what it showed.
    }
  };

  private readCurrent = async (api: Api): Promise<FileContent | null> => {
    try {
      return await api.request('files.read', { sessionId: this.sessionId, path: this.path });
    } catch (err) {
      if (err instanceof RequestError && err.code === FILES_ERRORS.notFound) return null;
      throw err;
    }
  };

  private applyCurrent = (c: FileContent | null): void => {
    this.current = c;
    this.deleted = c === null;
  };

  private read = async (): Promise<void> => {
    const api = this.api();
    if (!api) {
      this.status = 'error';
      this.error = { code: UNREACHABLE, message: "The chat's machine isn't connected." };
      return;
    }
    try {
      const [baseline, current] = await Promise.all([
        api.request('files.baseline', {
          sessionId: this.sessionId,
          path: this.path,
          source: this.source,
        }),
        this.readCurrent(api),
      ]);
      this.baseline = baseline;
      this.applyCurrent(current);
      this.error = null;
      this.status = 'ready';
      this.revision++;
    } catch (err) {
      this.error =
        err instanceof RequestError
          ? { code: err.code, message: err.message }
          : { code: 'ERROR', message: err instanceof Error ? err.message : String(err) };
      this.status = 'error';
    }
  };
}
