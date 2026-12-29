import assert from 'node:assert/strict';
import test from 'node:test';
import { networkValues, parseProfileNetwork, profileNetwork, selectNetwork, type ProfileNetwork } from '../src/profile-network.js';
import { splitProxyLaunch } from '../src/android-proxy.js';
import { parseLaunchOptions } from '../src/launch-options.js';
import { fixture, OWNER, phone } from './fixtures/android-session.js';

const endpoint = { protocol: 'http', host: '8.8.8.8', port: 3128, username: 'test-login', password: 'unit-test-only' };
const base = { profileId: phone.profileId, hostId: phone.hostId };
const admin = '!admin/profiles/' + phone.profileId;
const presets = '!admin/android-proxies';
const preset = { presetId: '79c5395a-8c70-428a-a342-89d1d560fc02' };
const choices: ProfileNetwork[] = ['direct', 'offline', preset];
const direct = { ...base, launchOptions: { proxyOnly: false } };
const offline = { ...base, launchOptions: { proxyOnly: true } };
const secrets = /unit-test-only|test-login|8\.8\.8\.8|enc:v1:/;
const supported = '{"androidProxyOnly":true,"androidProxyGuard":true}';

test('network defaults, launch precedence and frozen snapshots across generated edits and retries', () => {
  assert.equal(profileNetwork({}), 'direct');
  for (const bad of [false, null, 0, 'true', [], {}, endpoint, { ...preset, host: 'bad' }, { presetId: 1 }]) {
    assert.throws(() => parseProfileNetwork(bad), { code: 'invalid_android_proxy' });
  }
  for (const malformed of [0, 'true', null, [], {}]) {
    assert.throws(() => profileNetwork({ default_proxy_only: malformed }));
  }
  const launches = [base, direct, offline, { ...base, launchOptions: { proxy: preset } },
    { ...base, launchOptions: { proxy: endpoint } }];
  for (let seed = 0; seed < 100; seed++) {
    let n = seed, held: { proxyOnly?: true } | undefined;
    const random = (limit: number) => ((n = (Math.imul(n, 1664525) + 1013904223) >>> 0) % limit);
    for (let i = 0; i < 50; i++) {
      const network = choices[random(choices.length)]!;
      const [default_proxy_only, default_proxy_id] = networkValues(network);
      const row = { default_proxy_only, default_proxy_id };
      assert.deepEqual(profileNetwork(row), network);
      const req = launches[random(launches.length)]!;
      const { options, choice, direct: explicit } = splitProxyLaunch(req);
      const actual = selectNetwork(row, parseLaunchOptions(options), { choice, direct: explicit });
      const expected = req === base ? network : req === direct ? 'direct' : req === offline ? 'offline' : choice;
      assert.equal(!!actual.effective.proxyOnly, expected !== 'direct');
      assert.deepEqual(actual.preset, req === base && network === preset ? preset : undefined);
      assert.equal(actual.override, JSON.stringify(expected) !== JSON.stringify(network));
      if (choice) {
        const queued = selectNetwork(row, actual.effective, { frozen: true, choice });
        assert.equal(queued.override, actual.override);
        assert.equal(queued.preset, undefined);
      }
      assert.doesNotMatch(JSON.stringify(actual), secrets);
      if (held) {
        const retry = selectNetwork(row, held, { frozen: true });
        assert.deepEqual(retry.effective, held);
        assert.equal(retry.preset, undefined);
      }
      held = actual.effective;
    }
  }
});

