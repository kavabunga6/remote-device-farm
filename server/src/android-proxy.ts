import { createHmac, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { isIPv4 } from 'node:net';
import { isPrivateAddress } from './app-store.js';
import { ApiError, isUuid } from './http-common.js';
import { uiMessage } from './messages.js';
import { getSecretBox, SecretBox } from './secrets.js';
import type { ServerContext } from './server-context.js';

type ProxyContext = { pool: Pool; config: Pick<ServerContext['config'], 'secretsKey'> };
export type AndroidProxy = {
  protocol: 'http' | 'socks5'; host: string; port: number; username?: string; password?: string;
};
export type ProxyChoice = { presetId: string } | AndroidProxy;
export const invalidProxy = () => new ApiError(400, 'invalid_android_proxy', uiMessage('androidProxy.invalid'));
const unavailable = () => new ApiError(409, 'android_proxy_missing', uiMessage('androidProxy.missing'));

function object(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input);
}

export function parseAndroidProxy(input: unknown): AndroidProxy {
  if (!object(input) || Object.keys(input).some(k => !['protocol', 'host', 'port', 'username', 'password'].includes(k))) {
    throw invalidProxy();
  }
  const { protocol, host, port, username = '', password = '' } = input;
  if ((protocol !== 'http' && protocol !== 'socks5') || typeof host !== 'string' || !isIPv4(host) ||
      isPrivateAddress(host) || host.startsWith('192.88.99.') ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof username !== 'string' || typeof password !== 'string' ||
      [username, password].some(v => Buffer.byteLength(v) > 255 || /[\x00-\x1f\x7f]/.test(v)) ||
      (protocol === 'http' && username.includes(':')) || (!!username !== !!password)) throw invalidProxy();
  return { protocol, host, port, ...(username && { username, password }) };
}

export function parseProxyChoice(input: unknown): ProxyChoice {
  if (object(input) && Object.keys(input).length === 1 && typeof input.presetId === 'string' && isUuid(input.presetId)) {
    return { presetId: input.presetId };
  }
  return parseAndroidProxy(input);
}

// Keep credentials out of launch options, saved disks, API responses and
// session logs. Older brokers reject the new nested options instead of ignoring them.
export function splitProxyLaunch(body: Record<string, unknown>) {
  if (Object.hasOwn(body, 'proxy') || Object.hasOwn(body, 'proxyOnly')) throw invalidProxy();
  const raw = body.launchOptions;
  if (!object(raw) || !Object.hasOwn(raw, 'proxy')) {
    return { options: raw, direct: object(raw) && raw.proxyOnly === false };
  }
  const { proxy, ...options } = raw;
  if (options.proxyOnly !== undefined && options.proxyOnly !== true) throw invalidProxy();
  return { options: { ...options, proxyOnly: true }, choice: parseProxyChoice(proxy) };
}

function open(box: SecretBox, sealed: unknown): unknown {
  if (!SecretBox.isSealed(sealed)) throw unavailable();
  try { return JSON.parse(box.open(sealed)); }
  catch { throw unavailable(); }
}

export function readProxyEndpoint(box: SecretBox, sealed: unknown): AndroidProxy {
  return parseAndroidProxy(open(box, sealed));
}

// Acquire the preset lock in the transaction which reserves the queue entry
// or slot, after any external image probes and idempotent replay checks.
export async function selectedProxy(db: Pool | PoolClient, box: SecretBox, choice: ProxyChoice) {
  if (!('presetId' in choice)) {
    const { host, port, username } = choice;
    return { proxy: choice, selection: { host, port, hasCredentials: !!username } };
  }
  const row = (await db.query('SELECT id,name,endpoint FROM android_proxy_presets WHERE id=$1 FOR SHARE', [choice.presetId])).rows[0];
  const proxy = readProxyEndpoint(box, row?.endpoint);
  return { proxy, selection: { presetId: String(row.id), name: String(row.name) } };
}

// Use the caller's connection while holding the profile lock. A second pool
// checkout here would deadlock when many sessions start simultaneously.
export async function profileProxy(client: PoolClient, config: ProxyContext['config'], presetId: string) {
  const box = await getSecretBox(client, config.secretsKey);
  const preset = { presetId };
  const { proxy } = await selectedProxy(client, box, preset);
  return { proxy, seal: () => box.seal(JSON.stringify(preset)) };
}

export async function prepareProxy({ pool, config }: ProxyContext, choice?: ProxyChoice, queued?: string) {
  if (!choice && queued === undefined) return undefined;
  if (queued === undefined) return parseProxyChoice(choice);
  return parseProxyChoice(open(await getSecretBox(pool, config.secretsKey), queued));
}

export async function resolveProxy(context: ProxyContext, choice: ProxyChoice) {
  const box = await getSecretBox(context.pool, context.config.secretsKey);
  return (await selectedProxy(context.pool, box, choice)).proxy;
}

// Protect even a short password from offline guessing. This key is independent
// of the installation key and gets rewrapped on rotation, so retries survive it.
async function requestTag(pool: Pool, box: SecretBox, serialized: string) {
  const read = async () => (await pool.query("SELECT value FROM app_secrets WHERE name='android-proxy-request-key'")).rows[0]?.value;
  let stored = await read();
  if (!stored) {
    await pool.query("INSERT INTO app_secrets(name,value) VALUES('android-proxy-request-key',$1) ON CONFLICT(name) DO NOTHING",
      [box.seal(randomBytes(32).toString('base64'))]);
    stored = await read();
  }
  if (!SecretBox.isSealed(stored)) throw unavailable();
  const key = Buffer.from(box.open(stored), 'base64');
  if (key.length !== 32) throw unavailable();
  return createHmac('sha256', key).update(serialized).digest('hex');
}

export async function proxyForQueue(context: ProxyContext, choice?: ProxyChoice, key?: string) {
  if (!choice) return undefined;
  const box = await getSecretBox(context.pool, context.config.secretsKey);
  const serialized = JSON.stringify(choice);
  return {
    sealed: box.seal(serialized),
    fingerprint: key ? await requestTag(context.pool, box, serialized) : undefined,
    check: (client: PoolClient) => selectedProxy(client, box, choice),
  };
}
