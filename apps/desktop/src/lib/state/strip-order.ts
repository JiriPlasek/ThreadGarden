import { chatKey, type ChatRef } from './refs';

/**
 * `keys` with `key` moved to just before `before` (null: to the end), as a
 * drag on the tabs or the running-agents strip moves it. `keys` itself when
 * `key` is not in it, or already sits there.
 */
export const moveBefore = (keys: string[], key: string, before: string | null): string[] => {
  const i = keys.indexOf(key);
  if (i < 0 || key === before) return keys;
  const rest = keys.filter((k) => k !== key);
  const at = before === null ? rest.length : rest.indexOf(before);
  if (at < 0) return keys;
  const next = [...rest.slice(0, at), key, ...rest.slice(at)];
  return next.every((k, j) => k === keys[j]) ? keys : next;
};

/**
 * The running-agents strip's order once the user dragged it (`keys`, chat
 * keys): the chats in `keys` first, in that order; any other after them, in
 * `items`' own (automatic) order. `null` (never dragged): `items` as they are.
 */
export const applyManualOrder = <T extends ChatRef>(items: T[], keys: string[] | null): T[] => {
  if (keys === null) return items;
  const rank = new Map(keys.map((k, i) => [k, i]));
  const placed: T[] = [];
  const rest: T[] = [];
  for (const item of items) (rank.has(chatKey(item)) ? placed : rest).push(item);
  placed.sort((a, b) => rank.get(chatKey(a))! - rank.get(chatKey(b))!);
  return [...placed, ...rest];
};
