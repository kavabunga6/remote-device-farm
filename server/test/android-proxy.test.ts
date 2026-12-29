import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAndroidProxy, splitProxyLaunch } from '../src/android-proxy.js';
import { assertHostLaunchOptions, parseLaunchOptions } from '../src/launch-options.js';
import { fixture, OWNER, OTHER, phone } from './fixtures/android-session.js';

const endpoint = { protocol: 'socks5', host: '8.8.8.8', port: 1080, username: 'test-login', password: 'never-echo-this' };
const manual = { protocol: 'http', host: '1.1.1.1', port: 3128 };
const base = { profileId: phone.profileId, hostId: phone.hostId, saveOnStop: true };
const launch = { ...base, launchOptions: { proxy: endpoint } };
const noLeaks = (data: unknown) => assert.doesNotMatch(JSON.stringify(data), /test-login|never-echo-this|8\.8\.8\.8|android_proxy_secret|enc:v1:/);

test('generated proxy inputs are canonical, bounded and never fall back to a normal launch', () => {
  let seed = 0xc13d;
  const rand = (max: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % max);
  for (const protocol of ['http', 'socks5']) {
    for (const port of [0, 1, 65535, 65536, ...Array.from({ length: 240 }, () => rand(110000) - 20000)]) {
      const n = rand(258), username = 'a'.repeat(n);
      const proxy = { ...endpoint, protocol, port, username };
      if (port < 1 || port > 65535 || n < 1 || n > 255) {
        assert.throws(() => parseAndroidProxy(proxy), { code: 'invalid_android_proxy' });
      } else {
        const { options, choice } = splitProxyLaunch({ launchOptions: { proxy, cpu: 2 } });
        assert.deepEqual(options, { proxyOnly: true, cpu: 2 });
        assert.deepEqual(choice, proxy);
        noLeaks(options);
      }
    }
  }
  for (const host of ['::1', 'localhost', '8.8.8.8:8080', '8.8.8.8\n', '127.1', '0.0.0.0', '10.0.0.1',
    '169.254.169.254', '172.20.1.2', '192.168.10.22', '198.51.100.1', '224.0.0.1', '192.88.99.1']) {
    assert.throws(() => parseAndroidProxy({ ...endpoint, host }));
  }
  for (const proxy of [null, {}, { ...manual, protocol: 'ftp' }, { ...manual, password: 'x' },
    { ...endpoint, username: 'Я'.repeat(128) }, { ...manual, ...endpoint, protocol: 'http', username: 'a:b' },
    { ...endpoint, presetId: OWNER }, { ...endpoint, password: 'a\r\nb' }, { ...manual, port: '80' }]) {
    assert.throws(() => splitProxyLaunch({ launchOptions: { proxy } }));
  }
  assert.throws(() => splitProxyLaunch({ proxy: endpoint }));
  assert.throws(() => splitProxyLaunch({ launchOptions: { proxy: manual, proxyOnly: false } }));
  for (const flag of ['privileged', 'quickBoot', 'snapshots']) {
    assert.throws(() => parseLaunchOptions({ proxyOnly: true, [flag]: true }), { code: 'invalid_launch_options' });
  }
  assert.throws(() => assertHostLaunchOptions({ proxyOnly: true }, { androidProxyOnly: 'true' }));
  assert.deepEqual(parseLaunchOptions({ proxyOnly: false }), {});
});

async function ready() {
  const f = await fixture();
  await f.db.query('UPDATE launch_settings SET allow_launch_overrides=true');
  await f.db.query(`UPDATE hosts SET metrics='{"androidProxyOnly":true,"androidProxyGuard":true}'`);
  return f;
}

