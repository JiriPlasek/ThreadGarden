import {
  methods,
  type EventMsg,
  type MethodName,
  type Params,
  type Request,
  type Response,
  type Result,
} from '@threadgarden/protocol';
import { ServiceError } from '../errors.js';

/** Re-exported: most of the service throws it from here. */
export { ServiceError };

/**
 * Who is calling. `origin` has no default on purpose: a caller that forgot it
 * must not be taken for this machine's own desktop (local-only methods).
 */
export type HandlerCtx = {
  clientId: string;
  /** `local`: the loopback server (this machine's desktop); `remote`: the TLS listener. */
  origin: 'local' | 'remote';
  /** The paired device behind a remote connection. */
  deviceId?: string;
  /**
   * A paired device's socket only: `hello` sets the events it is sent
   * (`undefined`: every event). Answers are not filtered.
   */
  setEvents?: (events: readonly string[] | undefined) => void;
  /**
   * Sends an event to this connection only (`files.changed` to the
   * connection that watches the file). Absent where there is no socket.
   */
  send?: (e: EventMsg) => void;
  /** Runs `cb` once when this connection closes (now, when it already has). */
  onClose?: (cb: () => void) => void;
};
type Handler = (params: unknown, ctx: HandlerCtx) => Promise<unknown>;
type Entry = { handler: Handler; localOnly: boolean };

export class Router {
  private readonly handlers = new Map<string, Entry>();

  constructor(private readonly log: { error(msg: string): void } = { error: () => {} }) {}

  /** `localOnly`: a remote caller gets `FORBIDDEN` before its params are even read. */
  register<M extends MethodName>(
    m: M,
    h: (p: Params<M>, ctx: HandlerCtx) => Promise<Result<M>>,
    opts?: { localOnly?: boolean },
  ): void {
    this.handlers.set(m, { handler: h as Handler, localOnly: opts?.localOnly ?? false });
  }

  async dispatch(req: Request, ctx: HandlerCtx): Promise<Response> {
    const entry = this.handlers.get(req.method);
    const def = (methods as Record<string, (typeof methods)[MethodName] | undefined>)[req.method];
    if (!entry || !def) {
      return {
        id: req.id,
        error: { code: 'METHOD_NOT_FOUND', message: `Unknown method ${req.method}` },
      };
    }
    if (entry.localOnly && ctx.origin !== 'local') {
      return {
        id: req.id,
        error: { code: 'FORBIDDEN', message: `${req.method} is only available on this machine` },
      };
    }
    const parsed = def.params.safeParse(req.params);
    if (!parsed.success) {
      // The schema's own words; zod's `message` is a JSON dump of its issues.
      const message = parsed.error.issues.map((i) => i.message).join('; ');
      return { id: req.id, error: { code: 'INVALID_PARAMS', message } };
    }
    try {
      return { id: req.id, result: await entry.handler(parsed.data, ctx) };
    } catch (err) {
      if (err instanceof ServiceError) {
        return { id: req.id, error: { code: err.code, message: err.message } };
      }
      const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
      this.log.error(`handler ${req.method} failed: ${detail}`);
      return { id: req.id, error: { code: 'INTERNAL', message: 'Internal error' } };
    }
  }
}
