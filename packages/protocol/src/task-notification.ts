/**
 * Claude Code's `<task-notification>` envelope: the message it injects as a
 * user turn when a background task ends. The service's normalisation and
 * Timeline, and the app's Turns view, all read it through this one parser, so
 * they agree on what is a notification and what it says.
 */
export type TaskNotification = {
  taskId?: string;
  toolUseId?: string;
  status?: string;
  summary: string;
};

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * The XML entities the CLI writes inside envelope fields; anything else stays
 * as written. Names are case-sensitive in XML (`&AMP;` is not one), and `&#0;`
 * names no character.
 */
const decode = (value: string): string =>
  value.replace(/&(#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, code: string) => {
    if (!code.startsWith('#')) return NAMED[code] ?? entity;
    const n = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
      ? String.fromCodePoint(n)
      : entity;
  });

/**
 * The whole message is one envelope; attributes on its tag are allowed (a
 * newer CLI may add some), as the service's envelope test allows them.
 */
const ENVELOPE = /^\s*<task-notification(?:\s[^>]*)?>([\s\S]*)<\/task-notification>\s*$/;

/** The fields inside an envelope (its inner text), each decoded and trimmed. */
export const taskNotificationFields = (inner: string): TaskNotification => {
  const field = (tag: string): string | undefined => {
    const value = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(inner)?.[1];
    return value === undefined ? undefined : decode(value).trim();
  };
  const taskId = field('task-id');
  const toolUseId = field('tool-use-id');
  const status = field('status');
  return {
    ...(taskId ? { taskId } : {}),
    ...(toolUseId ? { toolUseId } : {}),
    ...(status ? { status } : {}),
    summary: field('summary') ?? '',
  };
};

/** Reads a message that is exactly one task-notification envelope; undefined for anything else. */
export const parseTaskNotification = (text: string): TaskNotification | undefined => {
  const inner = ENVELOPE.exec(text)?.[1];
  return inner === undefined ? undefined : taskNotificationFields(inner);
};