test('direct API blocks unsupported agents and old controls, checks ownership and sanitizes replies', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { db, request, context, launches } = f;
  await request('!sessions', 'POST', launch, 403);
  await db.query('UPDATE launch_settings SET allow_launch_overrides=true');
  await request('!sessions', 'POST', launch, 409);
  await request('!queue', 'POST', launch, 409);
  await db.query(`UPDATE hosts SET metrics='{"androidProxyOnly":true,"androidProxyGuard":true}'`);
  await request('!sessions', 'POST', { ...launch, proxyOnly: true }, 400);
  const { session } = await request('!sessions', 'POST', { ...base, launchOptions: { proxyOnly: true } }, 202);
  assert.equal(session.launchOptions.proxyOnly, true);
  assert.equal(session.networkEnabled, false);
  assert.equal(launches[0]?.proxyOnly, true);
  assert.equal(launches[0]?.proxy, undefined);
  const path = '!sessions/' + session.id;
  await request(path + '/proxy', 'PUT', { proxy: manual }, 409);
  await db.query("UPDATE sessions SET state='running' WHERE id=$1", [session.id]);
  let active: any, calls = 0, broken = false;
  const original = context.hub.command;
  context.hub.command = async (host, id, action, params) => {
    if (action !== 'android-proxy') return original(host, id, action, params);
    assert.equal(id, session.id);
    ++calls;
    if (broken) throw new Error(endpoint.password);
    if (params.op === 'set') active = params.proxy;
    if (params.op === 'clear') active = undefined;
    return { configured: !!active, ...(active || endpoint) };
  };
  await request(path + '/network', 'POST', { enabled: true }, 409);
  await request(path + '/env', 'POST', { op: 'proxy', params: { reset: true } }, 409);
  await request(path + '/network-inspector', 'POST', { op: 'start', pcap: false }, 409);
  await request(path + '/proxy', 'PUT', { proxy: manual, direct: true }, 400);
  await request(path + '/proxy', 'PUT', { proxy: { ...endpoint, port: 0 } }, 400);
  f.as(OTHER);
  for (const method of ['PUT', 'DELETE', 'GET']) await request(path + '/proxy', method, method === 'PUT' ? { proxy: manual } : undefined, 404);
  f.as(OTHER, 'admin');
  await request(path + '/proxy', 'PUT', { proxy: endpoint }, 403);
  assert.equal(calls, 0);
  f.as(OWNER);
  for (const proxy of [manual, endpoint, null, null, endpoint, manual, null]) {
    const status = await request(path + '/proxy', proxy ? 'PUT' : 'DELETE', proxy ? { proxy } : undefined);
    assert.deepEqual(status, proxy ? { configured: true, protocol: proxy.protocol } : { configured: false });
    assert.deepEqual(active, proxy ?? undefined);
    assert.deepEqual(await request(path + '/proxy'), status);
    const updated = (await request(path)).session;
    assert.equal(updated.networkEnabled, !!proxy);
    assert.equal(updated.proxyStatusKnown, true);
  }
  // Hold a mutation open while another tab clears the route.
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const reply = context.hub.command;
  const order: unknown[] = [];
  context.hub.command = async (host, id, action, params) => {
    order.push(params.op);
    if (params.op === 'set') { entered(); await held; }
    return reply(host, id, action, params);
  };
  const set = request(path + '/proxy', 'PUT', { proxy: endpoint });
  await Promise.race([started, set.then(() => assert.fail('set did not reach the agent'))]);
  const clear = request(path + '/proxy', 'DELETE');
  try {
    await request(path + '/proxy', 'PUT', { proxy: manual }, 503);
    assert.deepEqual(order, ['set']);
  } finally { release(); }
  await Promise.all([set, clear]);
  assert.deepEqual(order, ['set', 'clear']);
  assert.equal(active, undefined);
  broken = true;
  noLeaks(await request(path + '/proxy', 'PUT', { proxy: endpoint }, 503));
  assert.equal((await request(path)).session.proxyStatusKnown, false);
  noLeaks(await request('!sessions'));
  noLeaks((await db.query('SELECT * FROM audit_events')).rows);
});

