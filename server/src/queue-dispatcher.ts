import { diagnostic } from './diagnostics.js';
import { uiMessage } from './messages.js';
import type { LaunchOptions } from './launch-options.js';
import type { Pool } from 'pg';
import type { AgentHub } from './agent.js';
import type { Config } from './config.js';
import { recordAuditEvent } from './audit.js';
import { notifyUser, pruneNotifications } from './notifications.js';
import { createSession } from './session-create.js';
import type { GpuMode } from './gpu-modes.js';
import type { LifecyclePolicy } from './session-lifecycle.js';
import { createDeviceSession, type NewDeviceSession } from './device-session.js';
import { resourcePage } from './resource-catalog.js';
import { allocateResources, assignmentState, createQueuedSession, waitingEntry, type WaitingEntry, type AssignDecision } from './resource-allocation.js';
import type { MatchResource } from './resource-matching.js';
import type { ResourceSelector } from './resource-selector.js';
import { assertPermission, roleForUser } from './permissions.js';
import { assertProfileAllowed } from './session-policy.js';
import { ApiError } from './http-common.js';
import { stopAbandonedResource } from './resource-requests.js';
export { assignWaiting } from './resource-allocation.js';
export { queuePosition } from './resource-matching.js';

export const MAX_QUEUE_ENTRIES_PER_USER = 3;
export const EXPIRING_WARNING_MINUTES = 5;
const MAX_SCAN = 200;

export type DispatcherDeps = {
  pool: Pool;
  hub: Pick<AgentHub, 'hasAgent' | 'onSessionClosed'> & Partial<AgentHub>;
  config: Pick<Config, 'queueTtlMinutes' | 'maxSessionsPerUser'> & Partial<Config>;
  policy: LifecyclePolicy;
  // Injected in tests.
  create?: (user: { id: string; role: string }, input: { hostId: string; profileId: string; launchOptions?: LaunchOptions; gpuMode?: GpuMode; adbKeyId?: string | null; leaseTtlSeconds?: number; label?: string | null; sessionId: string; selector?: ResourceSelector }) => Promise<string>;
  createInventory?: (user: { id: string; role: string }, input: NewDeviceSession & { sessionId: string }) => Promise<string>;
};

async function onlineHosts(pool: Pool, hub: DispatcherDeps['hub']): Promise<string[]> {
  const available: Array<{ id: string; free: number }> = [];
  let after = '';
  const upper = (await pool.query('SELECT max(id) AS id FROM hosts')).rows[0]?.id ?? '';
  do {
    const { rows } = await pool.query(
      `SELECT h.id, (SELECT count(*) FROM host_slots s WHERE s.host_id=h.id AND s.session_id IS NULL) AS free
       FROM hosts h
       WHERE h.status='online' AND NOT h.disabled AND h.removed_at IS NULL AND h.last_seen_at > now() - interval '45 seconds'
         AND h.id>$1 AND h.id<=$2 ORDER BY h.id LIMIT 200`, [after, upper],
    );
    available.push(...rows.filter(row => hub.hasAgent(String(row.id))).map(row => ({ id: String(row.id), free: Number(row.free) })));
    if (rows.length < 200) return available.sort((a, b) => b.free - a.free).map(row => row.id);
    after = String(rows.at(-1)!.id);
  } while (true);
}

