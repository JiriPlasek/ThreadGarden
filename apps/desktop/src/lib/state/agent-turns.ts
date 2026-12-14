import { withoutTeamInstructions, type ChatItem } from '@threadgarden/protocol';
import { runtimeOfChat, type Runtime } from '../runtime';

type Session = { sessionId: string; items: readonly ChatItem[] };
type Turn = { at: number; items: ChatItem[] };

export const agentTurns = (active: Session, peer: Session, firstId?: string) => {
  const turns: Turn[] = [];
  const providers = new Map<string, Runtime>();
  const append = (session: Session) => {
    let turn: Turn | undefined;
    for (const original of session.items) {
      let item = session === active ? original : { ...original, id: 'peer:' + original.id };
      if (item.kind === 'user') {
        const text = withoutTeamInstructions(item.text);
        if (text !== item.text) item = { ...item, text };
      }
      const user = original.kind === 'user' && !original.parentToolUseId;
      if (!turn || user) {
        turn = { at: user ? (original.ts ?? turn?.at ?? 0) : 0, items: [] };
        turns.push(turn);
      }
      turn.items.push(item);
      providers.set(item.id, runtimeOfChat(session.sessionId));
    }
  };
  if (peer.sessionId === firstId) {
    append(peer);
    append(active);
  } else {
    append(active);
    append(peer);
  }
  return { items: turns.sort((a, b) => a.at - b.at).flatMap((turn) => turn.items), providers };
};
