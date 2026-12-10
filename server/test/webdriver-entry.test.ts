import assert from 'node:assert/strict';
import test from 'node:test';
import { resourceFixture, memberId } from './support/resource-fixture.js';
import { parseWebDriverCapabilities } from '../src/webdriver-capabilities.js';
import { ApiError } from '../src/http-common.js';

const capabilities = (extra = {}) => ({ capabilities: { alwaysMatch: { browserName: 'chrome', ...extra }, firstMatch: [{}] } });
test('W3C alternatives merge strictly and reserved options cannot escape the selector contract', () => {
  const parsed = parseWebDriverCapabilities({ capabilities: { alwaysMatch: { acceptInsecureCerts: true }, firstMatch: [
    { browserName: 'firefox' }, { browserName: 'chrome', 'rdf:options': { browserProfile: 'desktop', queueTimeoutMs: 200 } },
  ] } });
  assert.equal(parsed[1].capabilities.acceptInsecureCerts, true);
  assert.equal(parsed[1].selector.browserProfile, 'desktop');
  assert.ok(!Object.hasOwn(parsed[1].capabilities, 'rdf:options'));
  for (const platformName of ['Linux', 'linux', 'any', '']) {
    const [edge] = parseWebDriverCapabilities(capabilities({ browserName: 'MicrosoftEdge', platformName }));
    assert.equal(edge.selector.browserName, 'edge');
    assert.equal(edge.capabilities.browserName, 'MicrosoftEdge');
    assert.ok(!Object.hasOwn(edge.capabilities, 'platformName'));
  }
  for (const body of [{}, { capabilities: [] }, { capabilities: { firstMatch: [] } },
    { capabilities: { alwaysMatch: null } }, { capabilities: { firstMatch: null } },
    capabilities({ 'rdf:options': null }), capabilities({ 'rdf:options': { queueTimeoutMs: null } }),
    { capabilities: { alwaysMatch: { browserName: 'chrome' }, firstMatch: [{ browserName: 'firefox' }] } },
    capabilities({ browserVersion: 123 }), capabilities({ platformName: 'android' }), capabilities({ browserName: 'safari' }),
    ...[{ endpoint: 'http://elsewhere' }, { queueTimeoutMs: 300001 }, { queueTimeoutMs: 0 }, { deviceId: 'chrome' }, { leaseTtlSeconds: null }]
      .map(options => capabilities({ 'rdf:options': options }))])
    assert.throws(() => parseWebDriverCapabilities(body), (e: unknown) => e instanceof ApiError && e.status === 400);
});

test('standard root and hub entries allocate via shared queue, preserve opaque IDs, command errors and acknowledged quit', async () => {
  const f = await resourceFixture(); f.automate();
  try {
    for (const prefix of ['', '/wd/hub']) {
      const created = await f.request('POST', prefix + '/session', capabilities({ browserVersion: '123.0', 'rdf:options': { label: 'standard', browserProfile: 'desktop' } }));
      const body = await created.json() as any;
      assert.equal(created.status, 200, JSON.stringify(body));
      const driverId = body.value.sessionId;
      const binding = (await f.pool.query('SELECT * FROM webdriver_bindings WHERE driver_id=$1', [driverId])).rows[0];
      assert.equal(binding.owner_user_id, memberId); assert.equal(binding.managed_lease, true);
      assert.notEqual(driverId, binding.session_id, 'a UUID-shaped backend ID is never treated as a farm ID');
      assert.equal((await f.pool.query('SELECT id FROM queue_entries WHERE id=$1', [binding.session_id])).rowCount, 1);
      const sent = f.calls.findLast(c => c.action === 'webdriver' && c.params.path === '/session')!;
      assert.equal(sent.params.client, 'automation');
      assert.deepEqual(sent.params.body, { capabilities: { alwaysMatch: { browserName: 'chrome', browserVersion: '123.0' }, firstMatch: [{}] } });
      await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '5 seconds' WHERE id=$1", [binding.session_id]);
      const title = await f.request('GET', prefix + '/session/' + driverId + '/title');
      assert.equal(title.status, 200); assert.deepEqual(await title.json(), { value: 'Synthetic title' });
      assert.equal((await f.pool.query('SELECT lease_expires_at>now()+interval \'4 minutes\' AS renewed FROM sessions WHERE id=$1', [binding.session_id])).rows[0].renewed, true);
      const before = f.calls.length;
      const denied = await f.request('GET', '/session/' + driverId + '/title', undefined, f.admin);
      assert.equal(denied.status, 404); assert.equal((await denied.json() as any).value.error, 'invalid session id');
      assert.equal(f.calls.length, before);
      f.setReply({ status: 404, body: { value: { error: 'stale element reference', message: 'stale', stacktrace: '' } } });
      const stale = await f.request('GET', prefix + '/session/' + driverId + '/element/element-1/text');
      assert.equal(stale.status, 404); assert.equal((await stale.json() as any).value.error, 'stale element reference');
      assert.equal((await f.pool.query('SELECT id FROM sessions WHERE id=$1', [binding.session_id])).rowCount, 1);
      f.setReply(undefined);
      const quit = await f.request('DELETE', prefix + '/session/' + driverId);
      assert.equal(quit.status, 200, await quit.text());
      assert.equal((await f.pool.query('SELECT id FROM sessions WHERE id=$1', [binding.session_id])).rowCount, 0);
      assert.equal((await f.pool.query('SELECT session_id FROM webdriver_bindings WHERE driver_id=$1', [driverId])).rows[0].session_id, null);
    }
  } finally { await f.close(); }
});

