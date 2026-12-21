import type { MachineScope } from './scope';

type Destination = {
  scope: MachineScope;
  cwd: string;
  sessionId: string | undefined;
  draftKey: string;
  codex: boolean;
  team: boolean;
};

type ComposerTarget = {
  readonly available: boolean;
  readonly canSend: boolean;
  insert: (value: string) => Promise<void>;
  send: (value: string) => Promise<boolean>;
};

/**
 * The shell owns the recording. Only a mounted composer for the original
 * destination can accept the result, even if a pane is reused or closed.
 */
export class YapSession {
  minimized = $state(false);
  target = $state.raw<ComposerTarget | null>(null);

  constructor(
    readonly origin: Destination,
    readonly initialModel: string | undefined,
    /** Identity of the New chat form, whose inputs survive minimization. */
    public form: object | undefined,
  ) {}

  matches(d: Destination): boolean {
    const o = this.origin;
    return (
      o.scope === d.scope &&
      o.cwd === d.cwd &&
      o.sessionId === d.sessionId &&
      o.draftKey === d.draftKey &&
      o.codex === d.codex &&
      o.team === d.team
    );
  }
}
