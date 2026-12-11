import type { RefusedChat, ScheduledSend } from '@threadgarden/protocol';
import { atTimeText } from '../format/usage';

/** What a chat a usage limit cut off says above the composer, and the button next to it. */
export type LimitNotice = {
  text: string;
  /** Cancel the chat's continuing by itself, or switch it back on. */
  action: 'cancel' | 'resume' | null;
};

/**
 * `auto` is the message that continues the chat, while it waits. It outlives
 * the refusal: it goes out 30 seconds after the reset, or later when other
 * chats go first. Null when there is nothing to say.
 */
export const limitNotice = (
  refusal: RefusedChat | undefined,
  auto: ScheduledSend | undefined,
  now: number,
): LimitNotice | null => {
  if (auto?.waiting)
    return { text: 'Usage limit reset — continues when another chat is done', action: 'cancel' };
  if (auto)
    return {
      text: `Usage limit reached — continues ${atTimeText(auto.sendAt, now)}`,
      action: 'cancel',
    };
  if (!refusal) return null;
  const when =
    refusal.resetsAt === undefined ? '' : ` — resets ${atTimeText(refusal.resetsAt, now)}`;
  return { text: `Usage limit reached${when}`, action: refusal.canResume ? 'resume' : null };
};