test('firstMatch picks one available alternative, Chrome falls back only to configured Chromium and explicit leases stay explicit', async () => {
  const f = await resourceFixture(); f.automate();
  try {
    const changed = f.devices.map(d => d.id === 'chrome' ? { ...d, state: 'busy' } : d);
    await f.pool.query('UPDATE hosts SET devices=$1', [JSON.stringify(changed)]);
    const created = await f.request('POST', '/session', { capabilities: { alwaysMatch: { 'rdf:options': { leaseTtlSeconds: 120 } },
      firstMatch: [{ browserName: 'chrome' }, { browserName: 'firefox', browserVersion: '124.0' }] } });
    assert.equal(created.status, 200); const driver = (await created.json() as any).value.sessionId;
    const binding = (await f.pool.query('SELECT * FROM webdriver_bindings WHERE driver_id=$1', [driver])).rows[0];
    assert.equal(binding.managed_lease, false);
    assert.equal((await f.pool.query('SELECT device_id FROM sessions WHERE id=$1', [binding.session_id])).rows[0].device_id, 'firefox');
    await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '30 seconds' WHERE id=$1", [binding.session_id]);
    const lease = (await f.pool.query('SELECT lease_expires_at::text AS expiry FROM sessions WHERE id=$1', [binding.session_id])).rows[0].expiry;
    const title = await f.request('GET', '/session/' + driver + '/title'); assert.equal(title.status, 200); await title.arrayBuffer();
    assert.equal((await f.pool.query('SELECT lease_expires_at::text AS expiry FROM sessions WHERE id=$1', [binding.session_id])).rows[0].expiry, lease);
    const quit = await f.request('DELETE', '/session/' + driver); assert.equal(quit.status, 200); await quit.arrayBuffer();
    await f.pool.query('UPDATE hosts SET devices=$1', [JSON.stringify(f.devices.map(d => d.id === 'chrome' ? { ...d, browserName: 'chromium' } : d))]);
    const fallback = await f.request('POST', '/session', capabilities());
    assert.equal(fallback.status, 200); const next = (await fallback.json() as any).value.sessionId;
    assert.equal(f.calls.filter(c => c.action === 'start').length, 2, 'one allocation per request');
    const last = f.calls.findLast(c => c.params.path === '/session')!;
    assert.equal((last.params.body as any).capabilities.alwaysMatch.browserName, 'chrome');
    const release = await f.request('DELETE', '/session/' + next); assert.equal(release.status, 200); await release.arrayBuffer();
  } finally { await f.close(); }
});

