import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { invalidProxy, parseAndroidProxy, readProxyEndpoint, type AndroidProxy } from './android-proxy.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import type { SecretBox } from './secrets.js';

type StoredPreset = { id: string; name: string; protocol: AndroidProxy['protocol']; endpoint: string };
const conflict = () => new ApiError(409, 'android_proxy_stale', uiMessage('androidProxy.stale'));
export const duplicateProxy = () => new ApiError(409, 'proxy_name_conflict', uiMessage('androidProxy.duplicate'));

// A new seal is generated on every edit. Only its opaque revision, never the
// ciphertext or the credentials themselves, may leave the server.
function revision(row: Pick<StoredPreset, 'endpoint'>) {
  return createHash('sha256').update(row.endpoint).digest('hex');
}

export function adminProxy(row: StoredPreset, box: SecretBox) {
  const base = { id: row.id, name: row.name, protocol: row.protocol, revision: revision(row) };
  try {
    const { host, port, username, protocol } = readProxyEndpoint(box, row.endpoint);
    return { ...base, protocol, host, port, hasCredentials: !!username };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    // A damaged record can be replaced without exposing its contents or
    // blocking administration of the other presets.
    return { ...base, host: null, port: null, hasCredentials: null };
  }
}

export function parsePreset(input: unknown, editing = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidProxy();
  const allowed = editing ? ['name', 'proxy', 'revision', 'credentials'] : ['name', 'proxy'];
  const { name, proxy } = input as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim() || name.length > 64 || /[\x00-\x1f\x7f]/.test(name) ||
      Object.keys(input).some(k => !allowed.includes(k))) throw invalidProxy();
  return { name: name.trim(), endpoint: parseAndroidProxy(proxy) };
}

export function parsePresetEdit(input: unknown) {
  const { name, endpoint } = parsePreset(input, true);
  const { revision, credentials, proxy } = input as Record<string, unknown>;
  if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision) ||
      (credentials !== 'keep' && credentials !== 'clear' && credentials !== 'replace')) throw invalidProxy();
  const supplied = Object.hasOwn(proxy as object, 'username') || Object.hasOwn(proxy as object, 'password');
  if (credentials === 'replace' ? !endpoint.username : supplied) throw invalidProxy();
  return { name, endpoint, credentials, revision };
}

export async function removePreset(pool: Pool, id: string, match: string | undefined) {
  // Older clients omit If-Match. The panel always sends the revision the
  // administrator saw, so an edit cannot silently change the deletion target.
  if (match === undefined) return pool.query('DELETE FROM android_proxy_presets WHERE id=$1', [id]);
  if (!/^"[0-9a-f]{64}"$/.test(match)) throw invalidProxy();
  const previous = (await pool.query<Pick<StoredPreset, 'endpoint'>>('SELECT endpoint FROM android_proxy_presets WHERE id=$1', [id])).rows[0];
  if (!previous || revision(previous) !== match.slice(1, -1)) throw conflict();
  const result = await pool.query('DELETE FROM android_proxy_presets WHERE id=$1 AND endpoint=$2', [id, previous.endpoint]);
  if (!result.rowCount) throw conflict();
  return result;
}

export async function editPreset(pool: Pool, box: SecretBox, id: string, edit: ReturnType<typeof parsePresetEdit>) {
  const previous = (await pool.query<StoredPreset>('SELECT id, name, protocol, endpoint FROM android_proxy_presets WHERE id=$1', [id])).rows[0];
  if (!previous || revision(previous) !== edit.revision) throw conflict();
  const { name, credentials } = edit;
  let { endpoint } = edit;
  if (credentials === 'keep') {
    const saved = readProxyEndpoint(box, previous.endpoint);
    // Never forward saved credentials to a different server or protocol.
    if (!saved.username || saved.protocol !== endpoint.protocol || saved.host !== endpoint.host ||
        saved.port !== endpoint.port) throw invalidProxy();
    endpoint = saved;
  }
  // Compare and swap under the same row lock as launch resolution. Never
  // delete and recreate the row: profiles and pending requests reference its id.
  try {
    const result = await pool.query<StoredPreset>(
      'UPDATE android_proxy_presets SET name=$2,protocol=$3,endpoint=$4 WHERE id=$1 AND endpoint=$5 RETURNING id,name,protocol,endpoint',
      [id, name, endpoint.protocol, box.seal(JSON.stringify(endpoint)), previous.endpoint]);
    if (!result.rows[0]) throw conflict();
    return adminProxy(result.rows[0], box);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw duplicateProxy();
    throw error;
  }
}
