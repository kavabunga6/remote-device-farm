import type { Request, Response } from 'express';
import { registerAccessResource } from './access-connections.js';
import { ApiError, sessionCommandDeadline, type Session } from './http-common.js';
import { uiMessage } from './messages.js';
import { revalidateRequestAuth, type ServerContext } from './server-context.js';

/** Only this trusted boundary may return an authorization cancellation through an RPC error handler. */
export class LeaseCommandCancelled extends ApiError {
  constructor(status: 401 | 403 | 409 = 409) {
    super(status, status === 401 ? 'unauthorized' : status === 403 ? 'permission_denied' : 'session_inactive',
      uiMessage(status === 401 ? 'ui.89858f87f6ca' : status === 403 ? 'roles.permissionDenied' : 'ui.9fa6e8e66b25'));
  }
}

/** Cancel the RPC and destroy the exact leased worker when an admitted operation loses authority.
 * Aborting an RPC alone does not undo worker side effects. Keep its durable reservation until
 * AgentHub's existing kill/verified-cleanup path releases it; never release a slot here.
 */
export async function runLeaseCommand<T>(context: ServerContext, req: Request, res: Response,
  session: Session, permissions: readonly string[], deadlineAt: number,
  run: (signal: AbortSignal) => Promise<T>,
  { parent, finishIosConnect = false }: { parent?: AbortSignal; finishIosConnect?: boolean } = {}): Promise<T> {
  const controller = new AbortController();
  let dispatched = false, disposed = false, checking = false;
  let cleanup: Promise<void> | undefined;
  let cancelWorker: (() => Promise<void>) | undefined;
  let interruption: Promise<void> | undefined;
  let rejectAbort!: (error: LeaseCommandCancelled) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  // An early access callback can reject before the initial asynchronous authorization finishes.
  void aborted.catch(() => {});
  const stop = async () => {
    const stopped = await context.pool.query(`UPDATE sessions SET state='stopping'
      WHERE id=$1 AND owner_user_id=$2 AND host_id=$3 AND device_kind=$4
      AND device_id IS NOT DISTINCT FROM $5 AND container_id IS NOT DISTINCT FROM $6
      AND profile_id IS NOT DISTINCT FROM $7 AND state IN ('starting','running','stopping') RETURNING id`,
    [session.id, session.ownerId, session.hostId, session.deviceKind, session.deviceId ?? null,
      session.containerId ?? null, session.profileId ?? null]);
    if (stopped.rowCount) {
      // Avoid racing the bound interruption's pending kill with normal durable cleanup.
      await interruption?.catch(() => {});
      context.hub.stopSession(session.hostId, session.id, true);
    }
  };
  const cancel = (status: 401 | 403 | 409 = 409) => {
    if (disposed || controller.signal.aborted) return;
    const error = new LeaseCommandCancelled(status);
    if (dispatched && cancelWorker) {
      interruption = cancelWorker();
      void interruption.catch(() => console.warn('browser_command_interruption_pending'));
    }
    controller.abort(error);
    if (dispatched) {
      cleanup = stop();
      // The response also awaits this attempt. A failed durable write retains the old reservation.
      void cleanup.catch(() => console.warn('browser_command_cleanup_pending'));
    }
    rejectAbort(error);
  };
  const verify = async () => {
    const auth = await revalidateRequestAuth(context, req, res, permissions);
    const active = await context.ownedSession(session.id, auth, true);
    if (active.state !== 'running' || ['ownerId', 'hostId', 'deviceKind', 'deviceId', 'containerId', 'profileId']
      .some(key => active[key as keyof Session] !== session[key as keyof Session]) ||
      session.capabilities?.some(capability => !active.capabilities?.includes(capability))) throw new LeaseCommandCancelled();
    sessionCommandDeadline(active, 1);
  };
  const revoked = () => cancel(403);
  const unregister = registerAccessResource(context.current(res).user.id, revoked);
  const cancelParent = () => cancel();
  const disconnected = () => {
    // The device owns an admitted native controller attachment. Opening another tab
    // must not kill its lease while WebDriverAgent starts. Revocation and expiry still cancel it.
    if (finishIosConnect && session.deviceKind === 'ios-simulator' && dispatched) return;
    if (!res.writableFinished) cancel();
  };
  parent?.addEventListener('abort', cancelParent, { once: true });
  if (parent?.aborted) cancelParent();
  // A cancelled read-only status poll must not destroy an otherwise healthy manual session.
  if (req.method !== 'GET') {
    res.once?.('close', disconnected);
    // The client may have left while the route was checking the session.
    if (res.destroyed) disconnected();
  }
  const deadline = setTimeout(cancel, Math.max(1, deadlineAt - Date.now())); deadline.unref();
  const poll = setInterval(() => {
    if (checking || disposed || controller.signal.aborted) return;
    checking = true;
    void verify().catch(error => cancel(error instanceof ApiError && error.status === 401 ? 401 :
      error instanceof ApiError && error.status === 403 ? 403 : 409)).finally(() => { checking = false; });
  }, 1000);
  poll.unref();
  try {
    const operation = (async () => {
      try { await verify(); }
      catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403))
          throw new LeaseCommandCancelled(error.status);
        throw error;
      }
      controller.signal.throwIfAborted();
      dispatched = true;
      const pending = run(controller.signal);
      cancelWorker = context.hub.captureBrowserCommandCancellation?.(session.hostId, session.id, controller.signal);
      return pending;
    })();
    return await Promise.race([operation, aborted]);
  } catch (error) {
    if (controller.signal.aborted) {
      if (cleanup) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([cleanup.catch(() => {}), new Promise<void>(resolve => {
            timeout = setTimeout(resolve, 3000); timeout.unref();
          })]);
        } finally { clearTimeout(timeout); }
      }
      throw controller.signal.reason;
    }
    throw error;
  } finally {
    disposed = true; clearTimeout(deadline); clearInterval(poll); unregister();
    parent?.removeEventListener('abort', cancelParent); res.off?.('close', disconnected);
  }
}