test('queue timeout, failed/unknown create and disconnects cancel waiting or release assigned resources', async () => {
  const f = await resourceFixture();
  try {
    const timed = await f.request('POST', '/session', capabilities({ 'rdf:options': { queueTimeoutMs: 50 } }));
    assert.equal(timed.status, 503); assert.equal((await timed.json() as any).value.error, 'session not created');
    assert.equal((await f.pool.query("SELECT id FROM queue_entries WHERE state='waiting'")).rowCount, 0);
    const abort = new AbortController();
    const pending = f.request('POST', '/session', capabilities(), f.cookie, {}, abort.signal);
    await f.wait(async () => !!(await f.pool.query("SELECT id FROM queue_entries WHERE state='waiting'")).rowCount);
    abort.abort(); await assert.rejects(pending);
    await f.wait(async () => !(await f.pool.query("SELECT id FROM queue_entries WHERE state='waiting'")).rowCount);
    f.automate();
    f.setReply({ status: 500, body: { value: { error: 'session not created', message: 'worker refused', stacktrace: '' } } });
    const failed = await f.request('POST', '/session', capabilities()); assert.equal(failed.status, 500); await failed.arrayBuffer();
    await f.wait(async () => !(await f.pool.query('SELECT id FROM sessions')).rowCount);
    f.setReply({ status: 200, body: { value: { sessionId: '../invalid', capabilities: {} } } });
    const malformed = await f.request('POST', '/session', capabilities()); assert.equal(malformed.status, 502); await malformed.arrayBuffer();
    await f.wait(async () => !(await f.pool.query('SELECT id FROM sessions')).rowCount);
    f.setReply(undefined);
    let entered!: () => void, resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    f.setDuring(async () => { entered(); await gate; });
    const assignedAbort = new AbortController();
    const assigned = f.request('POST', '/wd/hub/session', capabilities(), f.cookie, {}, assignedAbort.signal);
    try {
      await ready; assignedAbort.abort(); await assert.rejects(assigned);
      await f.wait(async () => !!(await f.pool.query("SELECT q.id FROM queue_entries q JOIN sessions s ON s.id=q.session_id WHERE q.cancel_requested AND s.state='stopping'")).rowCount ||
        !(await f.pool.query('SELECT id FROM sessions')).rowCount);
    } finally { resume(); }
    await f.wait(async () => !(await f.pool.query('SELECT id FROM sessions')).rowCount);
    assert.equal((await f.pool.query('SELECT * FROM webdriver_bindings WHERE session_id IS NOT NULL')).rowCount, 0);
  } finally { f.setDuring(undefined); await f.close(); }
});

