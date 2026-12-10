import type { Request, Response } from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import type { ServerContext } from './server-context.js';
import { revalidateRequestAuth } from './server-context.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { resourcePages } from './resource-catalog.js';
import { matchesResource } from './resource-matching.js';
import { enqueueResourceRequest, abandonResourceRequest } from './resource-requests.js';
import { renewSessionLease } from './session-lease.js';
import { parseWebDriverCapabilities } from './webdriver-capabilities.js';
import { WEBDRIVER_PERMISSIONS } from './webdriver-proxy.js';
import { createLeasedWebDriver } from './webdriver-creation.js';
import type { QueueDispatcher } from './queue-dispatcher.js';
import { sessionArtifacts } from './session-artifacts.js';

export async function establishWebDriver(context: ServerContext, dispatcher: QueueDispatcher | null,
  req: Request, res: Response, signal: AbortSignal) {
  const user = (await revalidateRequestAuth(context, req, res, ['sessions.create', ...WEBDRIVER_PERMISSIONS])).user;
  const alternatives = parseWebDriverCapabilities(req.body);
  const availability = async (selector: typeof alternatives[number]['selector']) => {
    let matched = false;
    for await (const resources of resourcePages(context.pool, user, { includeBusy: true, selector })) {
      for (const resource of resources) {
        if (!matchesResource(selector, resource)) continue;
        matched = true;
        if (resource.state === 'free') return 'free';
      }
    }
    return matched ? 'busy' : 'missing';
  };
  const states: string[] = [];
  // Chrome may use the worker's Chromium profile, but prefer actual Chrome, including busy Chrome.
  for (const alternative of alternatives) {
    let state = await availability(alternative.selector);
    if (alternative.selector.browserName === 'chrome' && state === 'missing') {
      const chromium = { ...alternative.selector, browserName: 'chromium' as const };
      const fallback = await availability(chromium);
      if (fallback !== 'missing') { alternative.selector = chromium; state = fallback; }
    }
    states.push(state);
  }
  const chosen = alternatives[states.indexOf('free')] ?? alternatives[states.indexOf('busy')] ?? alternatives[0]!;
  const deadline = Date.now() + chosen.queueTimeoutMs;
  const managed = chosen.leaseTtlSeconds === undefined;
  const queued = await enqueueResourceRequest(context, user, { label: chosen.label, leaseTtlSeconds: chosen.leaseTtlSeconds ?? 300 }, undefined, chosen.selector);
  const abandon = () => { void abandonResourceRequest(context, queued.id, user.id).catch(() => {}); };
  signal.addEventListener('abort', abandon, { once: true });
  if (signal.aborted) abandon();
  let completed = false;
  try {
    dispatcher?.trigger();
    let renewedAt = 0;
    while (true) {
      signal.throwIfAborted();
      if (Date.now() >= deadline) throw new ApiError(503, 'webdriver_queue_timeout', uiMessage('api.provider_unavailable'));
      const fresh = await revalidateRequestAuth(context, req, res, ['sessions.create', ...WEBDRIVER_PERMISSIONS]);
      const row = (await context.pool.query(`SELECT q.state,q.resolved_at,s.state AS session_state FROM queue_entries q
        LEFT JOIN sessions s ON s.id=q.session_id WHERE q.id=$1 AND q.user_id=$2`, [queued.id, user.id])).rows[0];
      if (!row || ['cancelled', 'expired'].includes(row.state) || (row.state === 'assigned' &&
          ((row.resolved_at && !row.session_state) || (row.session_state && !['starting', 'running'].includes(row.session_state)))))
        throw new ApiError(503, 'webdriver_start_failed', uiMessage('api.provider_unavailable'));
      if (row.session_state && Date.now() - renewedAt >= 10_000) {
        await renewSessionLease(context.pool, queued.id, user.id);
        renewedAt = Date.now();
      }
      if (row.session_state === 'running') {
        const session = await context.ownedSession(queued.id, fresh, true);
        if (chosen.recordVideo) {
          const artifacts = sessionArtifacts(context.hub);
          if (!artifacts) throw new ApiError(503, 'artifacts_unavailable', uiMessage('api.provider_unavailable'));
          await artifacts.startVideo(session.id, session.hostId, session.ownerId);
        }
        const result = await createLeasedWebDriver(context, req, res, session, chosen.capabilities, deadline, signal);
        signal.throwIfAborted();
        if (result.status !== 200) return result;
        const value = result.body.value as { sessionId?: unknown } | null;
        if (!value || typeof value.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value.sessionId))
          throw new ApiError(502, 'webdriver_unavailable', uiMessage('api.provider_unavailable'));
        await context.pool.query(`INSERT INTO webdriver_bindings(driver_id,session_id,owner_user_id,managed_lease) VALUES($1,$2,$3,$4)`,
          [value.sessionId, queued.id, user.id, managed]);
        completed = true;
        return { ...result, farmSessionId: queued.id };
      }
      await delay(Math.min(100, Math.max(1, deadline - Date.now())), undefined, { signal });
    }
  } finally {
    signal.removeEventListener('abort', abandon);
    if (!completed) await abandonResourceRequest(context, queued.id, user.id);
  }
}
