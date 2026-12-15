/**
 * The skills behind the composer's Skills button: which of a chat's commands
 * are skills (`chat.commands` marks them), how the list groups and searches
 * them, and how one goes into the message.
 */
import type { SlashCommand } from '#lib/state/interaction.svelte.js';
import { localCommand } from './commands';

export type Skill = {
  /** What `/` takes. */
  name: string;
  argumentHint: string;
  /** What its full name (`plugin:skill`) puts before the colon; null when it has none. */
  source: string | null;
  /** The full name without the source: what the list shows under the source's heading. */
  label: string;
  fullName: string;
  description: string;
  /** The description without the source's name in front, which Claude Code adds. */
  summary: string;
};

/** "(Plugin) Does this" → ["Plugin", "Does this"]. */
const tagged = (description: string): [tag: string, rest: string] | null => {
  const m = /^\(([^)]+)\)\s+(?=\S)/.exec(description);
  return m ? [m[1]!, description.slice(m[0].length)] : null;
};

/** The skills among `commands`, sorted by source (none first), then by name. */
export const skillsOf = (commands: readonly SlashCommand[], codex = false): Skill[] => {
  const found = new Map<string, Skill>();
  for (const c of commands) {
    // A name Threadgarden takes over (`/mcp`) would never run the skill.
    if (!c.skill || found.has(c.name) || (!codex && localCommand(`/${c.name}`, commands))) continue;
    const colon = c.skill.indexOf(':');
    found.set(c.name, {
      name: c.name,
      argumentHint: c.argumentHint,
      source: colon > 0 ? c.skill.slice(0, colon) : null,
      label: colon > 0 ? c.skill.slice(colon + 1) : c.name,
      fullName: c.skill,
      description: c.description,
      summary: c.description,
    });
  }
  const skills = [...found.values()].sort(
    (a, b) =>
      (a.source ?? '').localeCompare(b.source ?? '') ||
      a.label.localeCompare(b.label) ||
      a.name.localeCompare(b.name),
  );
  for (const { source, skills: group } of bySource(skills)) {
    if (source === null) continue;
    const tags = new Set(group.map((s) => tagged(s.description)?.[0]));
    const shared = group.length > 1 && tags.size === 1;
    for (const s of group) {
      const tag = tagged(s.description);
      if (tag && (shared || tag[0].toLowerCase() === source.toLowerCase())) s.summary = tag[1];
    }
  }
  return skills;
};

/** Runs of the same source, in the order given. */
export const bySource = (
  skills: readonly Skill[],
): { source: string | null; skills: Skill[] }[] => {
  const groups: { source: string | null; skills: Skill[] }[] = [];
  for (const s of skills) {
    const last = groups.at(-1);
    if (last && last.source === s.source) last.skills.push(s);
    else groups.push({ source: s.source, skills: [s] });
  }
  return groups;
};

const wordsOf = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/** The skills with every word of `query`, in any order, in their name or description. */
export const findSkills = (skills: readonly Skill[], query: string): Skill[] => {
  const words = wordsOf(query);
  return skills.filter((s) => {
    const text = `${s.name} ${s.fullName} ${s.description}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
};

/**
 * The name of the skill to select among those `query` found: the one called
 * that, else one whose name starts with it, else one with every word in its
 * name, else the first.
 */
export const bestMatch = (found: readonly Skill[], query: string): string | undefined => {
  const words = wordsOf(query);
  const q = words.join(' ');
  const names = (s: Skill): string[] => [s.label, s.name, s.fullName].map((n) => n.toLowerCase());
  const best =
    words.length === 0
      ? undefined
      : (found.find((s) => names(s).includes(q)) ??
        found.find((s) => names(s).some((n) => n.startsWith(q))) ??
        found.find((s) => words.every((w) => names(s).some((n) => n.includes(w)))));
  return (best ?? found[0])?.name;
};

/**
 * The edit that makes `text` start with `/name`: `insert` replaces what is
 * before `end`. A skill of the list already there gives way to it; the rest of
 * the message stays, as the skill's arguments.
 */
export const startWithSkill = (
  text: string,
  name: string,
  skills: readonly Skill[],
  prefix: '/' | '$' = '/',
): { end: number; insert: string } => {
  const head = (prefix === '$' ? /^\s*\$(\S+)/ : /^\s*\/(\S+)/).exec(text);
  if (head && skills.some((s) => s.name === head[1] || s.fullName === head[1])) {
    const end = head[0].length;
    return { end, insert: end < text.length ? `${prefix}${name}` : `${prefix}${name} ` };
  }
  return { end: text.length - text.trimStart().length, insert: `${prefix}${name} ` };
};