// A claim records the future session id before creation. After a crash, an existing session wins;
// a missing session can be retried with that same id, so overlapping attempts cannot launch twice.
async function recoverAssigned(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE queue_entries q SET
       state=CASE WHEN q.cancel_requested THEN 'cancelled' WHEN q.expires_at<=now() THEN 'expired' ELSE 'waiting' END,
       session_id=NULL,claimed_at=NULL,
       resolved_at=CASE WHEN q.cancel_requested OR q.expires_at<=now() THEN now() ELSE NULL END
     WHERE q.state='assigned' AND q.resolved_at IS NULL AND COALESCE(q.claimed_at,q.created_at)<now()-interval '2 minutes'
       AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id=q.session_id)
       AND NOT EXISTS (SELECT 1 FROM rental_history r WHERE r.session_id=q.session_id)`,
  );
  await pool.query(
    `UPDATE queue_entries q SET resolved_at=COALESCE(q.resolved_at,now())
     WHERE q.state='assigned' AND q.resolved_at IS NULL
       AND (EXISTS (SELECT 1 FROM sessions s WHERE s.id=q.session_id)
         OR EXISTS (SELECT 1 FROM rental_history r WHERE r.session_id=q.session_id))`,
  );
}

async function notifyAssigned(pool: Pool): Promise<void> {
  const pending = await pool.query(
    `SELECT q.user_id,q.session_id,p.name
     FROM queue_entries q JOIN sessions s ON s.id=q.session_id
     LEFT JOIN profiles p ON p.id=s.profile_id
     WHERE q.state='assigned' AND NOT EXISTS (
       SELECT 1 FROM notifications n WHERE n.session_id=q.session_id AND n.kind='queue.assigned')
     ORDER BY q.created_at,q.id LIMIT ${MAX_SCAN}`,
  );
  for (const row of pending.rows) {
    await notifyUser(pool, String(row.user_id), {
      kind: 'queue.assigned', title: uiMessage('ui.bc915d25ff15'),
      body: uiMessage('ui.bc5fd0c83e94', { p0: row.name ?? '' }).trim(), sessionId: String(row.session_id),
    });
  }
}

export async function runQueuePass(deps: DispatcherDeps): Promise<void> {
  const { pool } = deps;
  await recoverAssigned(pool);
  const abandoned = await pool.query("SELECT id FROM queue_entries WHERE cancel_requested AND state='assigned'");
  for (const row of abandoned.rows) await stopAbandonedResource(deps, String(row.id));
  await pool.query(
    "UPDATE queue_entries SET state='expired',resolved_at=now() WHERE state='waiting' AND expires_at <= now()",
  );
  // Bound one pass to its initial queue; continuous arrivals belong to the next pass.
  const boundary = (await pool.query<{ id: string; created: string }>(
    `SELECT id,created_at::text AS created FROM queue_entries WHERE state='waiting' ORDER BY created_at DESC,id DESC LIMIT 1`,
  )).rows[0];
  const hosts = await onlineHosts(pool, deps.hub);
  if (boundary && hosts.length) await dispatchPages(deps, hosts, boundary);
  await notifyAssigned(pool);
}

type QueueCursor = { id: string; created: string };

async function dispatchPages(deps: DispatcherDeps, hosts: string[], boundary: QueueCursor): Promise<void> {
  const state = assignmentState();
  const create = deps.create ?? ((user, input) => createSession(
    { pool: deps.pool, hub: deps.hub as AgentHub, config: deps.config as Config }, user, input));
  const createInventory = deps.createInventory ?? ((user, input) => createDeviceSession(
    { pool: deps.pool, hub: deps.hub as AgentHub, config: deps.config as Config }, user, input));
  const catalogue = async function* (entry: WaitingEntry) {
    let cursor: string | undefined;
    do {
      const role = await roleForUser(deps.pool, entry.userId);
      if (!role) throw new ApiError(403, 'permission_denied', uiMessage('roles.permissionDenied'));
      const user = { id: entry.userId, role: role.roleBuiltin === 'admin' ? 'admin' : 'user', ...role };
      assertPermission(user, 'sessions.create');
      const target = entry.selector?.kind === 'emulator' ? entry.selector.profileId : `device-${entry.selector?.kind}`;
      if (target) await assertProfileAllowed(deps.pool, user, target);
      const page = await resourcePage(deps.pool, user, { includeBusy: false, selector: entry.selector, cursor });
      yield page.resources;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  };
  let after: QueueCursor | undefined;
  do {
    const waiting = await deps.pool.query(
      `SELECT q.*,q.created_at::text AS cursor_created_at,u.role,u.username
       FROM queue_entries q JOIN users u ON u.id=q.user_id
       WHERE q.state='waiting' AND u.removed_at IS NULL
         AND EXISTS (SELECT 1 FROM launch_settings ls WHERE ls.id
           AND (CASE q.resource_kind WHEN 'browser' THEN 'web' WHEN 'ios-simulator' THEN 'ios' ELSE 'android' END) = ANY(ls.enabled_platforms))
         AND ($1::timestamptz IS NULL OR (q.created_at,q.id)>($1::timestamptz,$2::uuid))
         AND (q.created_at,q.id)<=($3::timestamptz,$4::uuid)
       ORDER BY q.created_at,q.id LIMIT ${MAX_SCAN}`,
      [after?.created ?? null, after?.id ?? null, boundary.created, boundary.id],
    );
    if (!waiting.rows.length) return;
    await allocateResources(waiting.rows.map(waitingEntry), hosts, catalogue,
      (entry, resource) => createQueuedSession(deps.pool, entry, user => resource.kind === 'emulator'
        ? create(user, { hostId: resource.hostId, profileId: resource.profileId!, launchOptions: entry.launchOptions,
          gpuMode: entry.gpuMode, adbKeyId: entry.adbKeyId, leaseTtlSeconds: entry.leaseTtlSeconds, label: entry.label, sessionId: entry.id, selector: entry.selector })
        : createInventory(user, { hostId: resource.hostId, kind: resource.kind as NewDeviceSession['kind'],
          deviceId: resource.deviceId!, sessionId: entry.id, label: entry.label, leaseTtlSeconds: entry.leaseTtlSeconds, selector: entry.selector })),
      async (entry, decision) => {
        await resolveQueueEntry(deps.pool, entry, decision);
        if (decision.kind === 'assigned') await stopAbandonedResource(deps, entry.id);
      }, state);
    if (waiting.rows.length < MAX_SCAN) return;
    // Text preserves PostgreSQL microseconds that a JavaScript Date would truncate.
    const last = waiting.rows.at(-1)!;
    after = { id: String(last.id), created: String(last.cursor_created_at) };
  } while (true);
}

async function resolveQueueEntry(pool: Pool, entry: WaitingEntry, decision: AssignDecision): Promise<void> {
  if (decision.kind === 'assigned') {
    await pool.query(
      "UPDATE queue_entries SET session_id=$2,resolved_at=now() WHERE id=$1 AND state='assigned'",
      [entry.id, decision.sessionId],
    );
    await recordAuditEvent(pool, {
      action: 'queue.assigned', actor: { id: entry.userId, username: entry.username }, targetType: 'queue', targetId: entry.id,
    }).catch(() => {});
  } else if (decision.kind === 'cancel') {
    await pool.query("UPDATE queue_entries SET state='cancelled',resolved_at=now(),error_code=$2 WHERE id=$1 AND state='waiting'", [entry.id, decision.code]);
    await recordAuditEvent(pool, {
      action: 'queue.cancelled', actor: { id: entry.userId, username: entry.username }, targetType: 'queue', targetId: entry.id, outcome: 'failed',
    }).catch(() => {});
  }
}

// Notifications derived from session state: ready and about to be released. Deduplicated through the notifications table.
export async function runNotificationPass(pool: Pool, policy: LifecyclePolicy): Promise<void> {
  const ready = await pool.query(
    `SELECT s.id,s.owner_user_id,p.name FROM sessions s JOIN profiles p ON p.id=s.profile_id
     WHERE s.state='running' AND s.started_at > now() - interval '15 minutes'
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.session_id=s.id AND n.kind='session.ready')`,
  );
  for (const row of ready.rows) {
    await notifyUser(pool, String(row.owner_user_id), {
      kind: 'session.ready', title: uiMessage('ui.ad0b444760b8'), body: String(row.name), sessionId: String(row.id),
    });
  }
  if (policy.idleMinutes <= 0 && policy.maxHours <= 0) return;
  const soon = await pool.query(
    `SELECT s.id,s.owner_user_id,p.name,
       ($1::integer > 0 AND s.last_activity_at + make_interval(mins => $1::integer) BETWEEN now() AND now() + make_interval(mins => $3::integer)) AS idle_soon
     FROM sessions s JOIN profiles p ON p.id=s.profile_id
     WHERE s.state='running' AND (
       ($1::integer > 0 AND s.last_activity_at + make_interval(mins => $1::integer) BETWEEN now() AND now() + make_interval(mins => $3::integer)
         AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.session_id=s.id AND n.kind='session.expiring' AND n.created_at > s.last_activity_at))
       OR
       ($2::integer > 0 AND s.created_at + make_interval(hours => $2::integer) BETWEEN now() AND now() + make_interval(mins => $3::integer)
         AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.session_id=s.id AND n.kind='session.expiring' AND n.created_at > now() - interval '15 minutes')))`,
    [policy.idleMinutes, policy.maxHours, EXPIRING_WARNING_MINUTES],
  );
  for (const row of soon.rows) {
    await notifyUser(pool, String(row.owner_user_id), {
      kind: 'session.expiring', title: uiMessage('ui.925c51d7aa64'),
      body: row.idle_soon
        ? uiMessage('ui.497169219a42', { p0: row.name })
        : uiMessage('ui.c5d0305a1a5e', { p0: row.name }),
      sessionId: String(row.id),
    });
  }
}

export type QueueDispatcher = { trigger: () => void; stop: () => Promise<void>; runOnce: () => Promise<void> };

export function startQueueDispatcher(deps: DispatcherDeps, everyMs = 5_000): QueueDispatcher {
  let running: Promise<void> | null = null;
  let stopped = false;
  let again = false;
  let pruned = 0;
  const runOnce = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        await runQueuePass(deps).catch(() => console.error(diagnostic('queue-dispatcher.9eeab180c1')));
        if (stopped) break;
        await runNotificationPass(deps.pool, deps.policy).catch(() => console.error(diagnostic('queue-dispatcher.ab0a2b5884')));
        if (Date.now() - pruned > 3_600_000) {
          pruned = Date.now();
          await pruneNotifications(deps.pool).catch(() => {});
        }
      } while (again && !stopped);
    })().finally(() => { running = null; });
    return running;
  };
  let debounce: NodeJS.Timeout | null = null;
  const trigger = () => {
    if (stopped || debounce) return;
    debounce = setTimeout(() => { debounce = null; void runOnce(); }, 300);
    debounce.unref();
  };
  const timer = setInterval(() => void runOnce(), everyMs);
  timer.unref();
  const unsubscribe = deps.hub.onSessionClosed(trigger);
  return { trigger, runOnce, stop: () => {
    stopped = true;
    again = false;
    clearInterval(timer);
    if (debounce) clearTimeout(debounce);
    debounce = null;
    unsubscribe?.();
    return running ?? Promise.resolve();
  } };
}
