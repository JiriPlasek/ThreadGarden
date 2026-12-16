import {
  DEFAULT_GOAL_TURNS,
  TEAM_CREATE_CAPABILITY,
  type ImageRef,
  type Params,
} from '@threadgarden/protocol';
import { defaultRow, type Runtime } from '#lib/runtime.js';
import type { TeamSeed } from '#lib/state/agent-team.svelte.js';
import type { ModelChoice } from '#lib/state/interaction.svelte.js';

export type TeamMode = 'smart' | 'both' | 'mentions' | 'delegate';

/** One agent's picks in New chat: an empty model or effort means its default. */
export type AgentPick = { model: string; effort: string; permissionMode: string };
const freshPick = (): AgentPick => ({ model: '', effort: '', permissionMode: 'default' });

/**
 * New chat's Claude + Codex team: the same settings as a chat's Team
 * settings, plus who starts and each agent's model, effort and permission
 * mode. One instance lives across opens (`teamSetup`), like the dialog's
 * runtime and model; model and effort picks are kept only on the same machine.
 */
export class TeamSetup {
  mode = $state<TeamMode>('both');
  lead = $state<Runtime>('claude');
  rounds = $state(3);
  goalTurns = $state(DEFAULT_GOAL_TURNS);
  claudeRole = $state('');
  codexRole = $state('');
  claude = $state<AgentPick>(freshPick());
  codex = $state<AgentPick>(freshPick());
  private machineId: string | null = null;
  private started = false;

  /** The first open: both agents start at the user's default permission mode. Later picks stay. */
  startWith(permissionMode: string): void {
    if (this.started) return;
    this.started = true;
    this.claude = { ...this.claude, permissionMode };
    this.codex = { ...this.codex, permissionMode };
  }

  /** The dialog's machine: another one drops the model and effort picks. */
  onMachine(machineId: string): void {
    if (this.machineId !== null && this.machineId !== machineId) {
      this.claude = { ...this.claude, model: '', effort: '' };
      this.codex = { ...this.codex, model: '', effort: '' };
    }
    this.machineId = machineId;
  }

  /** The chat's team settings for `seedTeam`. */
  seed(): TeamSeed {
    return {
      mode: this.mode,
      rounds: this.rounds,
      goalTurns: this.goalTurns,
      claudeRole: this.claudeRole,
      codexRole: this.codexRole,
    };
  }

  /**
   * Throws what the chat would refuse in a first team message; true for a
   * shared goal. New project and Clone ask before making anything.
   */
  check(message: string): boolean {
    const text = message.trim();
    if (!text) throw new Error('Add a message for the team.');
    if (/^\/goal\s+clear$/i.test(text))
      throw new Error('Use Stop all for a shared goal or switch to Claude only for /goal clear.');
    const goal = /^\/goal(?:\s|$)/i.test(text);
    if (goal && !text.slice(5).trim()) throw new Error('Describe the goal after /goal.');
    return goal;
  }

  /**
   * The `chat.createTeam` request for the first message, by the chat's own
   * rules (`AgentTeam.message`): `/goal …` opens a shared goal.
   */
  request(o: {
    cwd: string;
    text: string;
    images: ImageRef[];
    claudeId: string;
    codexId: string;
    claudeModel?: string;
    codexModel?: string;
  }): Params<'chat.createTeam'> {
    const goal = this.check(o.text);
    const agent = (sessionId: string, pick: AgentPick, model?: string) => ({
      sessionId,
      ...(model ? { model } : {}),
      ...(pick.effort ? { effort: pick.effort } : {}),
      permissionMode: pick.permissionMode,
    });
    return {
      cwd: o.cwd,
      lead: this.lead,
      claude: agent(o.claudeId, this.claude, o.claudeModel),
      codex: agent(o.codexId, this.codex, o.codexModel),
      text: o.text,
      ...(o.images.length ? { images: o.images } : {}),
      mode: goal ? 'goal' : this.mode,
      ...(goal ? { goalTurns: this.goalTurns } : {}),
      rounds: this.rounds,
      ...(this.claudeRole.trim() ? { claudeRole: this.claudeRole.trim() } : {}),
      ...(this.codexRole.trim() ? { codexRole: this.codexRole.trim() } : {}),
    };
  }
}

export const teamSetup = new TeamSetup();

/** New chat offers Claude + Codex: the team setting is on and the machine can start one now. */
export const teamOffered = (o: {
  teamSetting: boolean;
  connected: boolean;
  capabilities: readonly string[];
  codexOffered: boolean;
}): boolean =>
  o.teamSetting && o.connected && o.codexOffered && o.capabilities.includes(TEAM_CREATE_CAPABILITY);

/** The model row shown for a pick: the pick when the machine offers it, else its default row. */
export const pickedModel = (rows: readonly ModelChoice[], pick: AgentPick): string =>
  rows.some((m) => m.value === pick.model) ? pick.model : (defaultRow(rows)?.value ?? '');

/** The effort levels of the model shown for a pick. */
export const effortLevels = (rows: readonly ModelChoice[], pick: AgentPick): string[] =>
  rows.find((m) => m.value === pickedModel(rows, pick))?.supportedEffortLevels ?? [];
