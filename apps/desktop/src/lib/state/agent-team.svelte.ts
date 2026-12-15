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

export class AgentTeam {
  mode = $state<Exclude<TeamMessage['mode'], 'goal'> | 'solo'>('solo');
  goalTurns = $state(DEFAULT_GOAL_TURNS);
  rounds = $state(3);
  claudeRole = $state('');
  codexRole = $state('');
  status = $state.raw<TeamStatus>({ running: false });
  stopping = $state(false);
  problem = $state('');
  private generation = 0;
  private refreshing = false;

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

const resident = new WeakMap<ChatState, AgentTeam>();

export const teamFor = (claude: ChatState): AgentTeam => {
  let team = resident.get(claude);
  if (!team) {
    team = new AgentTeam();
    resident.set(claude, team);
  }
  return team;
};
