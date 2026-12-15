/**
 * Router handlers for project processes (the `processes` capability): what a
 * chat's folder can run, starting, typing into, resizing, stopping, restarting
 * and dismissing runs, watching their output, and saved commands. Open to
 * paired devices. `sessionId` resolves the chat's folder; the manager keeps
 * every path inside it.
 *
 * `processes.input` carries what the user types. Its data goes to the PTY and
 * nowhere else: every failure here is a `ServiceError` (the router never logs
 * those) and no message mentions `data`.
 */
import { FILES_ERRORS, PROCESS_ERRORS } from '@threadgarden/protocol';
import type { ProcessManager } from '../../processes/manager.js';
import { ServiceError, type HandlerCtx, type Router } from '../router.js';

export type ProcessHandlerDeps = {
  manager: ProcessManager;
  /** The chat's working folder; null: known, without one; undefined: not known here. */
  cwdOf(sessionId: string): Promise<string | null | undefined>;
};

export const registerProcessHandlers = (router: Router, deps: ProcessHandlerDeps): void => {
  const { manager } = deps;

  const project = async (sessionId: string): Promise<string> => {
    const cwd = await deps.cwdOf(sessionId);
    if (!cwd) throw new ServiceError(FILES_ERRORS.noProject, 'This chat has no folder here');
    return cwd;
  };

  /** A native PTY failure means the process is gone; its message never reaches the client. */
  const ended = (err: unknown): ServiceError =>
    err instanceof ServiceError
      ? err
      : new ServiceError(PROCESS_ERRORS.notRunning, 'The process has ended.');

  const native = (act: () => void): Record<string, never> => {
    try {
      act();
    } catch (err) {
      throw ended(err);
    }
    return {};
  };

  router.register('processes.list', async (p) => {
    const cwd = await project(p.sessionId);
    return { ...(await manager.list(cwd)), agentAccess: manager.agentEnabled(cwd) };
  });
  router.register('processes.setAgentAccess', async (p) => {
    manager.setAgentAccess(await project(p.sessionId), p.enabled);
    return {};
  });
  router.register('processes.detect', async (p) => ({
    entries: await manager.detect(await project(p.sessionId), p.path),
  }));
  router.register('processes.all', async () => ({ runs: manager.all() }));
  router.register('processes.start', async (p) =>
    manager.start(await project(p.sessionId), p.folder, p.entry, { cols: p.cols, rows: p.rows }),
  );
  router.register('processes.input', async (p) => native(() => manager.input(p.runId, p.data)));
  router.register('processes.resize', async (p) =>
    native(() => manager.resize(p.runId, { cols: p.cols, rows: p.rows })),
  );
  router.register('processes.stop', async (p) => native(() => manager.stop(p.runId)));
  // Its Ctrl+C writes to the PTY as stop's does.
  router.register('processes.restart', (p) =>
    manager.restart(p.runId, { cols: p.cols, rows: p.rows }).catch((err: unknown) => {
      throw ended(err);
    }),
  );
  router.register('processes.dismiss', async (p) => {
    manager.dismiss(p.runId);
    return {};
  });
  router.register('processes.get', async (p, ctx) => manager.view(p.runId, watcherOf(ctx)));
  router.register('processes.unwatch', async (p, ctx) => {
    manager.unwatch(p.runId, ctx.clientId);
    return {};
  });
  router.register('processes.saveCommand', async (p) =>
    manager.saveCommand(await project(p.sessionId), {
      ...(p.id === undefined ? {} : { id: p.id }),
      name: p.name,
      command: p.command,
    }),
  );
  router.register('processes.deleteCommand', async (p) => {
    manager.deleteCommand(await project(p.sessionId), p.id);
    return {};
  });
};

/** The connection behind a call, when it has a socket to send output to; else none watches. */
const watcherOf = (ctx: HandlerCtx) =>
  ctx.send && ctx.onClose
    ? { clientId: ctx.clientId, send: ctx.send, onClose: ctx.onClose }
    : undefined;
