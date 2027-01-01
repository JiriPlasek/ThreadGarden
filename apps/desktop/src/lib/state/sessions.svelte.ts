import { threadListParams } from './thread-list';
import { STABLE_ORDER, type ChatSummary, type Result } from '@threadgarden/protocol';
import { quietly, type Api } from './api';
import { applyStatus, mayList, Raises } from './list-order';
import { wirePlace, type Place, type PlacesState } from './places.svelte';

export const PAGE_SIZE = 50;

export type QuickHit = Result<'search.quick'>['items'][number];

export class SessionsState {
  items = $state.raw<ChatSummary[]>([]);
  query = $state('');
  nextCursor = $state<string | undefined>(undefined);
  loading = $state(false);
  error = $state<string | null>(null);

  private api: Api | null = null;
  private places: PlacesState | null = null;
  private generation = 0;

  /** Whether this list loads a place (others are listed elsewhere, e.g. across machines). */
  private lists: (place: Place) => boolean = () => true;

  init = (api: Api, places: PlacesState, o: { lists?: (place: Place) => boolean } = {}): void => {
    this.api = api;
    this.places = places;
    if (o.lists) this.lists = o.lists;
    places.subscribe(() => quietly(this.reload()));
    const refetch = () => quietly(this.refetch());
    api.on('sessions.changed', refetch);
    api.on('external.changed', refetch);
    api.on('chat.status', (e) => {
      if (!this.lists(places.selected)) return; // a list across machines has it
      if (e.sortAt !== undefined) this.raises.note(e.sessionId, e.sortAt, this.generation);
      const index = this.items.findIndex((s) => s.sessionId === e.sessionId);
      // A chat enters or leaves "Needs you"/"Running" (and an older service's
      // status order changes) only through a refetch; the stable order moves in place.
      const change = applyStatus(this.items, index, e, places.selected, !!this.query);
      if (change.items) this.items = change.items;
      if (change.refetch) refetch();
      else if (change.check) quietly(this.refetchIfListed(api, places, e.sessionId));
    });
    api.onOpen(() => this.reload(true));
    if (api.status === 'open') refetch();
  };

  /** Rises heard while a reload is in flight (`Raises`). */
  private readonly raises = new Raises();

  /** A chat not loaded rose: refetch if the place lists it. */
  private refetchIfListed = async (
    api: Api,
    places: PlacesState,
    sessionId: string,
  ): Promise<void> => {
    const place = places.selected;
    const [chat] = (await api.request('sessions.summaries', { sessionIds: [sessionId] })).items;
    const hidden = new Set(places.projects.filter((p) => p.hidden).map((p) => p.projectId));
    if (chat && mayList(wirePlace(place), chat, hidden)) await this.refetch();
  };

  private refetching: Promise<void> | null = null;
  private refetchAgain = false;

  /** `reload(true)`; overlapping calls coalesce into one trailing reload. */
  refetch = (): Promise<void> => {
    if (this.refetching) {
      this.refetchAgain = true;
      return this.refetching;
    }
    this.refetching = (async () => {
      try {
        do {
          this.refetchAgain = false;
          await this.reload(true);
        } while (this.refetchAgain);
      } finally {
        this.refetching = null;
      }
    })();
    return this.refetching;
  };

  /** Pins or unpins a chat (Threadgarden metadata only), then refreshes the list. */
  setPinned = async (sessionId: string, pinned: boolean): Promise<void> => {
    if (!this.api) return;
    await this.api.request('meta.update', { sessionId, pinned });
    this.patch(sessionId, { pinned });
    await this.reload(true);
  };

  /** Sets Threadgarden's own title for a chat; `null` or blank restores the original title (spec §5.3). */
  rename = async (sessionId: string, title: string | null): Promise<void> => {
    if (!this.api) return;
    const customTitle = title?.trim() ? title.trim() : null;
    await this.api.request('meta.update', { sessionId, customTitle });
    if (customTitle) this.patch(sessionId, { title: customTitle });
    await this.reload(true);
  };

  private patch = (sessionId: string, change: Partial<ChatSummary>): void => {
    const i = this.items.findIndex((s) => s.sessionId === sessionId);
    const cur = this.items[i];
    if (!cur) return;
    const next = this.items.slice();
    next[i] = { ...cur, ...change };
    this.items = next;
  };

  /** Ctrl/Cmd+K: fuzzy titles and projects plus full text, across all projects (spec §6.1). */
  quickSearch = async (query: string, limit: number): Promise<QuickHit[]> => {
    if (!this.api) return [];
    return (await this.api.request('search.quick', { query, limit })).items;
  };

  setQuery = (query: string): Promise<void> => {
    this.query = query;
    return this.reload();
  };

  /**
   * First page for the selected place and query. `keepLoaded` re-fetches as many rows as
   * are already shown (used for change events) so the list does not jump back to page one.
   */
  reload = async (keepLoaded = false): Promise<void> => {
    const { api, places } = this;
    if (!api || !places) return;
    const gen = ++this.generation;
    if (!this.lists(places.selected)) {
      // Listed elsewhere: nothing is asked (and an answer still in flight is dropped).
      this.loading = false;
      return;
    }
    const limit = keepLoaded ? Math.max(PAGE_SIZE, this.items.length) : PAGE_SIZE;
    this.loading = true;
    try {
      const r = await api.request('sessions.list', {
        ...threadListParams(api),
        place: wirePlace(places.selected),
        limit,
        order: STABLE_ORDER,
        ...(this.query ? { query: this.query } : {}),
      });
      if (gen !== this.generation) return;
      const kind = places.selected.kind;
      this.items =
        kind === 'needsYou' || kind === 'running'
          ? r.items
          : this.raises.apply(r.items, (c) => c.sessionId, gen);
      this.nextCursor = r.nextCursor;
      this.error = null;
    } catch (err) {
      if (gen === this.generation) this.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === this.generation) this.loading = false;
    }
  };

  loadMore = async (): Promise<void> => {
    const { api, places, nextCursor } = this;
    if (!api || !places || !nextCursor || this.loading || !this.lists(places.selected)) return;
    const gen = this.generation;
    this.loading = true;
    try {
      const r = await api.request('sessions.list', {
        ...threadListParams(api),
        place: wirePlace(places.selected),
        limit: PAGE_SIZE,
        cursor: nextCursor,
        order: STABLE_ORDER,
        ...(this.query ? { query: this.query } : {}),
      });
      if (gen !== this.generation) return;
      const seen = new Set(this.items.map((s) => s.sessionId));
      this.items = [...this.items, ...r.items.filter((s) => !seen.has(s.sessionId))];
      this.nextCursor = r.nextCursor;
    } catch (err) {
      if (gen === this.generation) this.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === this.generation) this.loading = false;
    }
  };
}

export const sessions = new SessionsState();
