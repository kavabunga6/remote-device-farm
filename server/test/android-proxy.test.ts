import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAndroidProxy, resolveProxy, splitProxyLaunch } from '../src/android-proxy.js';
import { getSecretBox } from '../src/secrets.js';
import { removePreset } from '../src/android-proxy-presets.js';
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
  await request(path + '/proxy?details=1', 'GET', undefined, 403);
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
    await request(path + '/proxy?details=1', 'GET', undefined, 503);
    assert.deepEqual(order, ['set']);
  } finally { release(); }
  await Promise.all([set, clear]);
  assert.deepEqual(order, ['set', 'clear']);
  assert.equal(active, undefined);
  // A late status must not undo newer confirmations, including on failure.
  for (const fail of [false, true]) {
    context.hub.command = reply;
    await request(path + '/proxy', 'PUT', { proxy: manual });
    let sent!: () => void, finish!: () => void;
    const sentStatus = new Promise<void>(resolve => { sent = resolve; });
    const resume = new Promise<void>(resolve => { finish = resolve; });
    context.hub.command = async (host, id, action, params) => {
      const result = await reply(host, id, action, params);
      if (params.op === 'status') {
        sent();
        await resume;
        if (fail) throw new Error('lost');
      }
      return result;
    };
    const pending = request(path + '/proxy?details=1', 'GET', undefined, 503);
    await Promise.race([sentStatus, pending.then(() => assert.fail('status not sent'))]);
    try { await request(path + '/proxy', 'DELETE'); } finally { finish(); }
    noLeaks(await pending);
    context.hub.command = reply;
    assert.equal((await request(path)).session.proxyStatusKnown, true);
    assert.deepEqual(await request(path + '/proxy?details=1'), { configured: false });
  }
  broken = true;
  noLeaks(await request(path + '/proxy', 'PUT', { proxy: endpoint }, 503));
  assert.equal((await request(path)).session.proxyStatusKnown, false);
  noLeaks(await request('!sessions'));
  noLeaks((await db.query('SELECT * FROM audit_events')).rows);
});