test('standard commands recheck all permissions and owner after RPC and reject expired leases before dispatch', async () => {
  const f = await resourceFixture(); f.automate();
  try {
    const response = await f.request('POST', '/session', capabilities()); assert.equal(response.status, 200);
    const driver = (await response.json() as any).value.sessionId;
    const binding = (await f.pool.query('SELECT * FROM webdriver_bindings WHERE driver_id=$1', [driver])).rows[0];
    const permissions = (await f.pool.query("SELECT permissions FROM access_roles WHERE builtin='user'")).rows[0].permissions;
    for (const permission of ['sessions.control', 'sessions.files', 'sessions.console']) {
      await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,$1) WHERE builtin='user'", [permission]);
      const before = f.calls.length;
      const denied = await f.request('GET', '/session/' + driver + '/title'); assert.equal(denied.status, 403); await denied.arrayBuffer();
      assert.equal(f.calls.length, before);
      await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
    }
    f.setDuring(async () => { await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.files') WHERE builtin='user'"); });
    const delayed = await f.request('GET', '/session/' + driver + '/title'); assert.equal(delayed.status, 403);
    assert.doesNotMatch(await delayed.text(), /Synthetic title/); f.setDuring(undefined);
    await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
    await f.pool.query("UPDATE sessions SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [binding.session_id]);
    const before = f.calls.length;
    const expired = await f.request('GET', '/session/' + driver + '/title'); assert.equal(expired.status, 404); await expired.arrayBuffer();
    assert.equal(f.calls.length, before);
  } finally { await f.close(); }
});

test('standard middleware failures use W3C envelopes and invalid input never enqueues work', async () => {
  const f = await resourceFixture();
  try {
    for (const [body, expected] of [['{', 400], [JSON.stringify({ value: 'x'.repeat(2 * 1024 * 1024) }), 413]] as const) {
      const response = await fetch(f.url + '/session', { method: 'POST',
        headers: { origin: f.url, cookie: f.cookie, 'content-type': 'application/json' }, body });
      assert.equal(response.status, expected); const reply = await response.json() as any;
      assert.equal(reply.value.error, 'invalid argument'); assert.equal(reply.value.stacktrace, '');
      assert.ok(!Object.hasOwn(reply, 'error'));
    }
    const invalid = await f.request('POST', '/wd/hub/session', capabilities({ 'rdf:options': { connectionUrl: 'http://elsewhere' } }));
    assert.equal(invalid.status, 400); assert.equal((await invalid.json() as any).value.error, 'invalid argument');
    const unauthenticated = await f.request('POST', '/session', capabilities(), '');
    assert.equal(unauthenticated.status, 401); assert.equal((await unauthenticated.json() as any).value.error, 'unknown error');
    assert.equal((await f.pool.query('SELECT id FROM queue_entries')).rowCount, 0);
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test('a deleted driver binding remains a tombstone and cannot be rebound to a new farm lease', async () => {
  const f = await resourceFixture(); f.automate();
  try {
    const created = await f.request('POST', '/session', capabilities()); assert.equal(created.status, 200);
    const driverId = (await created.json() as any).value.sessionId;
    const quit = await f.request('DELETE', '/session/' + driverId); assert.equal(quit.status, 200); await quit.arrayBuffer();
    f.setReply({ status: 200, body: { value: { sessionId: driverId, capabilities: {} } } });
    const duplicate = await f.request('POST', '/session', capabilities());
    assert.equal(duplicate.status, 500); assert.equal((await duplicate.json() as any).value.error, 'session not created');
    await f.wait(async () => !(await f.pool.query('SELECT id FROM sessions')).rowCount);
    assert.equal((await f.pool.query('SELECT session_id FROM webdriver_bindings WHERE driver_id=$1', [driverId])).rows[0].session_id, null);
    const stale = await f.request('GET', '/session/' + driverId + '/title');
    assert.equal(stale.status, 404); assert.equal((await stale.json() as any).value.error, 'invalid session id');
  } finally { await f.close(); }
});

test('trusted quit completion releases only its bound lease even if response authorization is revoked', async t => {
  const f = await resourceFixture(); f.automate();
  try {
    const foreign = await f.request('POST', '/session', capabilities({ browserName: 'firefox' }), f.admin);
    assert.equal(foreign.status, 200);
    const foreignDriver = (await foreign.json() as any).value.sessionId;
    const permissions = (await f.pool.query("SELECT permissions FROM access_roles WHERE builtin='user'")).rows[0].permissions;
    for (const scenario of ['success', 'invalid session id', 'failed', 'subcommand']) await t.test(scenario, async () => {
      const created = await f.request('POST', '/session', capabilities());
      assert.equal(created.status, 200);
      const driver = (await created.json() as any).value.sessionId;
      const session = (await f.pool.query('SELECT session_id FROM webdriver_bindings WHERE driver_id=$1', [driver])).rows[0].session_id;
      const before = f.calls.length;
      const deniedForeign = await f.request('DELETE', '/session/' + foreignDriver);
      assert.equal(deniedForeign.status, 404); await deniedForeign.arrayBuffer();
      assert.equal(f.calls.length, before);
      f.setReply(scenario === 'success' ? { status: 200, body: { value: 'private-quit-reply' } }
        : { status: 404, body: { value: { error: scenario === 'failed' ? 'stale element reference' : 'invalid session id', message: 'private-quit-reply' } } });
      f.setDuring(async () => { await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.files') WHERE builtin='user'"); });
      const response = await f.request('DELETE', '/session/' + driver + (scenario === 'subcommand' ? '/window' : ''));
      assert.equal(response.status, 403);
      assert.doesNotMatch(await response.text(), /private-quit-reply/);
      f.setDuring(undefined); f.setReply(undefined);
      await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
      assert.equal((await f.pool.query('SELECT id FROM sessions WHERE id=$1', [session])).rowCount,
        ['success', 'invalid session id'].includes(scenario) ? 0 : 1);
      assert.ok((await f.pool.query('SELECT session_id FROM webdriver_bindings WHERE driver_id=$1', [foreignDriver])).rows[0].session_id);
      if (['failed', 'subcommand'].includes(scenario)) {
        const quit = await f.request('DELETE', '/session/' + driver); assert.equal(quit.status, 200); await quit.arrayBuffer();
      }
    });
  } finally { f.setDuring(undefined); await f.close(); }
});

for (const reason of ['renewal failed', 'permission revoked']) {
  test(`in-flight creation ${reason} aborts and cleans the worker resource without delivering its reply`, async t => {
    const f = await resourceFixture(); f.automate();
    const interval = globalThis.setInterval;
    let renew!: () => void;
    t.mock.method(globalThis, 'setInterval', (callback: () => void, ms: number, ...args: unknown[]) => {
      if (ms === 10_000) renew = callback;
      return interval(callback, ms, ...args);
    });
    let entered!: () => void, resume!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    f.setDuring(async () => { entered(); await gate; });
    f.setReply({ status: 200, body: { value: { sessionId: 'private-deferred-driver', capabilities: {} } } });
    try {
      const pending = f.request('POST', '/session', capabilities({ 'rdf:options': { leaseTtlSeconds: 30 } }));
      await ready;
      assert.equal(typeof renew, 'function');
      if (reason === 'renewal failed') await f.pool.query("UPDATE sessions SET lease_expires_at=now()-interval '1 second'");
      else await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.files') WHERE builtin='user'");
      renew();
      const response = await pending;
      assert.ok(response.status >= 400);
      assert.doesNotMatch(await response.text(), /private-deferred-driver/);
      await f.wait(async () => !(await f.pool.query('SELECT id FROM sessions')).rowCount);
      assert.ok(f.calls.some(call => ['stop', 'kill'].includes(call.action)), 'worker cleanup must run after aborted creation');
      assert.equal((await f.pool.query('SELECT * FROM webdriver_bindings WHERE session_id IS NOT NULL')).rowCount, 0);
    } finally { resume(); f.setDuring(undefined); t.mock.restoreAll(); await f.close(); }
  });
}