test('queued credentials are sealed, bound to retries and erased on cancellation, expiry and assignment', async t => {
  const f = await ready();
  t.after(() => f.close());
  const { db, request, launches, context } = f;
  const row = async (id: string) => (await db.query<{ android_proxy_secret: string | null; launch_options: unknown }>(
    'SELECT * FROM queue_entries WHERE id=$1', [id])).rows[0]!;
  for (const mode of ['cancel', 'expire', 'assign']) {
    const queued = await request('!queue', 'POST', launch, 201, mode);
    noLeaks(queued);
    const id = queued.id;
    assert.equal(queued.launchOptions.proxyOnly, true);
    assert.match((await row(id)).android_proxy_secret!, /^enc:v1:/);
    noLeaks((await row(id)).launch_options);
    assert.equal((await request('!queue', 'POST', launch, 200, mode)).id, id);
    await request('!queue', 'POST', { ...launch, launchOptions: { proxy: { ...endpoint, password: 'changed' } } }, 409, mode);
    if (mode === 'cancel') await request('!queue/' + id, 'DELETE');
    if (mode === 'expire') await db.query("UPDATE queue_entries SET expires_at=now() WHERE id=$1", [id]);
    await f.dispatch();
    assert.equal((await row(id)).android_proxy_secret, null);
    if (mode !== 'assign') { assert.equal(launches.length, 0); continue; }
    assert.equal(launches[0]?.proxyOnly, true);
    assert.deepEqual(launches[0]?.proxy, endpoint);
    noLeaks((await db.query('SELECT * FROM sessions')).rows);
    await db.query("UPDATE sessions SET state='running' WHERE id=$1", [id]);
    await request('!sessions/' + id, 'DELETE', { confirmId: id, dataAction: 'save' }, 202);
    await context.hub.releaseSession(id);
  }
  const [saved] = (await request()).devices;
  assert.equal(saved.proxyOnly, true);
  noLeaks(saved);
  noLeaks((await db.query('SELECT * FROM virtual_devices')).rows);
  await request('/' + saved.id + '/start', 'POST', { saveOnStop: true }, 202);
  await f.dispatch();
  assert.equal(launches[1]?.virtualDevice.requireExisting, true);
  assert.equal(launches[1]?.proxyOnly, true);
  assert.equal(launches[1]?.proxy, undefined);
});

test('admin presets expose only public fields and removal never turns a queued launch into a direct launch', async t => {
  const f = await ready();
  t.after(() => f.close());
  const { request, db } = f;
  const path = '!admin/android-proxies', data = { name: 'Lab', proxy: endpoint };
  await request(path, 'POST', data, 403);
  f.as(OWNER, 'admin');
  const { proxy } = await request(path, 'POST', data, 201);
  assert.deepEqual(proxy, { id: proxy.id, name: data.name, protocol: 'socks5' });
  assert.match(String((await db.query('SELECT endpoint FROM android_proxy_presets')).rows[0]?.endpoint), /^enc:v1:/);
  await request(path, 'POST', { ...data, name: 'lab' }, 409);
  f.as(OWNER);
  assert.deepEqual(await request('!android-proxies'), { proxies: [proxy] });
  await request(path + '/' + proxy.id, 'DELETE', undefined, 403);
  const params = { ...base, launchOptions: { proxy: { presetId: proxy.id } } };
  const entry = await request('!queue', 'POST', params, 201, 'preset-replay');
  f.as(OWNER, 'admin');
  await request(path + '/' + proxy.id, 'DELETE');
  f.as(OWNER);
  assert.equal((await request('!queue', 'POST', params, 200, 'preset-replay')).id, entry.id);
  await request('!queue', 'POST', params, 409, 'new-preset-request');
  await request('!sessions', 'POST', params, 409);
  await f.dispatch();
  assert.equal(f.launches.length, 0);
  const row = (await db.query('SELECT state,android_proxy_secret FROM queue_entries WHERE id=$1', [entry.id])).rows[0];
  assert.deepEqual(row, { state: 'cancelled', android_proxy_secret: null });
  f.as(OWNER, 'admin');
  const next = await request(path, 'POST', data, 201);
  f.as(OWNER);
  const active = await request('!sessions', 'POST', { ...base, launchOptions: { proxy: { presetId: next.proxy.id } } }, 202);
  noLeaks(active);
  assert.deepEqual(f.launches[0]?.proxy, endpoint);
});