test('owner sees the selected route from launch through generated changes, resets and lost replies', async t => {
  const f = await ready();
  t.after(() => f.close());
  const { db, request, context } = f;
  f.as(OWNER, 'admin');
  const { proxy } = await request('!admin/android-proxies', 'POST', { name: 'Lab', proxy: endpoint }, 201);
  await request('!admin/profiles/' + phone.profileId, 'PATCH', { defaultNetwork: { presetId: proxy.id } });
  f.as(OWNER);
  const { session } = await request('!sessions', 'POST', { ...base,
    launchOptions: { proxy: endpoint, emulatorParams: '-netdelay umts -netspeed hsdpa' } }, 202);
  await db.query("UPDATE sessions SET state='running' WHERE id=$1", [session.id]);
  const path = '!sessions/' + session.id;
  const detail = path + '/proxy?details=1';
  const box = await getSecretBox(context.pool, context.config.secretsKey);
  let live = f.launches[0]!.proxy;
  let loseReply = false;
  context.hub.command = async (_host, _id, action, params) => {
    if (action === 'env') return params.op === 'read' ? { darkMode: 'no' } : { applied: true };
    assert.equal(action, 'android-proxy');
    if (params.op === 'set') live = (params.proxy as { host: string }).host === endpoint.host ? endpoint : params.proxy;
    if (params.op === 'clear') live = undefined;
    if (loseReply) throw Error(endpoint.password);
    // An unexpected or overly verbose reply must never supply the selection.
    return { configured: !!live, ...live, selection: endpoint };
  };
  assert.deepEqual((await request(detail)).selection, { host: endpoint.host, port: endpoint.port, hasCredentials: true });
  assert.deepEqual((await request(path + '/env')).env.networkConditions, { speed: 'hsdpa', delay: 'umts' });
  await request(path + '/env', 'POST', { op: 'network', params: { profile: 'edge' } });
  let seed = 0xfe340ab;
  const pick = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0);
  for (let i = 0; i < 32; i++) {
    const value = [manual, endpoint, { presetId: proxy.id }, null, { ...manual, port: 1 }, { ...manual, port: 65535 }][pick() % 6];
    loseReply = i % 7 === 0;
    const result = await request(detail, value ? 'PUT' : 'DELETE', value ? { proxy: value } : undefined, loseReply ? 503 : 200);
    const unknown = loseReply;
    loseReply = false;
    const expected = !value || unknown ? undefined : 'presetId' in value
      ? { presetId: proxy.id, name: 'Lab' } : { host: value.host, port: value.port, hasCredentials: 'username' in value };
    const basic = live ? { configured: true, protocol: live.protocol } : { configured: false };
    const full = { ...basic, ...(expected && { selection: expected }) };
    if (unknown) noLeaks(result);
    else assert.deepEqual(result, full);
    assert.deepEqual(await request(detail), full);
    assert.deepEqual(await request(path + '/proxy'), basic);
    const saved = (await db.query<{proxy_view: string | null}>('SELECT proxy_view FROM session_network WHERE session_id=$1', [session.id])).rows[0]!.proxy_view;
    if (expected) {
      assert.match(saved!, /^enc:v1:/);
      assert.doesNotMatch(box.open(saved!), /test-login|never-echo-this|username|password/);
    } else assert.equal(saved, null);
  }
  assert.deepEqual((await request(path + '/env')).env.networkConditions, { profile: 'edge' });
  await request(detail, 'PUT', { proxy: endpoint });
  live = manual;
  assert.deepEqual(await request(detail), { configured: true, protocol: 'http' });
  live = endpoint;
  for (const sealed of ['enc:v1:bad', box.seal(JSON.stringify({ session: OTHER, protocol: live.protocol, selection: endpoint }))]) {
    await db.query('UPDATE session_network SET proxy_view=$1 WHERE session_id=$2', [sealed, session.id]);
    assert.deepEqual(await request(detail), { configured: true, protocol: 'socks5' });
  }
  await request(detail, 'DELETE');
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
    assert.equal((await db.query('SELECT session_id FROM session_network WHERE session_id=$1', [id])).rows.length, 0);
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

test('generated preset edits never move stored credentials, leak them or break profile references', async t => {
  const f = await ready();
  t.after(() => f.close());
  const { request, db } = f;
  const path = '!admin/android-proxies';
  f.as(OWNER, 'admin');
  const { proxy: { id } } = await request(path, 'POST', { name: 'Lab', proxy: endpoint }, 201);
  await request(path, 'POST', { name: 'Reserved', proxy: manual }, 201);
  const target = path + '/' + id;
  const read = async () => (await request(path)).proxies.find((item: { id: string }) => item.id === id);
  const address = ({ host, port, protocol }: typeof manual) => ({ host, port, protocol });
  await db.query("UPDATE profiles SET default_proxy_only=true,default_proxy_id=$1 WHERE id='android'", [id]);
  let current = await read();
  assert.match(current.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(current, { id, name: 'Lab', ...address(endpoint), revision: current.revision, hasCredentials: true });
  const first = { name: 'First', revision: current.revision, credentials: 'keep', proxy: address(endpoint) };
  f.as(OTHER);
  await request(path, 'GET', undefined, 403);
  await request(target, 'PUT', first, 403);
  f.as(OWNER, 'admin');
  for (const change of [{ host: manual.host }, { port: manual.port }, { protocol: manual.protocol }]) {
    await request(target, 'PUT', { ...first, proxy: { ...first.proxy, ...change } }, 400);
  }
  for (const invalid of [{ credentials: 'replace' }, { proxy: endpoint }, { credentials: 'clear', proxy: endpoint },
    { revision: '' }, { credentials: 'ignore' }, { host: manual.host }, { proxy: { ...manual, host: '127.0.0.1' } }]) {
    await request(target, 'PUT', { ...first, ...invalid }, 400);
  }
  await request(target, 'PUT', { ...first, name: 'reserved' }, 409);
  assert.deepEqual(await read(), current);

  let expected: typeof manual & { username?: string; password?: string } = endpoint;
  let seed = 0x51af;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 36; i++) {
    const credentials = ['keep', 'clear', 'replace'][next() % 3];
    const port = [0, 1, 65535, 65536, 1080][next() % 5];
    const candidate = credentials === 'keep' ? address(expected) : { ...(next() % 2 ? manual : address(endpoint)), port };
    const proxy = credentials === 'replace' ? { ...candidate, username: endpoint.username, password: endpoint.password } : candidate;
    const valid = credentials === 'keep' ? !!expected.username : port > 0 && port <= 65535;
    const edit = { name: 'Node ' + i, revision: current.revision, credentials, proxy };
    const response = await request(target, 'PUT', edit, valid ? 200 : 400);
    assert.doesNotMatch(JSON.stringify(response), /test-login|never-echo-this|enc:v1:/);
    if (valid) {
      if (credentials !== 'keep') expected = proxy;
      assert.notEqual(response.proxy.revision, current.revision);
      current = { ...address(expected), id, name: edit.name, hasCredentials: !!expected.username, revision: response.proxy.revision };
      await request(target, 'PUT', edit, 409);
    }
    assert.deepEqual(await read(), current);
    assert.deepEqual(await resolveProxy(f.context, { presetId: id }), expected);
    const list = (await request('!android-proxies')).proxies;
    assert.deepEqual(list.find((item: { id: string }) => item.id === id), { id, name: current.name, protocol: current.protocol });
    assert.equal((await db.query("SELECT default_proxy_id FROM profiles WHERE id='android'")).rows[0].default_proxy_id, id);
    const sealed = String((await db.query('SELECT endpoint FROM android_proxy_presets WHERE id=$1', [id])).rows[0].endpoint);
    assert.match(sealed, /^enc:v1:/);
    assert.ok(!sealed.includes(expected.host) && !sealed.includes(endpoint.password));
  }
  const race = await Promise.all(['One', 'Two'].map(name => request(target, 'PUT',
    { name, credentials: 'clear', proxy: manual, revision: current.revision }, [200, 409])));
  assert.deepEqual([...race].sort(), [200, 409]);
  assert.equal((await read()).name, race[0] === 200 ? 'One' : 'Two');
  const latest = await read();
  await assert.rejects(removePreset(f.context.pool, id, '"' + current.revision + '"'), { status: 409 });
  assert.deepEqual(await read(), latest);
  await db.query("UPDATE android_proxy_presets SET endpoint='enc:v1:broken' WHERE id=$1", [id]);
  const damaged = await read();
  assert.equal(damaged.host, null);
  assert.equal(damaged.hasCredentials, null);
  assert.equal((await request(path)).proxies.length, 2);
  await request(target, 'PUT', { ...first, revision: damaged.revision }, 409);
  const repaired = await request(target, 'PUT', { ...first, credentials: 'clear', revision: damaged.revision });
  await removePreset(f.context.pool, id, '"' + repaired.proxy.revision + '"');
  await request(target, 'PUT', { ...first, revision: latest.revision }, 409);
});

test('queued launches use the edited endpoint, without redirecting already running sessions', async t => {
  const f = await ready();
  t.after(() => f.close());
  f.as(OWNER, 'admin');
  const path = '!admin/android-proxies';
  const { proxy } = await f.request(path, 'POST', { name: 'Queue', proxy: endpoint }, 201);
  const target = path + '/' + proxy.id;
  const { revision } = (await f.request(path)).proxies[0];
  const params = { ...base, launchOptions: { proxy: { presetId: proxy.id } } };
  await f.request('!queue', 'POST', params, 201);
  const result = await f.request(target, 'PUT', { name: 'Edited', revision, credentials: 'clear', proxy: manual });
  await f.dispatch();
  assert.deepEqual(f.launches[0]?.proxy, manual);
  await f.request(target, 'PUT', { name: 'Other', revision: result.proxy.revision, credentials: 'replace', proxy: endpoint });
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.launches[0]?.proxy, manual);
  assert.deepEqual(await resolveProxy(f.context, { presetId: proxy.id }), endpoint);
  const id = (await f.db.query("UPDATE sessions SET state='running' RETURNING id")).rows[0]?.id;
  f.context.hub.command = async () => ({ configured: true, ...manual });
  const reply = await f.request('!sessions/' + id + '/proxy?details=1');
  assert.deepEqual(reply, { configured: true, protocol: manual.protocol, selection: { presetId: proxy.id, name: 'Edited' } });
  noLeaks(reply);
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