test('profile migration, PATCH, import and preset deletion preserve isolation without exporting credentials', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { request, db } = f;
  const current = async () => (await request('!profiles')).profiles.find((item: any) => item.id === base.profileId);
  assert.equal((await current()).defaultNetwork, 'direct');
  await request(admin, 'PATCH', { defaultNetwork: 'offline' }, 403);
  f.as(OWNER, 'admin');
  const { proxy } = await request(presets, 'POST', { name: 'Lab', proxy: endpoint }, 201);
  const network = { presetId: proxy.id };
  for (const bad of [null, endpoint, 'unknown', { ...network, password: 'secret' }]) {
    await request(admin, 'PATCH', { defaultNetwork: bad }, 400);
  }
  await request(admin, 'PATCH', { defaultNetwork: preset }, 409);
  const opts = await request(admin, 'PATCH', { defaultNetwork: network });
  assert.deepEqual(opts.profile.defaultNetwork, network);
  assert.deepEqual((await request(admin, 'PATCH', { name: 'Updated' })).profile.defaultNetwork, network);
  const manifest = await request('!admin/profiles/export');
  const item = manifest.profiles.find((p: any) => p.id === base.profileId);
  assert.deepEqual(item.defaultNetwork, network);
  assert.doesNotMatch(JSON.stringify([manifest, opts, await current()]), secrets);
  const apply = () => request('!admin/profiles/import', 'POST', { manifest, apply: true, update: true });
  await request(admin, 'PATCH', { defaultNetwork: 'direct' });
  assert.equal((await apply()).applied, true);
  assert.deepEqual((await current()).defaultNetwork, network);
  delete item.defaultNetwork;
  assert.equal((await apply()).applied, true);
  assert.deepEqual((await current()).defaultNetwork, network);
  await request(presets + '/' + proxy.id, 'DELETE');
  assert.equal((await current()).defaultNetwork, 'offline');
  item.defaultNetwork = network;
  assert.equal((await apply()).applied, false);
  assert.equal((await current()).defaultNetwork, 'offline');
  await assert.rejects(db.query('UPDATE profiles SET default_proxy_only=false,default_proxy_id=$1 WHERE id=$2', [proxy.id, base.profileId]));
  f.as(OWNER);
  await db.query("UPDATE hosts SET metrics='{\"androidProxyOnly\":true}'");
  await request('!sessions', 'POST', base, 409);
  await request('!queue', 'POST', base, 409);
  await db.query('UPDATE hosts SET metrics=$1', [supported]);
  await request('!sessions', 'POST', direct, 403);
  await request('!queue', 'POST', direct, 403);
  const { session } = await request('!sessions', 'POST', base, 202);
  assert.equal(session.launchOptions.proxyOnly, true);
  assert.equal(session.networkEnabled, false);
  assert.equal(f.launches[0]?.proxy, undefined);
});

test('a queued profile pins the preset, allows explicit direct access and never silently downgrades after deletion', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { request, db } = f;
  f.as(OWNER, 'admin');
  await db.query('UPDATE hosts SET metrics=$1', [supported]);
  const { proxy } = await request(presets, 'POST', { name: 'Lab', proxy: endpoint }, 201);
  const defaultNetwork = { presetId: proxy.id };
  const set = (network: ProfileNetwork) => request(admin, 'PATCH', { defaultNetwork: network });
  await set(defaultNetwork);
  f.as(OWNER);
  await request('!sessions', 'POST', offline, 403);
  await request('!queue', 'POST', { ...base, launchOptions: { proxy: endpoint } }, 403);
  const doomed = await request('!queue', 'POST', base, 201, 'preset-default');
  assert.equal(doomed.launchOptions.proxyOnly, true);
  await request('!queue', 'POST', direct, 409, 'preset-default');
  f.as(OWNER, 'admin');
  await request(presets + '/' + proxy.id, 'DELETE');
  await f.dispatch();
  assert.equal(f.launches.length, 0);
  assert.equal((await db.query('SELECT state FROM queue_entries WHERE id=$1', [doomed.id])).rows[0]?.state, 'cancelled');
  await db.query('UPDATE launch_settings SET allow_launch_overrides=true');
  const next = await request(presets, 'POST', { name: 'Lab', proxy: endpoint }, 201);
  await set({ presetId: next.proxy.id });
  f.as(OWNER);
  const unguarded = await request('!queue', 'POST', direct, 201, 'direct');
  assert.equal(unguarded.launchOptions.proxyOnly, undefined);
  await request('!queue/' + unguarded.id, 'DELETE');
  const disconnected = await request('!queue', 'POST', offline, 201, 'offline');
  assert.equal(disconnected.launchOptions.proxyOnly, true);
  assert.equal((await db.query('SELECT android_proxy_secret FROM queue_entries WHERE id=$1', [disconnected.id])).rows[0]?.android_proxy_secret, null);
  await request('!queue/' + disconnected.id, 'DELETE');
  const accepted = await request('!queue', 'POST', base, 201, 'pinned');
  f.as(OWNER, 'admin');
  await set('direct');
  f.as(OWNER);
  assert.equal((await request('!queue', 'POST', base, 200, 'pinned')).id, accepted.id);
  await f.dispatch();
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0]?.proxyOnly, true);
  assert.deepEqual(f.launches[0]?.proxy, endpoint);
  assert.doesNotMatch(JSON.stringify([accepted, (await db.query('SELECT * FROM sessions')).rows]), secrets);
  await db.query("UPDATE sessions SET state='running' WHERE id=$1", [accepted.id]);
  f.context.hub.command = async () => ({ configured: true, ...endpoint });
  const reply = await request('!sessions/' + accepted.id + '/proxy?details=1');
  assert.deepEqual(reply, { configured: true, protocol: endpoint.protocol, selection: { presetId: next.proxy.id, name: 'Lab' } });
  assert.doesNotMatch(JSON.stringify(reply), secrets);
});

