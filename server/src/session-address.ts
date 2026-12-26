import { isAdbPortInRange } from './adb-access.js';
import type { User } from './auth.js';
import { hasPermission } from './permissions.js';
import type { ServerContext } from './server-context.js';

export async function sessionAddresses(context: ServerContext, user: User, ids: string[]) {
  const ports = context.config.adbPorts;
  const addresses = new Map<string, string>();
  if (!ports || !ids.length || !hasPermission(user, 'sessions.adb')) return addresses;
  const { rows } = await context.pool.query(
    `SELECT s.id,s.host_id,a.port FROM sessions s JOIN adb_port_access a ON a.session_id=s.id
     WHERE s.id=ANY($1::uuid[]) AND s.state='running' AND s.owner_user_id=$2 AND a.owner_user_id=$2
     AND (a.expires_at IS NULL OR a.expires_at>now())
     AND (s.lease_expires_at IS NULL OR s.lease_expires_at>now())
     AND ($3::integer <= 0 OR s.created_at > now() - make_interval(hours => $3::integer))`, [ids, user.id, context.config.maxSessionHours ?? 0]);
  for (const row of rows) {
    if (isAdbPortInRange(ports, Number(row.port)) && context.hub.hasAgent(row.host_id, row.id)) {
      const host = ports.host.includes(':') && !ports.host.startsWith('[') ? '[' + ports.host + ']' : ports.host;
      addresses.set(row.id, host + ':' + row.port);
    }
  }
  return addresses;
}
