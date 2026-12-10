/**
 * When a cron expression is next due, read as Claude Code's `CronCreate` does:
 * five fields, local time, `*`, lists, ranges and steps, no names. Used to tell
 * whether a chat's scheduled prompt missed a run while nothing ran it.
 */

/** Minute, hour, day of the month, month, weekday (0 and 7 are Sunday). */
const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
/** A 29 February comes within 8 years, whatever the century. */
const MAX_DAYS = 8 * 366 + 1;

const fieldOf = (text: string, [min, max]: [number, number]): number[] | null => {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[3] === undefined ? 1 : Number(m[3]);
    const from = m[1] === undefined ? min : Number(m[1]);
    // `5/10` counts on to the end; a lone `5` is itself.
    const open = m[1] === undefined || (m[2] === undefined && m[3] !== undefined);
    const to = open ? max : Number(m[2] ?? m[1]);
    if (step < 1 || from < min || to > max || from > to) return null;
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return [...out].sort((a, b) => a - b);
};

/** The first time after `after` that `cron` matches; null when it never does or can't be read. */
export const nextCron = (cron: string, after: number): number | null => {
  const texts = cron.trim().split(/\s+/);
  if (texts.length !== RANGES.length) return null;
  const fields = texts.map((t, i) => fieldOf(t, RANGES[i]!));
  if (fields.some((f) => f === null)) return null;
  const [minutes, hours, days, months, weekdays] = fields as number[][];
  const dayMatches = (d: Date): boolean => {
    if (!months!.includes(d.getMonth() + 1)) return false;
    const byDay = days!.includes(d.getDate());
    const byWeekday = weekdays!.includes(d.getDay()) || (d.getDay() === 0 && weekdays!.includes(7));
    // Standard cron: with both fields set, either one is enough.
    return texts[2] !== '*' && texts[4] !== '*' ? byDay || byWeekday : byDay && byWeekday;
  };
  const start = new Date(after);
  for (let n = 0; n <= MAX_DAYS; n++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + n);
    if (!dayMatches(day)) continue;
    for (const h of hours!) {
      for (const m of minutes!) {
        const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
        if (t > after) return t;
      }
    }
  }
  return null;
};
