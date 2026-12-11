/**
 * v1.3 B: scheduled sends (spec §3) — messages the service sends to a chat
 * later. The service stores them and sends them; this mirrors every chat's
 * list (`scheduled.list`, then every `scheduled.changed`) for the list above
 * the composer and the clock badges on chat rows and tabs.
 */
import {
  AUTO_RESUME_TEXT,
  type ImageRef,
  type Result,
  type ScheduledSend,
} from '@threadgarden/protocol';
import { quietly, type Api } from './api';

/** When a scheduled send goes out: a time, or when the usage limit resets. */
export type SendWhen = { sendAt: number } | { whenLimitResets: true };

/** A send the user still has to think about: waiting for its time, or failed. */
const listed = (s: ScheduledSend): boolean => s.state === 'pending' || s.state === 'failed';

/** The service's own, waiting to continue a chat a usage limit cut off. */
export const waitsAuto = (s: ScheduledSend): boolean => s.auto === true && s.state === 'pending';

/** What stopping all work or quitting does to the chats in `items` that would continue; or ''. */
export const resumesStopText = (items: readonly ScheduledSend[]): string => {
  const n = items.filter(waitsAuto).length;
  if (n === 0) return '';
  return n === 1
    ? "1 chat waiting for its usage limit won't continue by itself."
    : `${n} chats waiting for their usage limit won't continue by themselves.`;
};

export class ScheduledState {
  items = $state.raw<ScheduledSend[]>([]);

  /** Chat id → its listed sends (pending or failed), in the order they go out. */
  byChat = $derived.by(() => {
    const m = new Map<string, ScheduledSend[]>();
    for (const s of this.items) {
      if (!listed(s)) continue;
      const list = m.get(s.sessionId);
      if (list) list.push(s);
      else m.set(s.sessionId, [s]);
    }
    return m;
  });

  private api: Api | null = null;

  init = (api: Api): void => {
    this.api = api;
    api.on('scheduled.changed', (e) => (this.items = e.items));
    api.onOpen(() => this.load());
    if (api.status === 'open') quietly(this.load());
  };

  forChat = (sessionId: string): ScheduledSend[] => this.byChat.get(sessionId) ?? [];

  /** The message that continues the chat after a usage limit, while it waits (the limit notice). */
  autoOf = (sessionId: string): ScheduledSend | undefined =>
    this.forChat(sessionId).find(waitsAuto);

  /** The chat's list above the composer: the limit notice speaks for the automatic one. */
  listOf = (sessionId: string): ScheduledSend[] =>
    this.forChat(sessionId).filter((s) => !waitsAuto(s));

  /** Switches continuing after the usage limit back on for a chat (`RefusedChat.canResume`). */
  resume = (sessionId: string): Promise<ScheduledSend> =>
    this.req().request('scheduled.create', {
      sessionId,
      text: AUTO_RESUME_TEXT,
      whenLimitResets: true,
      auto: true,
    });

  create = async (
    sessionId: string,
    text: string,
    images: ImageRef[],
    when: SendWhen,
  ): Promise<ScheduledSend> =>
    this.req().request('scheduled.create', {
      sessionId,
      text,
      ...(images.length > 0 ? { images } : {}),
      ...when,
    });

  /** The send with its images (Edit). */
  get = (id: string): Promise<Result<'scheduled.get'>> =>
    this.req().request('scheduled.get', { id });

  update = (
    id: string,
    patch: { text?: string; images?: ImageRef[] } & Partial<SendWhen>,
  ): Promise<ScheduledSend> => this.req().request('scheduled.update', { id, ...patch });

  cancel = async (id: string): Promise<void> => {
    await this.req().request('scheduled.cancel', { id });
  };

  sendNow = async (id: string): Promise<void> => {
    await this.req().request('scheduled.sendNow', { id });
  };

  private load = async (): Promise<void> => {
    if (!this.api) return;
    this.items = (await this.api.request('scheduled.list', {})).items;
  };

  private req = (): Api => {
    if (!this.api) throw new Error('Not connected to the Threadgarden service');
    return this.api;
  };
}

export const scheduled = new ScheduledState();
