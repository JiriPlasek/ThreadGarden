import {
  DEFAULT_GOAL_TURNS,
  type ImageRef,
  type Params,
  type Result,
} from '@threadgarden/protocol';
import type { Api } from './api';
import type { ChatState } from './chats.svelte';
import type { Runtime } from '../runtime';

type TeamMessage = Params<'chat.teamSend'>;
type TeamStatus = Result<'chat.teamStatus'>;

const rolesPrefix = 'threadgarden.teamRoles.';

// Match the first element of the JSON tuple, including its delimiter.
export const forgetTeamRoles = (machineId: string): void => {
  const prefix = `${rolesPrefix}[${JSON.stringify(machineId)},`;
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix)) localStorage.removeItem(key);
    }
  } catch {
    // Storage may be disabled.
  }
};

const savedRole = (value: unknown): string =>
  typeof value === 'string' && value.length <= 500 ? value : '';

export class AgentTeam {
  mode = $state<Exclude<TeamMessage['mode'], 'goal'> | 'solo'>('solo');
  goalTurns = $state(DEFAULT_GOAL_TURNS);
  rounds = $state(3);
  private roles = $state({ claude: '', codex: '' });
  status = $state.raw<TeamStatus>({ running: false });
  stopping = $state(false);
  problem = $state('');
  private generation = 0;
  private refreshing = false;

  constructor(private readonly rolesKey?: string) {
    if (!rolesKey) return;
    try {
      const saved = localStorage.getItem(rolesKey);
      if (!saved) return;
      const roles = JSON.parse(saved);
      this.roles = { claude: savedRole(roles?.claude), codex: savedRole(roles?.codex) };
    } catch {
      // Storage may be disabled or contain invalid data.
    }
  }

  private saveRoles(): void {
    if (!this.rolesKey) return;
    try {
      if (this.roles.claude || this.roles.codex)
        localStorage.setItem(this.rolesKey, JSON.stringify(this.roles));
      else localStorage.removeItem(this.rolesKey);
    } catch {
      // Keep edits in memory when storage is unavailable.
    }
  }

  get claudeRole() {
    return this.roles.claude;
  }

  set claudeRole(value: string) {
    this.roles.claude = value;
    this.saveRoles();
  }

  get codexRole() {
    return this.roles.codex;
  }

  set codexRole(value: string) {
    this.roles.codex = value;
    this.saveRoles();
  }

  message = (sessionId: string, text: string, images: ImageRef[]): TeamMessage => {
    if (this.mode === 'solo') throw new Error('Choose a team mode first.');
    if (!text.trim()) throw new Error('Add a message for the team.');
    const goal = /^\/goal(?:\s|$)/i.test(text.trim());
    if (/^\/goal\s+clear$/i.test(text.trim()))
      throw new Error('Use Stop all for a shared goal or switch to Claude only for /goal clear.');
    if (goal && !text.trim().slice(5).trim()) throw new Error('Describe the goal after /goal.');
    return {
      sessionId,
      text,
      mode: goal ? 'goal' : this.mode,
      ...(goal ? { goalTurns: this.goalTurns } : {}),
      rounds: this.rounds,
      ...(images.length ? { images } : {}),
      ...(this.claudeRole.trim() ? { claudeRole: this.claudeRole.trim() } : {}),
      ...(this.codexRole.trim() ? { codexRole: this.codexRole.trim() } : {}),
    };
  };

  poll = (api: Api, sessionId: string): void => {
    if (!this.refreshing) void this.refresh(api, sessionId);
  };

  refresh = async (api: Api, sessionId: string): Promise<void> => {
    this.refreshing = true;
    const generation = ++this.generation;
    try {
      const status = await api.request('chat.teamStatus', { sessionId });
      if (generation === this.generation) this.status = status;
    } catch {
      // The next status event or reconnect refreshes the controls.
    } finally {
      if (generation === this.generation) this.refreshing = false;
    }
  };

  send = async (api: Api, message: TeamMessage): Promise<void> => {
    this.problem = '';
    await api.request('chat.teamSend', message);
    if (!this.status.running) this.status = { running: true };
    void this.refresh(api, message.sessionId);
  };

  stop = async (api: Api, sessionId: string, agent?: Runtime): Promise<void> => {
    if (this.stopping) return;
    this.problem = '';
    this.stopping = true;
    try {
      await api.request('chat.teamStop', { sessionId, ...(agent ? { agent } : {}) });
      await this.refresh(api, sessionId);
    } catch (error) {
      this.problem = error instanceof Error ? error.message : String(error);
    } finally {
      this.stopping = false;
    }
  };
}

const resident = new WeakMap<ChatState, { key: string; team: AgentTeam }>();

export const teamFor = (claude: ChatState, machineId: string, codexId: string): AgentTeam => {
  const key = `${rolesPrefix}${JSON.stringify([machineId, claude.sessionId, codexId])}`;
  const cached = resident.get(claude);
  if (cached?.key === key) return cached.team;
  const team = new AgentTeam(key);
  resident.set(claude, { key, team });
  return team;
};
