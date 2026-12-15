/** A live thread's native skill catalog. Only names and descriptions leave the service. */
import type { SDKUserMessage, SlashCommand } from './adapter.js';
import type { CodexConnection } from './codex-client.js';
import { rec, str, type Rec } from './codex-events.js';
import { sameFolder } from '../history/projects.js';

type Skill = { name: string; path: string; description: string };

export const leadingSkill = (message: SDKUserMessage): string | undefined => {
  const content = message.message.content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content) && content[0]?.type === 'text'
        ? content[0].text
        : '';
  return /^\s*\$([\w.:-]+)(?=\s|$)/.exec(text)?.[1];
};

export class CodexSkills {
  private skills = new Map<string, Skill>();
  private listing?: Promise<void>;

  constructor(
    private readonly client: CodexConnection,
    private readonly cwd: string,
    private readonly ready: Promise<void>,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  invalidate(): void {
    this.listing = undefined;
    this.skills.clear();
  }

  private async read(): Promise<Map<string, Skill>> {
    await this.ready;
    const result = await this.client.request('skills/list', { cwds: [this.cwd] });
    const skills = new Map<string, Skill>();
    for (const value of Array.isArray(result.data) ? result.data : []) {
      const row = rec(value);
      // Codex may spell the folder its own way (drive letter case, a trailing separator).
      const cwd = str(row.cwd);
      if (!cwd || !sameFolder(cwd, this.cwd, this.platform) || !Array.isArray(row.skills)) continue;
      for (const value of row.skills) {
        const skill = rec(value);
        const name = str(skill.name);
        const path = str(skill.path);
        if (skill.enabled !== true || !/^[\w.:-]+$/.test(name) || !path || skills.has(name))
          continue;
        const description =
          str(rec(skill.interface).shortDescription) ||
          str(skill.shortDescription) ||
          str(skill.description);
        skills.set(name, { name, path, description });
      }
    }
    return skills;
  }

  async discover(): Promise<void> {
    if (!this.listing) {
      const listing = this.read()
        .then((skills) => {
          // A skills/changed event invalidates even a request already in flight.
          if (this.listing === listing) this.skills = skills;
        })
        .catch(() => {
          // Older CLIs may not support skills/list. Keep slash commands and text usable.
          if (this.listing === listing) this.listing = undefined;
        });
      this.listing = listing;
    }
    // A slow app-server can still fill the catalog for the next picker or message.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.listing,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 750);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async commands(): Promise<SlashCommand[]> {
    await this.discover();
    return Array.from(this.skills.values(), ({ name, description }) => ({
      name,
      description,
      argumentHint: '',
      skill: name,
    }));
  }

  /** Only a path supplied by this process for this chat can be sent back to Codex. */
  input(message: SDKUserMessage): Rec | undefined {
    const name = leadingSkill(message);
    const skill = name && this.skills.get(name);
    return skill ? { type: 'skill', name: skill.name, path: skill.path } : undefined;
  }
}
