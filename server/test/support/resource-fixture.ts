import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { apiFixture, credentials, memberCredentials } from './api-fixture.js';
import { runQueuePass } from '../../src/queue-dispatcher.js';

export const memberId = '11111111-1111-4111-8111-111111111111';
export async function resourceFixture() {
  const f = await apiFixture();
  const calls: Array<{ session: string; action: string; params: Record<string, unknown> }> = [];
  let reply: { status: number; body: { value: unknown } } | undefined;
  let during: (() => Promise<void>) | undefined;
  const drivers = new Map<string, string>();
  f.hub.command = async (_host, session, action, params) => {
    calls.push({ session, action, params });
    if (action === 'start') return { ready: true, capabilities: ['webdriver', 'shell'] };
    if (action === 'stop' || action === 'kill') return {};
    assert.equal(action, 'webdriver');
    await during?.();
    if (reply) return reply;
    if (params.path === '/session') {
      const id = randomUUID(); drivers.set(session, id);
      return { status: 200, body: { value: { sessionId: id, capabilities: { browserName: 'chrome' } } } };
    }
    return { status: 200, body: { value: params.method === 'DELETE' ? null : 'Synthetic title' } };
  };
  const devices = [
    { kind: 'browser', id: 'chrome', browserName: 'chrome', browserVersion: '123.0', browserProfile: 'desktop', state: 'free', capabilities: ['webdriver'] },
    { kind: 'browser', id: 'firefox', browserName: 'firefox', browserVersion: '124.0', browserProfile: 'desktop', state: 'free', capabilities: ['webdriver'] },
    { kind: 'usb-android', id: 'phone', osVersion: '14', model: 'Pixel', state: 'quarantined', capabilities: ['shell'] },
  ];
  await f.pool.query('UPDATE hosts SET devices=$1,provider_status=$2,provider_capabilities=$3 WHERE id=$4', [JSON.stringify(devices),
    JSON.stringify(['emulator', 'browser', 'usb-android'].map(kind => ({ kind, status: 'ready' }))),
    JSON.stringify({ browser: ['webdriver'], 'usb-android': ['shell'] }), 'contract-node']);
  const login = async (data: typeof credentials) => {
    const response = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(response.status, 200); await response.arrayBuffer();
    return response.headers.get('set-cookie')!.split(';')[0]!;
  };
  const cookie = await login(memberCredentials), admin = await login(credentials);
  const request = (method: string, path: string, body?: unknown, auth = cookie, headers = {}, signal?: AbortSignal) => fetch(f.url + path, {
    method, headers: { origin: f.url, 'content-type': 'application/json', ...(auth.startsWith('Bearer ') ? { authorization: auth } : { cookie: auth }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal,
  });
  const dispatch = () => runQueuePass({ pool: f.pool, hub: f.hub, config: f.context.config, policy: f.context.policy });
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const automate = () => { timer = setInterval(() => {
    if (!running) running = dispatch().finally(() => { running = undefined; });
  }, 20); };
  const wait = async (check: () => Promise<boolean>) => {
    const end = Date.now() + 10_000;
    while (!(await check())) { assert.ok(Date.now() < end, 'resource operation timed out'); await new Promise(resolve => setTimeout(resolve, 20)); }
  };
  return { ...f, calls, devices, cookie, admin, request, dispatch, automate, wait, drivers,
    setReply(value: typeof reply) { reply = value; }, setDuring(value: typeof during) { during = value; },
    close: async () => { clearInterval(timer); await running; await f.close(); } };
}