test('a direct launch inherits the profile selection even after the profile and proxy catalog change', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { db, request } = f;
  await db.query('UPDATE hosts SET metrics=$1', [supported]);
  f.as(OWNER, 'admin');
  const { proxy } = await request(presets, 'POST', { name: 'From profile', proxy: endpoint }, 201);
  await request(admin, 'PATCH', { defaultNetwork: { presetId: proxy.id }, emulatorParams: '-netspeed 123:456 -netdelay 20' });
  f.as(OWNER);
  const { session } = await request('!sessions', 'POST', base, 202);
  assert.deepEqual(f.launches[0]?.proxy, endpoint);
  f.as(OWNER, 'admin');
  await request(admin, 'PATCH', { defaultNetwork: 'direct', emulatorParams: '' });
  await request(presets + '/' + proxy.id, 'DELETE');
  f.as(OWNER);
  await db.query("UPDATE sessions SET state='running' WHERE id=$1", [session.id]);
  f.context.hub.command = async (_host, _id, action) => action === 'env' ? {} : { configured: true, ...endpoint };
  const path = '!sessions/' + session.id;
  assert.deepEqual((await request(path + '/env')).env.networkConditions, { speed: '123:456', delay: '20' });
  assert.deepEqual(await request(path + '/proxy?details=1'),
    { configured: true, protocol: 'http', selection: { name: 'From profile', presetId: proxy.id } });
});

test('a saved launch and a queued launch recheck permission to choose an upstream', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { request, db } = f;
  await db.query('UPDATE hosts SET metrics=$1', [supported]);
  f.as(OWNER, 'admin');
  await request(admin, 'PATCH', { defaultNetwork: 'offline' });
  const { proxy } = await request(presets, 'POST', { name: 'Lab', proxy: endpoint }, 201);
  f.as(OWNER);
  const saved = await request('', 'POST', phone, 201);
  for (const requested of [endpoint, { presetId: proxy.id }]) {
    await request('/' + saved.id + '/start', 'POST', { proxy: requested }, 403);
    await db.query('UPDATE launch_settings SET allow_launch_overrides=true');
    const entry = await request('!queue', 'POST', { ...base, launchOptions: { proxy: requested } }, 201);
    await db.query('UPDATE launch_settings SET allow_launch_overrides=false');
    await f.dispatch();
    assert.equal(f.launches.length, 0);
    const row = (await db.query('SELECT state,android_proxy_secret FROM queue_entries WHERE id=$1', [entry.id])).rows[0];
    assert.deepEqual(row, { state: 'cancelled', android_proxy_secret: null });
  }
});

test('legacy retries accept either spelling of direct, new requests distinguish explicit direct from inheritance', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { request, db } = f;
  const old = await request('', 'POST', phone, 201, 'legacy-device');
  const queued = await request('!queue', 'POST', base, 201, 'legacy-entry');
  const explicit = { ...phone, proxyOnly: false };
  await request('', 'POST', explicit, 409, 'legacy-device');
  await request('!queue', 'POST', direct, 409, 'legacy-entry');
  await db.query('UPDATE virtual_devices SET initial_network=NULL WHERE id=$1', [old.id]);
  await db.query('UPDATE queue_entries SET initial_network=NULL WHERE id=$1', [queued.id]);
  assert.equal((await request('', 'POST', explicit, 200, 'legacy-device')).id, old.id);
  assert.equal((await request('!queue', 'POST', direct, 200, 'legacy-entry')).id, queued.id);
  await request('', 'POST', { ...phone, proxyOnly: true }, 409, 'legacy-device');
  await request('!queue', 'POST', offline, 409, 'legacy-entry');
});

test('explicit direct launch and saved isolation have independent retry identities', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { request, db } = f;
  await db.query('UPDATE hosts SET metrics=$1', [supported]);
  await db.query('UPDATE launch_settings SET allow_launch_overrides=true');
  f.as(OWNER, 'admin');
  await request(admin, 'PATCH', { defaultNetwork: 'offline' });
  f.as(OWNER);
  const saved = await request('', 'POST', phone, 201, 'inherit');
  assert.equal(saved.proxyOnly, true);
  await request('', 'POST', { ...phone, proxyOnly: false }, 409, 'inherit');
  const { session } = await request('!sessions', 'POST', direct, 202);
  assert.equal(session.launchOptions.proxyOnly, undefined);
  assert.equal(f.launches[0]?.proxyOnly, undefined);
  f.as(OWNER, 'admin');
  await request(admin, 'PATCH', { defaultNetwork: 'direct' });
  assert.equal((await request('', 'POST', phone, 200, 'inherit')).proxyOnly, true);
});
