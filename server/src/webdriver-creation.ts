import type { Request, Response } from 'express';
import type { Session } from './http-common.js';
import type { ServerContext } from './server-context.js';
import { revalidateRequestAuth } from './server-context.js';
import { renewSessionLease } from './session-lease.js';
import { assertWebDriverSession, proxyWebDriver, WEBDRIVER_PERMISSIONS } from './webdriver-proxy.js';

/** Creation may outlive an explicit TTL, but never an unrenewed lease or hard deadline. */
export async function createLeasedWebDriver(context: ServerContext, req: Request, res: Response,
  session: Session, capabilities: Record<string, unknown>, deadline: number, signal: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const hardDeadline = Math.min(deadline, ...[session.expiresAt, session.idleExpiresAt]
    .filter((value): value is string => !!value).map(Date.parse));
  const timer = setTimeout(abort, Math.max(1, hardDeadline - Date.now()));
  let renewing: Promise<void> | undefined;
  let leaseTimer: ReturnType<typeof setTimeout> | undefined;
  const watchLease = (lease: Session) => {
    assertWebDriverSession(lease);
    if (lease.ownerId !== session.ownerId || lease.hostId !== session.hostId || lease.deviceId !== session.deviceId || lease.deviceKind !== session.deviceKind)
      throw new Error();
    clearTimeout(leaseTimer);
    if (lease.leaseExpiresAt) leaseTimer = setTimeout(abort, Math.max(1, Date.parse(lease.leaseExpiresAt) - Date.now()));
  };
  // Only establishment renews explicit leases automatically.
  const renewal = setInterval(() => {
    if (renewing || controller.signal.aborted) return;
    renewing = (async () => {
      const auth = await revalidateRequestAuth(context, req, res, ['sessions.create', ...WEBDRIVER_PERMISSIONS]);
      await renewSessionLease(context.pool, session.id, session.ownerId);
      const renewed = await context.ownedSession(session.id, auth, true);
      if (!controller.signal.aborted) watchLease(renewed);
    })().catch(abort).finally(() => { renewing = undefined; });
  }, 10_000);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) onAbort();
  });
  try {
    return await Promise.race([aborted, (async () => {
      const auth = await revalidateRequestAuth(context, req, res, ['sessions.create', ...WEBDRIVER_PERMISSIONS]);
      const admitted = await context.ownedSession(session.id, auth, true);
      controller.signal.throwIfAborted();
      watchLease(admitted);
      const result = await proxyWebDriver(context, req, res, admitted, '/session',
        { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } }, 'automation', controller.signal, true, undefined, deadline);
      await renewing;
      controller.signal.throwIfAborted();
      return result;
    })()]);
  } finally {
    controller.signal.removeEventListener('abort', onAbort);
    abort();
    clearTimeout(timer);
    clearInterval(renewal);
    clearTimeout(leaseTimer);
    signal.removeEventListener('abort', abort);
  }
}
