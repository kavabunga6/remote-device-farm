import type { Pool, PoolClient } from 'pg';
import { parseAndroidProxy, type selectedProxy } from './android-proxy.js';
import { isUuid } from './http-common.js';
import { SecretBox } from './secrets.js';

type Selected = Awaited<ReturnType<typeof selectedProxy>>;

// The gateway owns the route. This is display data only, never input to a
// reconnect or launch. Associate it with the lease, not the current profile.
export async function rememberProxy(client: PoolClient, id: string, box: SecretBox, { proxy, selection }: Selected) {
  const view = box.seal(JSON.stringify({ session: id, protocol: proxy.protocol, selection }));
  await client.query(`INSERT INTO session_network(session_id,proxy_view) VALUES ($1,$2)
    ON CONFLICT(session_id) DO UPDATE SET proxy_view=EXCLUDED.proxy_view`, [id, view]);
}

export async function proxySelection(pool: Pool, id: string, box: SecretBox, protocol: unknown) {
  const sealed = (await pool.query('SELECT proxy_view FROM session_network WHERE session_id=$1', [id])).rows[0]?.proxy_view;
  if (!SecretBox.isSealed(sealed)) return;
  try {
    const view = JSON.parse(box.open(sealed));
    if (view.session !== id || view.protocol !== protocol) return;
    const { presetId, name, host, port, hasCredentials } = view.selection;
    if (presetId !== undefined) {
      if (typeof presetId === 'string' && isUuid(presetId) && typeof name === 'string' && name.trim() && name.length <= 64 &&
          !/[\x00-\x1f\x7f]/.test(name)) return { presetId, name };
    } else if (typeof hasCredentials === 'boolean') {
      const endpoint = parseAndroidProxy({ protocol, host, port });
      return { host: endpoint.host, port: endpoint.port, hasCredentials };
    }
  } catch {
    // Invalid metadata must not expose secrets or prevent an emergency reset.
    return;
  }
}

// Until the two console commands are confirmed, speed and delay can be
// partially applied. Never overwrite the independent proxy selection.
export async function rememberConditions(pool: Pool, id: string, params: Record<string, unknown> | null) {
  const { profile, speed, delay = 'none' } = params ?? {};
  const conditions = !params ? { unknown: true } : typeof profile === 'string' ? { profile } : { speed, delay };
  await pool.query(`INSERT INTO session_network(session_id,conditions)
    SELECT id,$2 FROM sessions WHERE id=$1 AND state='running'
    ON CONFLICT(session_id) DO UPDATE SET conditions=EXCLUDED.conditions`, [id, conditions]);
}

export async function networkConditions(pool: Pool, id: string, emulatorParams = '') {
  const current = (await pool.query('SELECT conditions FROM session_network WHERE session_id=$1', [id])).rows[0]?.conditions;
  if (current) return current;
  const tokens = emulatorParams.split(/ +/);
  const arg = (flag: string, fallback: string) => {
    const i = tokens.indexOf(flag);
    return i < 0 ? fallback : tokens[i + 1] ?? fallback;
  };
  return { speed: arg('-netspeed', 'full'), delay: arg('-netdelay', 'none') };
}
