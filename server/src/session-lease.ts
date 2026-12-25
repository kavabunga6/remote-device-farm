import { uiMessage } from './messages.js';
import type { Pool } from 'pg';
import { ApiError } from './http-common.js';

type LeaseListener = (expiry: number) => void;
const leaseListeners = new WeakMap<Pick<Pool, 'query'>, Map<string, Set<LeaseListener>>>();

// Keep already-open sockets in sync even when a renewal lands just before
// expiry, between their periodic authorization checks.
export function watchLease(pool: Pick<Pool, 'query'>, sessionId: string, listener: LeaseListener): () => void {
  const sessions = leaseListeners.get(pool) ?? new Map<string, Set<LeaseListener>>();
  leaseListeners.set(pool, sessions);
  const listeners = sessions.get(sessionId) ?? new Set<LeaseListener>();
  sessions.set(sessionId, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && sessions.get(sessionId) === listeners) sessions.delete(sessionId);
  };
}

// Explicit leases are opt-in for automation; interactive sessions keep the normal lifecycle policy.
export function parseLeaseTtlSeconds(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 30 || value > 3600) {
    throw new ApiError(400, 'invalid_lease_ttl', uiMessage('ui.c2ef20278721', {}, 'en'));
  }
  return value;
}

export async function initializeSessionLease(pool: Pick<Pool, 'query'>, sessionId: string, ttl: number | undefined): Promise<void> {
  if (ttl === undefined) return;
  await pool.query(`UPDATE sessions SET lease_ttl_seconds=$2,lease_expires_at=now()+make_interval(secs => $2::integer) WHERE id=$1`, [sessionId, ttl]);
}

export async function renewSessionLease(pool: Pick<Pool, 'query'>, sessionId: string, ownerId?: string): Promise<void> {
  const result = await pool.query(
    `UPDATE sessions SET lease_expires_at=GREATEST(lease_expires_at,now()+make_interval(secs => lease_ttl_seconds)),last_activity_at=now()
     WHERE id=$1 AND ($2::uuid IS NULL OR owner_user_id=$2)
       AND state IN ('starting','running') AND lease_expires_at > now() RETURNING id,lease_expires_at`, [sessionId, ownerId ?? null],
  );
  if (!result.rowCount) throw new ApiError(409, 'session_lease_expired', uiMessage('ui.612767b028f1', {}, 'en'));
  const listeners = leaseListeners.get(pool)?.get(sessionId);
  if (listeners) {
    const expires = new Date(result.rows[0].lease_expires_at).getTime();
    for (const listener of listeners) listener(expires);
  }
}
